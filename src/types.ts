export type SyncBackendType = "webdav" | "gdrive";
export type SyncMode = "bidirectional" | "upload-only" | "download-only";
export type ConflictResolution = "keep-local" | "use-remote" | "backup-remote";
export type FilenameEncryptionMode = "standard" | "obfuscate" | "off";
export type AutoSyncIntervalMinutes = 0 | 15 | 30 | 60;

export interface WebDAVSettings {
  url: string;
  username: string;
  password: string;
  basePath: string;
}

export interface GoogleDriveSettings {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  folderId: string;
}

export interface CryptSettings {
  enabled: boolean;
  password: string;
  password2: string;
  filenameEncryption: FilenameEncryptionMode;
}

export interface FilterSettings {
  whitelist: string;
  blacklist: string;
  syncObsidianConfig: boolean;
  syncRootMarkdown?: boolean;
  maxFileSizeMB: number;
}

export interface PluginSettings {
  backendType: SyncBackendType;
  syncMode: SyncMode;
  webdav: WebDAVSettings;
  gdrive: GoogleDriveSettings;
  crypt: CryptSettings;
  filter: FilterSettings;
  autoSyncOnStartup: boolean;
  startupDelaySeconds: number;
  autoSyncIntervalMinutes: AutoSyncIntervalMinutes;
  dryRunOnManualSync: boolean;
  maxConcurrency: number;
}

export interface SnapshotEntry {
  path: string;
  mtime: number;
  size: number;
  /** Last known remote modification time (ms) to avoid false diffs across WebDAV/Drive clocks */
  remoteMtime?: number;
  /** Last known remote byte size (encrypted size when crypt is enabled) */
  remoteSize?: number;
}

export interface PluginData {
  settings: PluginSettings;
  snapshot: Record<string, SnapshotEntry>;
  snapshotTargetKey?: string;
  snapshots?: Record<string, Record<string, SnapshotEntry>>;
  lastSyncAt: number | null;
}

export function getSnapshotTargetKey(settings: PluginSettings): string {
  const cryptKey = settings.crypt.enabled
    ? `crypt=1:${settings.crypt.filenameEncryption}`
    : "crypt=0";
  if (settings.backendType === "gdrive") {
    return `gdrive::${settings.gdrive.folderId.trim()}::${cryptKey}`;
  }
  const url = settings.webdav.url.trim().replace(/\/+$/, "").toLowerCase();
  const base = normalizePath(settings.webdav.basePath);
  return `webdav::${url}::${base}::${cryptKey}`;
}

export interface RemoteFileMeta {
  /** Normalized remote path relative to basePath/folderId using forward slashes */
  path: string;
  /** Modification timestamp in milliseconds */
  mtime: number;
  /** File size in bytes (encrypted size if crypt enabled) */
  size: number;
  isDir: boolean;
  /** Backend-specific identifier (e.g., Google Drive file ID) */
  id?: string;
}

export interface SyncBackend {
  listFiles(basePath?: string, recursive?: boolean): Promise<RemoteFileMeta[]>;
  downloadFile(remotePath: string): Promise<ArrayBuffer>;
  uploadFile(remotePath: string, data: ArrayBuffer, mtime?: number): Promise<void>;
  deleteFile(remotePath: string): Promise<void>;
  mkdir(remotePath: string): Promise<void>;
}

export interface UploadAction {
  path: string;
  localMtime: number;
  localSize: number;
  reason: "new-local" | "modified-local";
}

export interface DownloadAction {
  path: string;
  remoteMtime: number;
  remoteSize: number;
  reason: "new-remote" | "modified-remote";
}

export interface DeleteAction {
  path: string;
}

export interface ConflictAction {
  path: string;
  localMtime: number;
  localSize: number;
  remoteMtime: number;
  remoteSize: number;
  conflictPath: string;
}

export interface SyncPlan {
  uploads: UploadAction[];
  downloads: DownloadAction[];
  deletesLocal: DeleteAction[];
  deletesRemote: DeleteAction[];
  conflicts: ConflictAction[];
}

export interface SyncResult {
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: number;
  errors: string[];
  snapshotUpdated: boolean;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  backendType: "webdav",
  syncMode: "bidirectional",
  webdav: {
    url: "",
    username: "",
    password: "",
    basePath: "/obsidian-sync",
  },
  gdrive: {
    clientId: "",
    clientSecret: "",
    refreshToken: "",
    folderId: "",
  },
  crypt: {
    enabled: false,
    password: "",
    password2: "",
    filenameEncryption: "standard",
  },
  filter: {
    whitelist: "【工作】计划和会议\nTemp",
    blacklist: "_audio\n.DS_Store\nThumbs.db\n*.tmp",
    syncObsidianConfig: false,
    syncRootMarkdown: false,
    maxFileSizeMB: 20,
  },
  autoSyncOnStartup: false,
  startupDelaySeconds: 4,
  autoSyncIntervalMinutes: 0,
  dryRunOnManualSync: true,
  maxConcurrency: 5,
};

export function normalizePath(p: string): string {
  return p
    .normalize("NFC")
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

export function getParentDir(p: string): string {
  const norm = normalizePath(p);
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? "" : norm.slice(0, idx);
}

export function getBaseName(p: string): string {
  const norm = normalizePath(p);
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? norm : norm.slice(idx + 1);
}

export function joinPath(...parts: string[]): string {
  return normalizePath(parts.filter((p) => p.length > 0).join("/"));
}
