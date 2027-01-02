import { App } from "obsidian";
import { GoogleDriveBackend } from "./backends/gdrive";
import { WebDAVBackend } from "./backends/webdav";
import { RCloneCrypt } from "./crypto/rclone-crypt";
import { PathFilter } from "./filter";
import {
  ConflictResolution,
  getBaseName,
  getParentDir,
  joinPath,
  normalizePath,
  PluginSettings,
  RemoteFileMeta,
  SnapshotEntry,
  SyncBackend,
  SyncPlan,
  SyncResult,
} from "./types";

const MTIME_TOLERANCE_MS = 2000;
const CRYPT_HEADER_SIZE = 32; // 8-byte magic + 24-byte nonce
const CRYPT_BLOCK_DATA = 64 * 1024;
const CRYPT_BLOCK_TAG = 16;

interface FileEntry {
  path: string;
  mtime: number;
  size: number;
}

function expectedEncryptedSize(plainSize: number): number {
  if (plainSize <= 0) return CRYPT_HEADER_SIZE;
  const blocks = Math.ceil(plainSize / CRYPT_BLOCK_DATA);
  return CRYPT_HEADER_SIZE + plainSize + blocks * CRYPT_BLOCK_TAG;
}

function formatConflictTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

export function buildConflictPath(originalPath: string, now = new Date()): string {
  const norm = normalizePath(originalPath);
  const parent = getParentDir(norm);
  const baseName = getBaseName(norm);
  const stamp = formatConflictTimestamp(now);

  const dotIdx = baseName.lastIndexOf(".");
  let conflictName: string;
  if (dotIdx > 0) {
    const stem = baseName.slice(0, dotIdx);
    const ext = baseName.slice(dotIdx);
    conflictName = `${stem} (conflict-${stamp})${ext}`;
  } else {
    conflictName = `${baseName} (conflict-${stamp})`;
  }

  return parent ? `${parent}/${conflictName}` : conflictName;
}

function isRemoteChanged(
  remote: FileEntry,
  snap: SnapshotEntry,
  crypt: RCloneCrypt | null
): boolean {
  const hasRemoteBaseline = typeof snap.remoteMtime === "number";
  const snapRemoteSize =
    typeof snap.remoteSize === "number"
      ? snap.remoteSize
      : crypt
        ? expectedEncryptedSize(snap.size)
        : snap.size;
  return hasRemoteBaseline
    ? remote.size !== snapRemoteSize ||
        remote.mtime > snap.remoteMtime! + MTIME_TOLERANCE_MS
    : remote.size !== snapRemoteSize;
}

function createBackend(settings: PluginSettings): SyncBackend {
  const concurrency = Math.max(1, Math.min(16, settings.maxConcurrency ?? 5));
  if (settings.backendType === "gdrive") {
    return new GoogleDriveBackend(settings.gdrive, concurrency);
  }
  return new WebDAVBackend(settings.webdav, concurrency);
}

export interface SyncDiagnostics {
  localCount: number;
  remoteTotalFiles: number;
  remoteDecryptFailed: number;
  remoteFilteredOut: number;
  remoteMatched: number;
  sampleFilteredPaths: string[];
}

export interface PreparedSyncContext {
  plan: SyncPlan;
  localMap: Map<string, FileEntry>;
  remotePlainMap: Map<string, FileEntry>;
  remoteEncryptedPathMap: Map<string, string>;
  backend: SyncBackend;
  crypt: RCloneCrypt | null;
  diagnostics: SyncDiagnostics;
}

export class SyncEngine {
  private readonly app: App;
  private readonly pluginId: string;

  constructor(app: App, pluginId: string) {
    this.app = app;
    this.pluginId = pluginId;
  }

  public async buildPlan(
    settings: PluginSettings,
    previousSnapshot: Record<string, SnapshotEntry>
  ): Promise<PreparedSyncContext> {
    const filter = new PathFilter(settings.filter, this.app.vault.configDir);
    const backend = createBackend(settings);
    const crypt = settings.crypt.enabled ? new RCloneCrypt(settings.crypt) : null;

    if (crypt) {
      await crypt.init();
    }

    // 1. Scan local vault (respecting whitelist/blacklist/.obsidian/size before reading contents)
    const localMap = await this.scanLocalFiles(filter);

    // 2. Scan remote backend (targeted by literal whitelist roots when possible)
    const scanRoots = filter.getRemoteScanRoots();
    let remoteItems: RemoteFileMeta[];
    if (scanRoots && scanRoots.length > 0) {
      const seenPaths = new Set<string>();
      const merged: RemoteFileMeta[] = [];
      const scanTasks: Array<Promise<RemoteFileMeta[]>> = scanRoots.map(async (root) => {
        const remoteRoot = crypt ? await crypt.encryptPath(root) : root;
        return backend.listFiles(remoteRoot);
      });
      if (settings.filter.syncRootMarkdown) {
        scanTasks.push(backend.listFiles("", false));
      }
      const rootResults = await Promise.all(scanTasks);
      for (const items of rootResults) {
        for (const item of items) {
          if (!seenPaths.has(item.path)) {
            seenPaths.add(item.path);
            merged.push(item);
          }
        }
      }
      remoteItems = merged;
    } else {
      remoteItems = await backend.listFiles("");
    }
    const remotePlainMap = new Map<string, FileEntry>();
    const remoteEncryptedPathMap = new Map<string, string>();
    const diagnostics: SyncDiagnostics = {
      localCount: localMap.size,
      remoteTotalFiles: 0,
      remoteDecryptFailed: 0,
      remoteFilteredOut: 0,
      remoteMatched: 0,
      sampleFilteredPaths: [],
    };

    for (const item of remoteItems) {
      if (item.isDir) continue;
      diagnostics.remoteTotalFiles++;

      let plainPath: string;
      if (crypt) {
        try {
          plainPath = await crypt.decryptPath(item.path);
        } catch {
          // Skip remote entries that do not match the current crypt key/filename mode
          diagnostics.remoteDecryptFailed++;
          continue;
        }
      } else {
        plainPath = normalizePath(item.path);
      }

      if (this.isPluginStateFile(plainPath)) {
        diagnostics.remoteFilteredOut++;
        continue;
      }

      // Check whitelist/blacklist on remote path before considering size
      if (!filter.shouldSync(plainPath)) {
        diagnostics.remoteFilteredOut++;
        if (diagnostics.sampleFilteredPaths.length < 2) {
          diagnostics.sampleFilteredPaths.push(plainPath);
        }
        continue;
      }

      // Check size limit (approximate plaintext size when encrypted)
      const approxPlainSize = crypt
        ? Math.max(0, item.size - CRYPT_HEADER_SIZE)
        : item.size;
      if (
        settings.filter.maxFileSizeMB > 0 &&
        approxPlainSize > settings.filter.maxFileSizeMB * 1024 * 1024
      ) {
        diagnostics.remoteFilteredOut++;
        continue;
      }

      remotePlainMap.set(plainPath, {
        path: plainPath,
        mtime: item.mtime,
        size: item.size,
      });
      remoteEncryptedPathMap.set(plainPath, item.path);
      diagnostics.remoteMatched++;
    }

    // 3. Diff local vs remote vs previous snapshot
    const plan: SyncPlan = {
      uploads: [],
      downloads: [],
      deletesLocal: [],
      deletesRemote: [],
      conflicts: [],
    };

    const allPaths = new Set<string>();
    for (const p of localMap.keys()) allPaths.add(p);
    for (const p of remotePlainMap.keys()) allPaths.add(p);
    for (const p of Object.keys(previousSnapshot)) {
      if (filter.shouldSync(p) && !this.isPluginStateFile(p)) {
        allPaths.add(p);
      }
    }

    const sortedPaths = Array.from(allPaths).sort((a, b) => a.localeCompare(b));
    const now = new Date();
    const syncMode = settings.syncMode ?? "bidirectional";

    for (const path of sortedPaths) {
      const local = localMap.get(path);
      const remote = remotePlainMap.get(path);
      const snap = previousSnapshot[path];

      // --- Mode: upload-only (backup: local -> remote, never download or delete) ---
      if (syncMode === "upload-only") {
        if (!local) continue;
        if (!remote) {
          plan.uploads.push({
            path,
            localMtime: local.mtime,
            localSize: local.size,
            reason: "new-local",
          });
          continue;
        }
        const expectedRemoteSize = crypt ? expectedEncryptedSize(local.size) : local.size;
        const localChanged =
          !snap ||
          local.size !== snap.size ||
          Math.abs(local.mtime - snap.mtime) > MTIME_TOLERANCE_MS ||
          remote.size !== expectedRemoteSize;
        if (localChanged) {
          plan.uploads.push({
            path,
            localMtime: local.mtime,
            localSize: local.size,
            reason: "modified-local",
          });
        }
        continue;
      }

      // --- Mode: download-only (pull: remote -> local overwrite, never upload or delete) ---
      if (syncMode === "download-only") {
        if (!remote) continue;
        if (!local) {
          plan.downloads.push({
            path,
            remoteMtime: remote.mtime,
            remoteSize: remote.size,
            reason: "new-remote",
          });
          continue;
        }
        const expectedRemoteSize = crypt ? expectedEncryptedSize(local.size) : local.size;
        const remoteDiffers =
          !snap ||
          remote.size !== expectedRemoteSize ||
          remote.mtime > snap.mtime + MTIME_TOLERANCE_MS ||
          local.size !== snap.size ||
          Math.abs(local.mtime - snap.mtime) > MTIME_TOLERANCE_MS;
        if (remoteDiffers) {
          plan.downloads.push({
            path,
            remoteMtime: remote.mtime,
            remoteSize: remote.size,
            reason: "modified-remote",
          });
        }
        continue;
      }

      // --- Mode: bidirectional (3-way sync with conflict protection) ---
      if (local && remote) {
        const expectedRemoteSize = crypt ? expectedEncryptedSize(local.size) : local.size;
        const looksIdentical =
          remote.size === expectedRemoteSize &&
          Math.abs(local.mtime - remote.mtime) <= MTIME_TOLERANCE_MS;

        if (!snap) {
          // On first sync when both sides have the exact same size (accounting for crypt overhead),
          // treat them as already in sync rather than creating false conflict copies solely due
          // to mtime differences between WebDAV/Google Drive and local download timestamps.
          if (remote.size !== expectedRemoteSize && !looksIdentical) {
            plan.conflicts.push({
              path,
              localMtime: local.mtime,
              localSize: local.size,
              remoteMtime: remote.mtime,
              remoteSize: remote.size,
              conflictPath: buildConflictPath(path, now),
            });
          }
          continue;
        }

        const localChanged =
          local.size !== snap.size ||
          Math.abs(local.mtime - snap.mtime) > MTIME_TOLERANCE_MS;

        const remoteChanged = isRemoteChanged(remote, snap, crypt);

        if (localChanged && remoteChanged) {
          plan.conflicts.push({
            path,
            localMtime: local.mtime,
            localSize: local.size,
            remoteMtime: remote.mtime,
            remoteSize: remote.size,
            conflictPath: buildConflictPath(path, now),
          });
        } else if (localChanged) {
          plan.uploads.push({
            path,
            localMtime: local.mtime,
            localSize: local.size,
            reason: "modified-local",
          });
        } else if (remoteChanged) {
          plan.downloads.push({
            path,
            remoteMtime: remote.mtime,
            remoteSize: remote.size,
            reason: "modified-remote",
          });
        }
      } else if (local && !remote) {
        if (!snap) {
          plan.uploads.push({
            path,
            localMtime: local.mtime,
            localSize: local.size,
            reason: "new-local",
          });
        } else {
          const localModified =
            local.size !== snap.size ||
            Math.abs(local.mtime - snap.mtime) > MTIME_TOLERANCE_MS;
          if (localModified) {
            // Keep modified local file instead of deleting user edits
            plan.uploads.push({
              path,
              localMtime: local.mtime,
              localSize: local.size,
              reason: "modified-local",
            });
          } else {
            plan.deletesLocal.push({ path });
          }
        }
      } else if (!local && remote) {
        if (!snap) {
          plan.downloads.push({
            path,
            remoteMtime: remote.mtime,
            remoteSize: remote.size,
            reason: "new-remote",
          });
        } else {
          const remoteModified = isRemoteChanged(remote, snap, crypt);
          if (remoteModified) {
            // Keep modified remote file instead of deleting remote edits
            plan.downloads.push({
              path,
              remoteMtime: remote.mtime,
              remoteSize: remote.size,
              reason: "modified-remote",
            });
          } else {
            plan.deletesRemote.push({ path });
          }
        }
      }
    }

    return {
      plan,
      localMap,
      remotePlainMap,
      remoteEncryptedPathMap,
      backend,
      crypt,
      diagnostics,
    };
  }

  public async executePlan(
    context: PreparedSyncContext,
    previousSnapshot: Record<string, SnapshotEntry>,
    conflictResolutions?: Record<string, ConflictResolution>
  ): Promise<{ result: SyncResult; nextSnapshot: Record<string, SnapshotEntry> }> {
    const { plan, backend, crypt, remoteEncryptedPathMap } = context;
    const nextSnapshot: Record<string, SnapshotEntry> = { ...previousSnapshot };
    const result: SyncResult = {
      uploaded: 0,
      downloaded: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      conflicts: 0,
      errors: [],
      snapshotUpdated: false,
    };

    const adapter = this.app.vault.adapter;

    // 1. Handle conflicts based on user selection (or auto-sync fallback: backup-remote + advance snapshot)
    for (const conflict of plan.conflicts) {
      const resolution: ConflictResolution =
        conflictResolutions?.[conflict.path] ?? "backup-remote";
      try {
        const remotePath =
          remoteEncryptedPathMap.get(conflict.path) ??
          (crypt ? await crypt.encryptPath(conflict.path) : conflict.path);

        if (resolution === "keep-local") {
          const plain = await adapter.readBinary(conflict.path);
          const payload = crypt ? await crypt.encryptData(plain) : plain;
          await backend.uploadFile(remotePath, payload, conflict.localMtime);

          const stat = await adapter.stat(conflict.path);
          nextSnapshot[conflict.path] = {
            path: conflict.path,
            mtime: stat?.mtime ?? conflict.localMtime,
            size: stat?.size ?? plain.byteLength,
            remoteMtime: Math.max(Date.now(), conflict.localMtime),
            remoteSize: payload.byteLength,
          };
          result.uploaded++;
          result.snapshotUpdated = true;
        } else if (resolution === "use-remote") {
          const raw = await backend.downloadFile(remotePath);
          const plain = crypt ? await crypt.decryptData(raw) : raw;
          await this.ensureLocalParentDir(conflict.path);
          await adapter.writeBinary(conflict.path, plain);

          const stat = await adapter.stat(conflict.path);
          nextSnapshot[conflict.path] = {
            path: conflict.path,
            mtime: stat?.mtime ?? conflict.remoteMtime,
            size: stat?.size ?? plain.byteLength,
            remoteMtime: conflict.remoteMtime,
            remoteSize: conflict.remoteSize,
          };
          result.downloaded++;
          result.snapshotUpdated = true;
        } else {
          // Auto-sync fallback: save remote copy as (conflict-...) AND advance snapshot
          // so subsequent syncs do NOT repeatedly spawn conflict-2 copies.
          const raw = await backend.downloadFile(remotePath);
          const plain = crypt ? await crypt.decryptData(raw) : raw;
          await this.ensureLocalParentDir(conflict.conflictPath);
          await adapter.writeBinary(conflict.conflictPath, plain);

          const stat = await adapter.stat(conflict.path);
          nextSnapshot[conflict.path] = {
            path: conflict.path,
            mtime: stat?.mtime ?? conflict.localMtime,
            size: stat?.size ?? conflict.localSize,
            remoteMtime: conflict.remoteMtime,
            remoteSize: conflict.remoteSize,
          };
          result.conflicts++;
          result.snapshotUpdated = true;
        }
      } catch (err) {
        result.errors.push(
          `Conflict handling failed (${conflict.path}): ${formatError(err)}`
        );
      }
    }

    // 2. Uploads
    for (const up of plan.uploads) {
      try {
        const plain = await adapter.readBinary(up.path);
        const payload = crypt ? await crypt.encryptData(plain) : plain;
        const remotePath =
          remoteEncryptedPathMap.get(up.path) ??
          (crypt ? await crypt.encryptPath(up.path) : up.path);

        await backend.uploadFile(remotePath, payload, up.localMtime);

        const stat = await adapter.stat(up.path);
        nextSnapshot[up.path] = {
          path: up.path,
          mtime: stat?.mtime ?? up.localMtime,
          size: stat?.size ?? plain.byteLength,
          remoteMtime: Math.max(Date.now(), up.localMtime),
          remoteSize: payload.byteLength,
        };
        result.uploaded++;
        result.snapshotUpdated = true;
      } catch (err) {
        result.errors.push(`Upload failed (${up.path}): ${formatError(err)}`);
      }
    }

    // 3. Downloads
    for (const down of plan.downloads) {
      try {
        const remotePath =
          remoteEncryptedPathMap.get(down.path) ??
          (crypt ? await crypt.encryptPath(down.path) : down.path);
        const raw = await backend.downloadFile(remotePath);
        const plain = crypt ? await crypt.decryptData(raw) : raw;

        await this.ensureLocalParentDir(down.path);
        await adapter.writeBinary(down.path, plain);

        const stat = await adapter.stat(down.path);
        nextSnapshot[down.path] = {
          path: down.path,
          mtime: stat?.mtime ?? down.remoteMtime,
          size: stat?.size ?? plain.byteLength,
          remoteMtime: down.remoteMtime,
          remoteSize: down.remoteSize,
        };
        result.downloaded++;
        result.snapshotUpdated = true;
      } catch (err) {
        result.errors.push(`Download failed (${down.path}): ${formatError(err)}`);
      }
    }

    // 4. Local deletions
    for (const del of plan.deletesLocal) {
      try {
        if (await adapter.exists(del.path)) {
          await adapter.remove(del.path);
        }
        delete nextSnapshot[del.path];
        result.deletedLocal++;
        result.snapshotUpdated = true;
      } catch (err) {
        result.errors.push(`Local delete failed (${del.path}): ${formatError(err)}`);
      }
    }

    // 5. Remote deletions
    for (const del of plan.deletesRemote) {
      try {
        const remotePath =
          remoteEncryptedPathMap.get(del.path) ??
          (crypt ? await crypt.encryptPath(del.path) : del.path);
        await backend.deleteFile(remotePath);
        delete nextSnapshot[del.path];
        result.deletedRemote++;
        result.snapshotUpdated = true;
      } catch (err) {
        result.errors.push(`Remote delete failed (${del.path}): ${formatError(err)}`);
      }
    }

    // 6. Seed or backfill snapshot for unchanged pairs (and upgrade legacy snapshots with remoteMtime/remoteSize)
    for (const [path, local] of context.localMap.entries()) {
      const remote = context.remotePlainMap.get(path);
      if (!remote) continue;
      const existing = nextSnapshot[path];
      const isConflicted = plan.conflicts.some((c) => c.path === path);
      if (isConflicted) continue;

      if (!existing) {
        nextSnapshot[path] = {
          path,
          mtime: local.mtime,
          size: local.size,
          remoteMtime: remote.mtime,
          remoteSize: remote.size,
        };
        result.snapshotUpdated = true;
      } else if (
        typeof existing.remoteMtime !== "number" ||
        typeof existing.remoteSize !== "number"
      ) {
        nextSnapshot[path] = {
          ...existing,
          remoteMtime: remote.mtime,
          remoteSize: remote.size,
        };
        result.snapshotUpdated = true;
      }
    }

    // Clean stale snapshot entries that exist on neither side
    for (const path of Object.keys(nextSnapshot)) {
      if (
        !context.localMap.has(path) &&
        !context.remotePlainMap.has(path) &&
        !plan.uploads.some((u) => u.path === path) &&
        !plan.downloads.some((d) => d.path === path)
      ) {
        delete nextSnapshot[path];
        result.snapshotUpdated = true;
      }
    }

    return { result, nextSnapshot };
  }

  private async scanLocalFiles(filter: PathFilter): Promise<Map<string, FileEntry>> {
    const result = new Map<string, FileEntry>();
    const adapter = this.app.vault.adapter;

    const walk = async (dir: string): Promise<void> => {
      const listing = await adapter.list(dir);

      for (const filePath of listing.files) {
        const norm = normalizePath(filePath);
        if (this.isPluginStateFile(norm)) {
          continue;
        }
        // Check path filter before calling stat or reading
        if (!filter.shouldSync(norm)) {
          continue;
        }
        const stat = await adapter.stat(norm);
        if (!stat) continue;

        if (!filter.shouldSync(norm, stat.size)) {
          continue;
        }
        result.set(norm, {
          path: norm,
          mtime: stat.mtime,
          size: stat.size,
        });
      }

      for (const folderPath of listing.folders) {
        const norm = normalizePath(folderPath);
        if (!filter.shouldEnterDirectory(norm)) {
          continue;
        }
        await walk(norm);
      }
    };

    await walk("");
    return result;
  }

  private async ensureLocalParentDir(filePath: string): Promise<void> {
    const parent = getParentDir(filePath);
    if (!parent) return;

    const adapter = this.app.vault.adapter;
    const segments = parent.split("/");
    let current = "";
    for (const seg of segments) {
      current = current ? `${current}/${seg}` : seg;
      if (!(await adapter.exists(current))) {
        await adapter.mkdir(current);
      }
    }
  }

  private isPluginStateFile(normPath: string): boolean {
    const configDir = normalizePath(this.app.vault.configDir);
    const ownDataPath = joinPath(configDir, "plugins", this.pluginId, "data.json");
    return normPath === ownDataPath;
  }
}

export function isPlanEmpty(plan: SyncPlan): boolean {
  return (
    plan.uploads.length === 0 &&
    plan.downloads.length === 0 &&
    plan.deletesLocal.length === 0 &&
    plan.deletesRemote.length === 0 &&
    plan.conflicts.length === 0
  );
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
