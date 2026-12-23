import { App, Modal } from "obsidian";
import { SyncMode, SyncPlan } from "../types";

const SYNC_MODE_LABELS: Record<SyncMode, string> = {
  bidirectional: "双向同步",
  "upload-only": "仅上传（备份）",
  "download-only": "仅下载（覆盖本地）",
};

export class SyncPreviewModal extends Modal {
  private readonly plan: SyncPlan;
  private readonly syncMode: SyncMode;
  private readonly onConfirm: () => Promise<void>;
  private confirmed = false;

  constructor(
    app: App,
    plan: SyncPlan,
    syncMode: SyncMode,
    onConfirm: () => Promise<void>
  ) {
    super(app);
    this.plan = plan;
    this.syncMode = syncMode;
    this.onConfirm = onConfirm;
  }

  public onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("rclone-lite-preview-modal");

    contentEl.createEl("h3", { text: "同步预览 (Dry-run)" });

    const totalDeletes =
      this.plan.deletesLocal.length + this.plan.deletesRemote.length;
    const summaryEl = contentEl.createDiv({ cls: "rclone-lite-preview-summary" });
    summaryEl.setText(
      `模式：${SYNC_MODE_LABELS[this.syncMode]} · 上传 ${this.plan.uploads.length} · 下载 ${this.plan.downloads.length} · 删除 ${totalDeletes} · 冲突 ${this.plan.conflicts.length}`
    );

    const listEl = contentEl.createDiv({ cls: "rclone-lite-preview-list" });

    this.renderGroup(
      listEl,
      `上传到远端 (${this.plan.uploads.length})`,
      "rclone-lite-badge-upload",
      this.plan.uploads.map((u) =>
        `${u.path} (${u.reason === "new-local" ? "新增" : "本地更新"})`
      )
    );

    this.renderGroup(
      listEl,
      `下载到本地 (${this.plan.downloads.length})`,
      "rclone-lite-badge-download",
      this.plan.downloads.map((d) =>
        `${d.path} (${d.reason === "new-remote" ? "新增" : "远端更新"})`
      )
    );

    this.renderGroup(
      listEl,
      `删除 (${totalDeletes})`,
      "rclone-lite-badge-delete",
      [
        ...this.plan.deletesLocal.map((d) => `[本地] ${d.path}`),
        ...this.plan.deletesRemote.map((d) => `[远端] ${d.path}`),
      ]
    );

    this.renderGroup(
      listEl,
      `冲突 - 将保留本地并另存远端副本 (${this.plan.conflicts.length})`,
      "rclone-lite-badge-conflict",
      this.plan.conflicts.map((c) => `${c.path} → ${c.conflictPath}`)
    );

    const actionsEl = contentEl.createDiv({ cls: "rclone-lite-preview-actions" });

    const cancelBtn = actionsEl.createEl("button", { text: "取消" });
    cancelBtn.addEventListener("click", () => {
      this.close();
    });

    const confirmBtn = actionsEl.createEl("button", {
      text: "确认执行同步",
      cls: "mod-cta",
    });
    confirmBtn.addEventListener("click", () => {
      if (this.confirmed) return;
      this.confirmed = true;
      this.close();
      void this.onConfirm();
    });
  }

  private renderGroup(
    container: HTMLElement,
    title: string,
    badgeClass: string,
    items: string[]
  ): void {
    if (items.length === 0) return;

    const groupEl = container.createDiv({ cls: "rclone-lite-preview-group" });
    const heading = groupEl.createEl("h4", { text: title });
    heading.addClass(badgeClass);

    const ul = groupEl.createEl("ul");
    for (const item of items) {
      ul.createEl("li", { text: item });
    }
  }

  public onClose(): void {
    this.contentEl.empty();
  }
}
