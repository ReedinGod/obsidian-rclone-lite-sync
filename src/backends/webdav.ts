import { requestUrl, RequestUrlResponse } from "obsidian";
import {
  getParentDir,
  joinPath,
  normalizePath,
  RemoteFileMeta,
  SyncBackend,
  WebDAVSettings,
} from "../types";

const textEncoder = new TextEncoder();

function encodeBase64Utf8(input: string): string {
  const bytes = textEncoder.encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function encodePathSegments(relPath: string): string {
  const norm = normalizePath(relPath);
  if (!norm) return "";
  return norm
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function getLocalNameText(el: Element, localName: string): string | null {
  const target = localName.toLowerCase();
  const nodes = el.getElementsByTagName("*");
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.localName?.toLowerCase() === target) {
      return node.textContent;
    }
  }
  return null;
}

function hasCollectionResourceType(el: Element): boolean {
  const nodes = el.getElementsByTagName("*");
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].localName?.toLowerCase() === "collection") {
      return true;
    }
  }
  return false;
}

function extractResponsePath(href: string): string {
  const trimmed = href.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      return normalizePath(safeDecodeURIComponent(u.pathname));
    } catch {
      return normalizePath(safeDecodeURIComponent(trimmed));
    }
  }
  return normalizePath(safeDecodeURIComponent(trimmed));
}

export class WebDAVBackend implements SyncBackend {
  private readonly serverUrl: string;
  private readonly basePath: string;
  private readonly authHeader: string;
  private readonly serverPathnamePrefix: string;
  private readonly concurrency: number;

  constructor(settings: WebDAVSettings, concurrency = 5) {
    this.serverUrl = settings.url.trim().replace(/\/+$/, "");
    this.basePath = normalizePath(settings.basePath);
    this.concurrency = Math.max(1, Math.min(16, Math.floor(concurrency) || 5));
    const credentials = `${settings.username}:${settings.password}`;
    this.authHeader = `Basic ${encodeBase64Utf8(credentials)}`;

    let pathname = "";
    try {
      pathname = normalizePath(safeDecodeURIComponent(new URL(this.serverUrl).pathname));
    } catch {
      pathname = "";
    }
    this.serverPathnamePrefix = pathname;
  }

  private buildUrl(remotePath: string, isDir = false): string {
    const fullRel = joinPath(this.basePath, remotePath);
    const encoded = encodePathSegments(fullRel);
    const suffix = encoded ? `/${encoded}${isDir ? "/" : ""}` : isDir ? "/" : "";
    return `${this.serverUrl}${suffix}`;
  }

  private getFullBaseDecoded(): string {
    return joinPath(this.serverPathnamePrefix, this.basePath);
  }

  private async request(
    url: string,
    method: string,
    options?: {
      headers?: Record<string, string>;
      body?: string | ArrayBuffer;
      throwOnError?: boolean;
    }
  ): Promise<RequestUrlResponse> {
    if (!this.serverUrl) {
      throw new Error("WebDAV server URL is not configured.");
    }
    return requestUrl({
      url,
      method,
      headers: {
        Authorization: this.authHeader,
        ...(options?.headers ?? {}),
      },
      body: options?.body,
      throw: options?.throwOnError ?? false,
    });
  }

  public async listFiles(basePath = "", recursive = true): Promise<RemoteFileMeta[]> {
    const results: RemoteFileMeta[] = [];
    const startPath = normalizePath(basePath);
    const queue: string[] = [startPath];
    const visited = new Set<string>([startPath]);

    while (queue.length > 0) {
      const batch = queue.splice(0, this.concurrency);
      const discovered = await Promise.all(
        batch.map((rel) => this.listSingleDir(rel, results))
      );
      if (!recursive) {
        break;
      }
      for (const subdirs of discovered) {
        for (const sub of subdirs) {
          if (!visited.has(sub)) {
            visited.add(sub);
            queue.push(sub);
          }
        }
      }
    }
    return results;
  }

  private async listSingleDir(
    currentRel: string,
    out: RemoteFileMeta[]
  ): Promise<string[]> {
    const subdirs: string[] = [];
    const url = this.buildUrl(currentRel, true);
    const propfindBody = `<?xml version="1.0" encoding="utf-8" ?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getlastmodified/>
  </d:prop>
</d:propfind>`;

    const res = await this.request(url, "PROPFIND", {
      headers: {
        Depth: "1",
        "Content-Type": "application/xml; charset=utf-8",
      },
      body: propfindBody,
      throwOnError: false,
    });

    if (res.status === 404) {
      // Base path does not exist yet on remote
      return subdirs;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`WebDAV PROPFIND failed (${res.status}) for ${url}`);
    }

    const parser = new DOMParser();
    const doc = parser.parseFromString(res.text, "application/xml");
    const responseNodes = Array.from(doc.getElementsByTagName("*")).filter(
      (n) => n.localName?.toLowerCase() === "response"
    );

    const fullBase = this.getFullBaseDecoded();
    const currentFull = joinPath(fullBase, currentRel);

    for (const node of responseNodes) {
      const hrefText = getLocalNameText(node, "href");
      if (!hrefText) continue;

      const decodedFull = extractResponsePath(hrefText);
      // Skip the directory itself
      if (decodedFull === currentFull) {
        continue;
      }

      let relPath = decodedFull;
      if (fullBase) {
        if (decodedFull === fullBase) continue;
        if (decodedFull.startsWith(fullBase + "/")) {
          relPath = decodedFull.slice(fullBase.length + 1);
        } else {
          // Unexpected entry outside base path
          continue;
        }
      }

      const isDir = hasCollectionResourceType(node);
      const sizeStr = getLocalNameText(node, "getcontentlength");
      const lastModStr = getLocalNameText(node, "getlastmodified");

      const size = sizeStr ? parseInt(sizeStr.trim(), 10) || 0 : 0;
      const mtime = lastModStr ? Date.parse(lastModStr.trim()) || 0 : 0;

      if (isDir) {
        out.push({ path: relPath, mtime, size: 0, isDir: true });
        subdirs.push(relPath);
      } else {
        out.push({ path: relPath, mtime, size, isDir: false });
      }
    }
    return subdirs;
  }

  public async downloadFile(remotePath: string): Promise<ArrayBuffer> {
    const url = this.buildUrl(remotePath, false);
    const res = await this.request(url, "GET", { throwOnError: false });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`WebDAV GET failed (${res.status}) for ${remotePath}`);
    }
    return res.arrayBuffer;
  }

  public async uploadFile(
    remotePath: string,
    data: ArrayBuffer,
    _mtime?: number
  ): Promise<void> {
    const parent = getParentDir(remotePath);
    if (parent) {
      await this.mkdir(parent);
    } else if (this.basePath) {
      await this.mkdir("");
    }

    const url = this.buildUrl(remotePath, false);
    const res = await this.request(url, "PUT", {
      headers: {
        "Content-Type": "application/octet-stream",
      },
      body: data,
      throwOnError: false,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`WebDAV PUT failed (${res.status}) for ${remotePath}`);
    }
  }

  public async deleteFile(remotePath: string): Promise<void> {
    const url = this.buildUrl(remotePath, false);
    const res = await this.request(url, "DELETE", { throwOnError: false });
    if (res.status === 404) {
      return;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`WebDAV DELETE failed (${res.status}) for ${remotePath}`);
    }
  }

  public async mkdir(remotePath: string): Promise<void> {
    const fullRel = joinPath(this.basePath, remotePath);
    if (!fullRel) return;

    const segments = fullRel.split("/");
    let accumulated = "";
    for (const seg of segments) {
      accumulated = accumulated ? `${accumulated}/${seg}` : seg;
      const url = `${this.serverUrl}/${encodePathSegments(accumulated)}/`;
      const res = await this.request(url, "MKCOL", { throwOnError: false });
      // 201 Created, 405 Already Exists (RFC 4918), 301/409 handled below
      if (res.status === 201 || res.status === 405 || res.status === 200 || res.status === 204) {
        continue;
      }
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`WebDAV MKCOL failed (${res.status}) for ${accumulated}`);
      }
    }
  }
}
