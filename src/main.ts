import { Notice, Plugin } from "obsidian";
import { RCloneLiteSettingTab } from "./settings";
import { isPlanEmpty, SyncEngine } from "./sync-engine";
import {
  DEFAULT_SETTINGS,
  PluginData,
  PluginSettings,
  SnapshotEntry,
} from "./types";
import { SyncPreviewModal } from "./ui/preview-modal";

export default class RCloneLiteSyncPlugin extends Plugin {
  public settings: PluginSettings = DEFAULT_SETTINGS;
  public snapshot: Record<string, SnapshotEntry> = {};
  public lastSyncAt: number | null = null;

  private isSyncing = false;
  private syncEngine!: SyncEngine;
  private intervalTimerId: number | null = null;
  private startupTimeoutId: number | null = null;

  public async onload(): Promise<void> {
    await this.loadPluginData();
    this.syncEngine = new SyncEngine(this.app, this.manifest.id);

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

    this.snapshot = raw?.snapshot ? { ...raw.snapshot } : {};
    this.lastSyncAt = typeof raw?.lastSyncAt === "number" ? raw.lastSyncAt : null;
  }

  public async savePluginData(): Promise<void> {
    const data: PluginData = {
      settings: this.settings,
      snapshot: this.snapshot,
      lastSyncAt: this.lastSyncAt,
    };
    await this.saveData(data);
  }

  public async clearSnapshot(): Promise<void> {
    this.snapshot = {};
    this.lastSyncAt = null;
    await this.savePluginData();
    new Notice("已清空本地同步快照");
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
    const statusNotice = isManual
      ? new Notice("RClone Lite Sync: 正在比对文件…", 0)
      : null;

    try {
      const context = await this.syncEngine.buildPlan(
        this.settings,
        this.snapshot
      );

      if (isPlanEmpty(context.plan)) {
        statusNotice?.hide();
        // 即使没有增删改，也为首次一致的配对文件写入快照
        const { result, nextSnapshot } = await this.syncEngine.executePlan(
          context,
          this.snapshot
        );
        if (result.snapshotUpdated) {
          this.snapshot = nextSnapshot;
        }
        this.lastSyncAt = Date.now();
        await this.savePluginData();

        if (isManual) {
          new Notice("RClone Lite Sync: 所有文件已是最新，无需同步");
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
            async () => {
              modalConfirmed = true;
              const execNotice = new Notice(
                "RClone Lite Sync: 正在执行同步…",
                0
              );
              try {
                await this.runExecute(context);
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
      new Notice(`RClone Lite Sync 失败: ${msg}`, 8000);
      console.error("[rclone-lite-sync]", err);
    } finally {
      statusNotice?.hide();
      this.isSyncing = false;
    }
  }

  private async runExecute(
    context: Parameters<SyncEngine["executePlan"]>[0]
  ): Promise<void> {
    const { result, nextSnapshot } = await this.syncEngine.executePlan(
      context,
      this.snapshot
    );
    this.snapshot = nextSnapshot;
    this.lastSyncAt = Date.now();
    await this.savePluginData();

    const totalDeletes = result.deletedLocal + result.deletedRemote;
    const summary = `同步完成：上传 ${result.uploaded} · 下载 ${result.downloaded} · 删除 ${totalDeletes} · 冲突 ${result.conflicts}`;

    if (result.errors.length > 0) {
      new Notice(
        `${summary}（${result.errors.length} 个错误，详见控制台）`,
        8000
      );
      console.error("[rclone-lite-sync] sync errors:", result.errors);
    } else {
      new Notice(summary, 5000);
    }
  }
}
