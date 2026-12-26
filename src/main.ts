import { Notice, Plugin } from "obsidian";
import { RCloneLiteSettingTab } from "./settings";
import { isPlanEmpty, SyncEngine } from "./sync-engine";
import {
  ConflictResolution,
  DEFAULT_SETTINGS,
  getSnapshotTargetKey,
  PluginData,
  PluginSettings,
  SnapshotEntry,
} from "./types";
import { SyncPreviewModal } from "./ui/preview-modal";

export default class RCloneLiteSyncPlugin extends Plugin {
  public settings: PluginSettings = DEFAULT_SETTINGS;
  public snapshot: Record<string, SnapshotEntry> = {};
  public lastSyncAt: number | null = null;
  public lastSyncDiagText: string | null = null;

  private snapshotTargetKey: string | null = null;
  private snapshotsByTarget: Record<string, Record<string, SnapshotEntry>> = {};
  private isSyncing = false;
  private syncEngine!: SyncEngine;
  private intervalTimerId: number | null = null;
  private startupTimeoutId: number | null = null;
  private statusBarEl: HTMLElement | null = null;
  private lastSyncStatus: "idle" | "syncing" | "success" | "error" = "idle";
  private lastSyncError: string | null = null;

  public async onload(): Promise<void> {
    await this.loadPluginData();
    this.syncEngine = new SyncEngine(this.app, this.manifest.id);

    // 底部状态栏显示上次同步状态与相对时间（点击可手动同步）
    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("mod-clickable");
    this.statusBarEl.addEventListener("click", () => {
      void this.triggerSync(true);
    });
    if (this.lastSyncAt) {
      this.lastSyncStatus = "success";
    }
    this.updateStatusBar();
    this.registerInterval(
      window.setInterval(() => {
        this.updateStatusBar();
      }, 30_000)
    );

    // 左侧 Ribbon 手动同步图标
    this.addRibbonIcon("refresh-cw", "RClone Lite Sync: 同步", () => {
      void this.triggerSync(true);
    });

    // 命令面板快捷触发
    this.addCommand({
      id: "sync-now",
      name: "立即同步",
      callback: () => {
        void this.triggerSync(true);
      },
    });

    this.addCommand({
      id: "sync-dry-run",
      name: "预览同步差异 (Dry-run)",
      callback: () => {
        void this.triggerSync(true, true);
      },
    });

    this.addSettingTab(new RCloneLiteSettingTab(this.app, this));

    // 启动完成后延迟 3~5 秒自动同步 1 次
    this.app.workspace.onLayoutReady(() => {
      if (this.settings.autoSyncOnStartup) {
        const clampedSeconds = Math.min(
          5,
          Math.max(3, this.settings.startupDelaySeconds || 4)
        );
        this.startupTimeoutId = window.setTimeout(() => {
          this.startupTimeoutId = null;
          void this.triggerSync(false);
        }, clampedSeconds * 1000);
      }

      this.restartAutoSyncTimer();
    });
  }

  public onunload(): void {
    if (this.startupTimeoutId !== null) {
      window.clearTimeout(this.startupTimeoutId);
      this.startupTimeoutId = null;
    }
    this.clearAutoSyncTimer();
  }

  public restartAutoSyncTimer(): void {
    this.clearAutoSyncTimer();
    const minutes = this.settings.autoSyncIntervalMinutes;
    if (!minutes || minutes <= 0) {
      return;
    }
    const ms = minutes * 60 * 1000;
    this.intervalTimerId = window.setInterval(() => {
      void this.triggerSync(false);
    }, ms);
    this.registerInterval(this.intervalTimerId);
  }

  private clearAutoSyncTimer(): void {
    if (this.intervalTimerId !== null) {
      window.clearInterval(this.intervalTimerId);
      this.intervalTimerId = null;
    }
  }

  public async loadPluginData(): Promise<void> {
    const raw = (await this.loadData()) as Partial<PluginData> | null;
    const savedSettings = raw?.settings;

    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(savedSettings ?? {}),
      webdav: {
        ...DEFAULT_SETTINGS.webdav,
        ...(savedSettings?.webdav ?? {}),
      },
      gdrive: {
        ...DEFAULT_SETTINGS.gdrive,
        ...(savedSettings?.gdrive ?? {}),
      },
      crypt: {
        ...DEFAULT_SETTINGS.crypt,
        ...(savedSettings?.crypt ?? {}),
      },
      filter: {
        ...DEFAULT_SETTINGS.filter,
        ...(savedSettings?.filter ?? {}),
      },
    };

    this.snapshotsByTarget = raw?.snapshots ? { ...raw.snapshots } : {};
    this.snapshotTargetKey =
      typeof raw?.snapshotTargetKey === "string" ? raw.snapshotTargetKey : null;
    const currentKey = getSnapshotTargetKey(this.settings);
    if (this.snapshotsByTarget[currentKey]) {
      this.snapshot = { ...this.snapshotsByTarget[currentKey] };
    } else if (this.snapshotTargetKey === currentKey && raw?.snapshot) {
      this.snapshot = { ...raw.snapshot };
      this.snapshotsByTarget[currentKey] = { ...this.snapshot };
    } else {
      // Switching to a different backend / basePath / folderId / crypt mode
      // must NOT reuse another target's snapshot (prevents false local deletions).
      this.snapshot = {};
    }
    this.lastSyncAt = typeof raw?.lastSyncAt === "number" ? raw.lastSyncAt : null;
  }

  public async savePluginData(): Promise<void> {
    const data: PluginData = {
      settings: this.settings,
      snapshot: this.snapshot,
      snapshotTargetKey: this.snapshotTargetKey ?? undefined,
      snapshots: this.snapshotsByTarget,
      lastSyncAt: this.lastSyncAt,
    };
    await this.saveData(data);
  }

  public async clearSnapshot(): Promise<void> {
    const currentKey = getSnapshotTargetKey(this.settings);
    this.snapshot = {};
    delete this.snapshotsByTarget[currentKey];
    this.snapshotTargetKey = currentKey;
    this.lastSyncAt = null;
    await this.savePluginData();
    new Notice("已清空当前后端的本地同步快照");
  }

  /**
   * 触发同步，内建 isSyncing 防重入锁。
   */
  public async triggerSync(
    isManual: boolean,
    forceDryRun = false
  ): Promise<void> {
    if (this.isSyncing) {
      if (isManual) {
        new Notice("正在同步中，请稍候…");
      }
      return;
    }

    this.isSyncing = true;
    this.lastSyncStatus = "syncing";
    this.lastSyncError = null;
    this.updateStatusBar();
    const statusNotice = isManual
      ? new Notice("RClone Lite Sync: 正在比对文件…", 0)
      : null;

    try {
      const targetKey = getSnapshotTargetKey(this.settings);
      const activeSnapshot = this.snapshotsByTarget[targetKey] ?? {};
      this.snapshot = activeSnapshot;
      this.snapshotTargetKey = targetKey;

      const context = await this.syncEngine.buildPlan(
        this.settings,
        activeSnapshot
      );

      if (isPlanEmpty(context.plan)) {
        statusNotice?.hide();
        // 即使没有增删改，也为首次一致的配对文件写入快照
        const { result, nextSnapshot } = await this.syncEngine.executePlan(
          context,
          activeSnapshot
        );
        if (result.snapshotUpdated) {
          this.snapshot = nextSnapshot;
          this.snapshotsByTarget[targetKey] = nextSnapshot;
        }
        this.lastSyncAt = Date.now();
        this.lastSyncStatus = "success";
        this.lastSyncError = null;
        await this.savePluginData();

        const d = context.diagnostics;
        const sampleSuffix =
          d.sampleFilteredPaths.length > 0
            ? ` · 被过滤示例：${d.sampleFilteredPaths.join(" | ")}`
            : "";
        this.lastSyncDiagText = `远端共 ${d.remoteTotalFiles} · 匹配 ${d.remoteMatched} · 解密跳过 ${d.remoteDecryptFailed} · 过滤跳过 ${d.remoteFilteredOut} · 本地 ${d.localCount}${sampleSuffix}`;

        if (isManual) {
          new Notice(`RClone Lite Sync: 所有文件已是最新，无需同步（${this.lastSyncDiagText}）`, 10000);
        }
        return;
      }

      const shouldPreview =
        forceDryRun || (isManual && this.settings.dryRunOnManualSync);

      if (shouldPreview) {
        statusNotice?.hide();
        let modalConfirmed = false;
        await new Promise<void>((resolve) => {
          const modal = new SyncPreviewModal(
            this.app,
            context.plan,
            this.settings.syncMode ?? "bidirectional",
            async (conflictResolutions) => {
              modalConfirmed = true;
              const execNotice = new Notice(
                "RClone Lite Sync: 正在执行同步…",
                0
              );
              try {
                await this.runExecute(context, conflictResolutions);
              } finally {
                execNotice.hide();
                resolve();
              }
            }
          );

          const originalOnClose = modal.onClose.bind(modal);
          modal.onClose = () => {
            originalOnClose();
            if (!modalConfirmed) {
              resolve();
            }
          };

          modal.open();
        });
        return;
      }

      statusNotice?.setMessage("RClone Lite Sync: 正在执行同步…");
      await this.runExecute(context);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastSyncStatus = "error";
      this.lastSyncError = msg;
      new Notice(`RClone Lite Sync 失败: ${msg}`, 8000);
      console.error("[rclone-lite-sync]", err);
    } finally {
      statusNotice?.hide();
      this.isSyncing = false;
      if (this.lastSyncStatus === "syncing") {
        this.lastSyncStatus = this.lastSyncAt ? "success" : "idle";
      }
      this.updateStatusBar();
    }
  }

  private async runExecute(
    context: Parameters<SyncEngine["executePlan"]>[0],
    conflictResolutions?: Record<string, ConflictResolution>
  ): Promise<void> {
    const targetKey = getSnapshotTargetKey(this.settings);
    const activeSnapshot = this.snapshotsByTarget[targetKey] ?? {};
    const { result, nextSnapshot } = await this.syncEngine.executePlan(
      context,
      activeSnapshot,
      conflictResolutions
    );
    this.snapshot = nextSnapshot;
    this.snapshotTargetKey = targetKey;
    this.snapshotsByTarget[targetKey] = nextSnapshot;
    this.lastSyncAt = Date.now();
    await this.savePluginData();

    const totalDeletes = result.deletedLocal + result.deletedRemote;
    const summary = `同步完成：上传 ${result.uploaded} · 下载 ${result.downloaded} · 删除 ${totalDeletes} · 冲突 ${result.conflicts}`;

    if (result.errors.length > 0) {
      this.lastSyncStatus = "error";
      this.lastSyncError = result.errors[0];
      new Notice(
        `${summary}（${result.errors.length} 个错误，详见控制台）`,
        8000
      );
      console.error("[rclone-lite-sync] sync errors:", result.errors);
    } else {
      this.lastSyncStatus = "success";
      this.lastSyncError = null;
      new Notice(summary, 5000);
    }
    this.updateStatusBar();
  }

  private updateStatusBar(): void {
    if (!this.statusBarEl) return;

    if (this.lastSyncStatus === "syncing") {
      this.statusBarEl.setText("RClone Sync: 同步中…");
      this.statusBarEl.setAttr("aria-label", "RClone Lite Sync 正在同步中");
      return;
    }

    if (this.lastSyncStatus === "error") {
      const suffix = this.lastSyncAt
        ? `（${formatRelativeTime(this.lastSyncAt)}失败）`
        : "";
      this.statusBarEl.setText(`RClone Sync: 同步失败${suffix}`);
      this.statusBarEl.setAttr(
        "aria-label",
        this.lastSyncError
          ? `同步失败：${this.lastSyncError}`
          : "上次同步失败，点击重试"
      );
      return;
    }

    if (this.lastSyncAt) {
      const rel = formatRelativeTime(this.lastSyncAt);
      this.statusBarEl.setText(`RClone Sync: ${rel}同步`);
      this.statusBarEl.setAttr(
        "aria-label",
        `上次同步：${new Date(this.lastSyncAt).toLocaleString()}（点击立即同步）`
      );
      return;
    }

    this.statusBarEl.setText("RClone Sync: 未同步");
    this.statusBarEl.setAttr("aria-label", "尚未同步，点击立即同步");
  }
}

function formatRelativeTime(timestampMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 60) {
    return "刚刚";
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin} 分钟前`;
  }
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) {
    return `${diffHour} 小时前`;
  }
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} 天前`;
}
