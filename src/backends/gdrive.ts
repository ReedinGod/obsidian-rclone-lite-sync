import { requestUrl } from "obsidian";
import {
  getBaseName,
  getParentDir,
  GoogleDriveSettings,
  joinPath,
  normalizePath,
  RemoteFileMeta,
  SyncBackend,
} from "../types";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_MIME = "application/vnd.google-apps.folder";

const textEncoder = new TextEncoder();

interface DriveFileResource {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
}

interface DriveListResponse {
  files?: DriveFileResource[];
  nextPageToken?: string;
}

function escapeDriveQueryValue(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function buildMultipartBody(
  metadata: Record<string, unknown>,
  content: ArrayBuffer,
  contentType = "application/octet-stream"
): { body: ArrayBuffer; boundary: string } {
  const boundary = `-------rclone_lite_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const metaJson = JSON.stringify(metadata);

  const part1 = textEncoder.encode(
    `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${metaJson}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`
  );
  const part2 = new Uint8Array(content);
  const part3 = textEncoder.encode(`\r\n--${boundary}--\r\n`);

  const merged = new Uint8Array(part1.length + part2.length + part3.length);
  merged.set(part1, 0);
  merged.set(part2, part1.length);
  merged.set(part3, part1.length + part2.length);

  return {
    body: merged.buffer.slice(merged.byteOffset, merged.byteOffset + merged.byteLength),
    boundary,
  };
}

export class GoogleDriveBackend implements SyncBackend {
  private readonly settings: GoogleDriveSettings;
  private accessToken: string | null = null;
  private tokenExpiresAt = 0;

  private readonly fileIdCache = new Map<string, string>();
  private readonly dirIdCache = new Map<string, string>();
  private readonly concurrency: number;

  constructor(settings: GoogleDriveSettings, concurrency = 5) {
    this.settings = settings;
    this.concurrency = Math.max(1, Math.min(16, Math.floor(concurrency) || 5));
    if (settings.folderId.trim()) {
      this.dirIdCache.set("", settings.folderId.trim());
    }
  }

  private get rootFolderId(): string {
    const id = this.settings.folderId.trim();
    if (!id) {
      throw new Error("Google Drive target Folder ID is not configured.");
    }
    return id;
  }

  private async ensureAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiresAt - 60_000) {
      return this.accessToken;
    }

    const { clientId, clientSecret, refreshToken } = this.settings;
    if (!clientId.trim() || !clientSecret.trim() || !refreshToken.trim()) {
      throw new Error(
        "Google Drive Client ID, Client Secret, and Refresh Token are required."
      );
    }

    const params = new URLSearchParams({
      client_id: clientId.trim(),
      client_secret: clientSecret.trim(),
      refresh_token: refreshToken.trim(),
      grant_type: "refresh_token",
    });

    const res = await requestUrl({
      url: TOKEN_URL,
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
      throw: false,
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        `Google OAuth token refresh failed (${res.status}): ${res.text}`
      );
    }

    const data = res.json as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      throw new Error("Google OAuth response did not include access_token.");
    }

    this.accessToken = data.access_token;
    const expiresInSec = data.expires_in ?? 3600;
    this.tokenExpiresAt = Date.now() + expiresInSec * 1000;
    return this.accessToken;
  }

  public async listFiles(basePath = "", recursive = true): Promise<RemoteFileMeta[]> {
    const startRel = normalizePath(basePath);
    const rootId = this.rootFolderId;

    if (!startRel) {
      this.fileIdCache.clear();
      this.dirIdCache.clear();
    }
    this.dirIdCache.set("", rootId);

    const results: RemoteFileMeta[] = [];
    let startFolderId = rootId;
    if (startRel) {
      const resolved = await this.findChildId(rootId, startRel);
      if (!resolved) {
        return [];
      }
      startFolderId = resolved;
      this.dirIdCache.set(startRel, startFolderId);
    }

    const queue: Array<{ folderId: string; prefix: string }> = [
      { folderId: startFolderId, prefix: startRel },
    ];
    while (queue.length > 0) {
      const batch = queue.splice(0, this.concurrency);
      const discovered = await Promise.all(
        batch.map((item) => this.listSingleFolder(item.folderId, item.prefix, results))
      );
      if (!recursive) {
        break;
      }
      for (const subfolders of discovered) {
        for (const sub of subfolders) {
          queue.push(sub);
        }
      }
    }
    return results;
  }

  private async listSingleFolder(
    folderId: string,
    prefix: string,
    out: RemoteFileMeta[]
  ): Promise<Array<{ folderId: string; prefix: string }>> {
    const token = await this.ensureAccessToken();
    const subfolders: Array<{ folderId: string; prefix: string }> = [];
    let pageToken: string | undefined;

    do {
      const query = `'${escapeDriveQueryValue(folderId)}' in parents and trashed = false`;
      const params = new URLSearchParams({
        q: query,
        fields: "nextPageToken, files(id, name, mimeType, size, modifiedTime)",
        pageSize: "1000",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
      });
      if (pageToken) {
        params.set("pageToken", pageToken);
      }

      const res = await requestUrl({
        url: `${DRIVE_API}/files?${params.toString()}`,
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
        },
        throw: false,
      });

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Google Drive list failed (${res.status}): ${res.text}`);
      }

      const data = res.json as DriveListResponse;
      const files = data.files ?? [];

      for (const f of files) {
        const relPath = joinPath(prefix, f.name);
        const mtime = f.modifiedTime ? Date.parse(f.modifiedTime) || 0 : 0;

        if (f.mimeType === FOLDER_MIME) {
          this.dirIdCache.set(relPath, f.id);
          out.push({ path: relPath, mtime, size: 0, isDir: true, id: f.id });
          subfolders.push({ folderId: f.id, prefix: relPath });
        } else {
          this.fileIdCache.set(relPath, f.id);
          const size = f.size ? parseInt(f.size, 10) || 0 : 0;
          out.push({ path: relPath, mtime, size, isDir: false, id: f.id });
        }
      }

      pageToken = data.nextPageToken;
    } while (pageToken);

    return subfolders;
  }

  private async findChildId(
    parentId: string,
    relPath: string
  ): Promise<string | null> {
    const norm = normalizePath(relPath);
    if (!norm) return parentId;

    const segments = norm.split("/");
    let currentParent = parentId;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const token = await this.ensureAccessToken();
      const query =
        `'${escapeDriveQueryValue(currentParent)}' in parents and ` +
        `name = '${escapeDriveQueryValue(seg)}' and trashed = false`;
      const params = new URLSearchParams({
        q: query,
        fields: "files(id, name, mimeType)",
        pageSize: "5",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
      });

      const res = await requestUrl({
        url: `${DRIVE_API}/files?${params.toString()}`,
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
        },
        throw: false,
      });

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Google Drive lookup failed (${res.status}): ${res.text}`);
      }

      const data = res.json as DriveListResponse;
      const match = data.files?.[0];
      if (!match) {
        return null;
      }
      currentParent = match.id;
    }

    return currentParent;
  }

  private async resolveFileId(remotePath: string): Promise<string | null> {
    const norm = normalizePath(remotePath);
    const cached = this.fileIdCache.get(norm);
    if (cached) return cached;

    const found = await this.findChildId(this.rootFolderId, norm);
    if (found) {
      this.fileIdCache.set(norm, found);
    }
    return found;
  }

  private async ensureFolderId(dirPath: string): Promise<string> {
    const norm = normalizePath(dirPath);
    if (!norm) return this.rootFolderId;

    const cached = this.dirIdCache.get(norm);
    if (cached) return cached;

    const segments = norm.split("/");
    let currentPath = "";
    let parentId = this.rootFolderId;

    for (const seg of segments) {
      currentPath = currentPath ? `${currentPath}/${seg}` : seg;
      const segCached = this.dirIdCache.get(currentPath);
      if (segCached) {
        parentId = segCached;
        continue;
      }

      const token = await this.ensureAccessToken();
      const query =
        `'${escapeDriveQueryValue(parentId)}' in parents and ` +
        `name = '${escapeDriveQueryValue(seg)}' and ` +
        `mimeType = '${FOLDER_MIME}' and trashed = false`;
      const params = new URLSearchParams({
        q: query,
        fields: "files(id, name)",
        pageSize: "5",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
      });

      const searchRes = await requestUrl({
        url: `${DRIVE_API}/files?${params.toString()}`,
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
        },
        throw: false,
      });

      if (searchRes.status < 200 || searchRes.status >= 300) {
        throw new Error(
          `Google Drive folder search failed (${searchRes.status}): ${searchRes.text}`
        );
      }

      const existing = (searchRes.json as DriveListResponse).files?.[0];
      if (existing) {
        parentId = existing.id;
        this.dirIdCache.set(currentPath, existing.id);
        continue;
      }

      const createRes = await requestUrl({
        url: `${DRIVE_API}/files?supportsAllDrives=true`,
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json; charset=UTF-8",
        },
        body: JSON.stringify({
          name: seg,
          mimeType: FOLDER_MIME,
          parents: [parentId],
        }),
        throw: false,
      });

      if (createRes.status < 200 || createRes.status >= 300) {
        throw new Error(
          `Google Drive folder create failed (${createRes.status}): ${createRes.text}`
        );
      }

      const created = createRes.json as { id: string };
      parentId = created.id;
      this.dirIdCache.set(currentPath, created.id);
    }

    return parentId;
  }

  public async downloadFile(remotePath: string): Promise<ArrayBuffer> {
    const fileId = await this.resolveFileId(remotePath);
    if (!fileId) {
      throw new Error(`Google Drive file not found: ${remotePath}`);
    }

    const token = await this.ensureAccessToken();
    const res = await requestUrl({
      url: `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
      throw: false,
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        `Google Drive download failed (${res.status}) for ${remotePath}`
      );
    }
    return res.arrayBuffer;
  }

  public async uploadFile(
    remotePath: string,
    data: ArrayBuffer,
    mtime?: number
  ): Promise<void> {
    const norm = normalizePath(remotePath);
    const parentPath = getParentDir(norm);
    const fileName = getBaseName(norm);
    const parentId = await this.ensureFolderId(parentPath);
    const existingId = await this.resolveFileId(norm);
    const token = await this.ensureAccessToken();

    const metadata: Record<string, unknown> = existingId
      ? { name: fileName }
      : { name: fileName, parents: [parentId] };

    if (mtime && mtime > 0) {
      metadata.modifiedTime = new Date(mtime).toISOString();
    }

    const { body, boundary } = buildMultipartBody(metadata, data);
    const url = existingId
      ? `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(existingId)}?uploadType=multipart&supportsAllDrives=true`
      : `${DRIVE_UPLOAD_API}/files?uploadType=multipart&supportsAllDrives=true`;

    const res = await requestUrl({
      url,
      method: existingId ? "PATCH" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body,
      throw: false,
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        `Google Drive upload failed (${res.status}) for ${remotePath}: ${res.text}`
      );
    }

    const uploaded = res.json as { id?: string };
    if (uploaded.id) {
      this.fileIdCache.set(norm, uploaded.id);
    }
  }

  public async deleteFile(remotePath: string): Promise<void> {
    const norm = normalizePath(remotePath);
    const fileId = await this.resolveFileId(norm);
    if (!fileId) {
      return;
    }

    const token = await this.ensureAccessToken();
    const res = await requestUrl({
      url: `${DRIVE_API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`,
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
      },
      throw: false,
    });

    if (res.status === 404) {
      this.fileIdCache.delete(norm);
      return;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        `Google Drive delete failed (${res.status}) for ${remotePath}: ${res.text}`
      );
    }

    this.fileIdCache.delete(norm);
  }

  public async mkdir(remotePath: string): Promise<void> {
    await this.ensureFolderId(remotePath);
  }
}
