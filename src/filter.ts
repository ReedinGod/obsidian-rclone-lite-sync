import { FilterSettings, normalizePath } from "./types";

interface CompiledRule {
  raw: string;
  isRegex: boolean;
  regex?: RegExp;
  normalized?: string;
}

function parseRules(rawText: string): CompiledRule[] {
  const lines = rawText.split(/\r?\n/);
  const rules: CompiledRule[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    // Regex literal syntax: /pattern/flags
    if (trimmed.startsWith("/") && trimmed.length > 2) {
      const lastSlash = trimmed.lastIndexOf("/");
      if (lastSlash > 0) {
        const pattern = trimmed.slice(1, lastSlash);
        const flags = trimmed.slice(lastSlash + 1);
        try {
          rules.push({
            raw: trimmed,
            isRegex: true,
            regex: new RegExp(pattern, flags),
          });
          continue;
        } catch {
          // Fall through to treat invalid regex as literal path
        }
      }
    }

    // Wildcard glob (e.g. *.tmp or *01_青少年备课讲义) matches any segment or subtree
    if (trimmed.includes("*") && !trimmed.includes("/")) {
      const escaped = trimmed
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*");
      rules.push({
        raw: trimmed,
        isRegex: true,
        regex: new RegExp(`(^|/)${escaped}(/|$)`),
      });
      continue;
    }

    rules.push({
      raw: trimmed,
      isRegex: false,
      normalized: normalizePath(trimmed),
    });
  }

  return rules;
}

function matchesWhitelistRule(normPath: string, rule: CompiledRule): boolean {
  if (rule.isRegex && rule.regex) {
    return rule.regex.test(normPath);
  }
  if (!rule.normalized) {
    return false;
  }
  return normPath === rule.normalized || normPath.startsWith(rule.normalized + "/");
}

function matchesBlacklistRule(normPath: string, rule: CompiledRule): boolean {
  if (rule.isRegex && rule.regex) {
    return rule.regex.test(normPath);
  }
  if (!rule.normalized) {
    return false;
  }
  if (normPath === rule.normalized || normPath.startsWith(rule.normalized + "/")) {
    return true;
  }
  // If single segment name (e.g. _audio or .DS_Store), match anywhere in the path
  if (!rule.normalized.includes("/")) {
    const segments = normPath.split("/");
    return segments.includes(rule.normalized);
  }
  return false;
}

export class PathFilter {
  private readonly whitelist: CompiledRule[];
  private readonly blacklist: CompiledRule[];
  private readonly syncObsidianConfig: boolean;
  private readonly syncRootMarkdown: boolean;
  private readonly configDir: string;
  private readonly maxBytes: number;

  constructor(settings: FilterSettings, configDir: string) {
    this.whitelist = parseRules(settings.whitelist);
    this.blacklist = parseRules(settings.blacklist);
    this.syncObsidianConfig = settings.syncObsidianConfig;
    this.syncRootMarkdown = Boolean(settings.syncRootMarkdown);
    this.configDir = normalizePath(configDir);
    this.maxBytes =
      settings.maxFileSizeMB > 0 ? settings.maxFileSizeMB * 1024 * 1024 : 0;
  }

  /**
   * Returns true if the path passes filtering and may be synced.
   * Execution order:
   * 1. Check configDir independent toggle.
   * 2. If whitelist is non-empty, path must match whitelist (unless exempted by syncObsidianConfig).
   * 3. Exclude if path matches blacklist.
   * 4. Exclude if size exceeds maxFileSizeMB (when size is provided).
   */
  public shouldSync(path: string, sizeBytes?: number): boolean {
    const norm = normalizePath(path);
    if (!norm) {
      return false;
    }

    const isConfigPath =
      this.configDir.length > 0 &&
      (norm === this.configDir || norm.startsWith(this.configDir + "/"));

    // 1. Independent configDir toggle
    if (isConfigPath && !this.syncObsidianConfig) {
      return false;
    }

    // 2. Whitelist check (if non-empty)
    const isRootMarkdown =
      this.syncRootMarkdown &&
      !norm.includes("/") &&
      norm.toLowerCase().endsWith(".md");
    if (
      this.whitelist.length > 0 &&
      !(isConfigPath && this.syncObsidianConfig) &&
      !isRootMarkdown
    ) {
      const matchedWhitelist = this.whitelist.some((rule) =>
        matchesWhitelistRule(norm, rule)
      );
      if (!matchedWhitelist) {
        return false;
      }
    }

    // 3. Blacklist check
    const matchedBlacklist = this.blacklist.some((rule) =>
      matchesBlacklistRule(norm, rule)
    );
    if (matchedBlacklist) {
      return false;
    }

    // 4. Max file size check
    if (this.maxBytes > 0 && typeof sizeBytes === "number" && sizeBytes > this.maxBytes) {
      return false;
    }

    return true;
  }

  /**
   * Helper for directory traversal: returns true if we should descend into `dirPath`.
   */
  public shouldEnterDirectory(dirPath: string): boolean {
    const norm = normalizePath(dirPath);
    if (!norm) {
      return true;
    }

    const isConfigDir =
      this.configDir.length > 0 &&
      (norm === this.configDir || norm.startsWith(this.configDir + "/"));
    if (isConfigDir && !this.syncObsidianConfig) {
      return false;
    }

    // Exclude blacklisted directories early
    if (this.blacklist.some((rule) => matchesBlacklistRule(norm, rule))) {
      return false;
    }

    if (this.whitelist.length === 0 || (isConfigDir && this.syncObsidianConfig)) {
      return true;
    }

    // Enter directory if it matches whitelist OR is a parent of a whitelist rule
    return this.whitelist.some((rule) => {
      if (rule.isRegex) {
        // Cannot safely prune parent directories for arbitrary regexes
        return true;
      }
      if (!rule.normalized) {
        return false;
      }
      return (
        norm === rule.normalized ||
        norm.startsWith(rule.normalized + "/") ||
        rule.normalized.startsWith(norm + "/")
      );
    });
  }

  /**
   * Returns literal top-level remote directory roots to scan when whitelist
   * contains only literal relative paths, or null if a full root scan is required.
   */
  public getRemoteScanRoots(): string[] | null {
    if (this.whitelist.length === 0) {
      return null;
    }
    if (this.whitelist.some((rule) => rule.isRegex || !rule.normalized)) {
      return null;
    }

    const candidates = this.whitelist.map((rule) => rule.normalized!);
    if (this.syncObsidianConfig && this.configDir) {
      candidates.push(this.configDir);
    }

    // Deduplicate and drop child paths whose parent is already included
    const sorted = Array.from(new Set(candidates)).sort((a, b) => a.length - b.length);
    const roots: string[] = [];
    for (const candidate of sorted) {
      if (roots.some((r) => candidate === r || candidate.startsWith(r + "/"))) {
        continue;
      }
      roots.push(candidate);
    }
    return roots;
  }
}
