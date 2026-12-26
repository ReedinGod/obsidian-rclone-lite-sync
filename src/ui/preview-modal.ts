import { App, Modal } from "obsidian";
import { ConflictResolution, SyncMode, SyncPlan } from "../types";

const SYNC_MODE_LABELS: Record<SyncMode, string> = {
  bidirectional: "双向同步",
  "upload-only": "仅上传（备份）",
  "download-only": "仅下载（覆盖本地）",
};

export class SyncPreviewModal extends Modal {
  private readonly plan: SyncPlan;
  private readonly syncMode: SyncMode;
  private readonly onConfirm: (
    conflictResolutions: Record<string, ConflictResolution>
  ) => Promise<void>;
  private readonly conflictResolutions: Record<string, ConflictResolution> = {};
  private confirmed = false;

  constructor(
    app: App,
    plan: SyncPlan,
    syncMode: SyncMode,
    onConfirm: (
      conflictResolutions: Record<string, ConflictResolution>
    ) => Promise<void>
  ) {
    super(app);
    this.plan = plan;
    this.syncMode = syncMode;
    this.onConfirm = onConfirm;
    for (const conflict of plan.conflicts) {
      this.conflictResolutions[conflict.path] = "keep-local";
    }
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

    if (this.plan.conflicts.length > 0) {
      const groupEl = listEl.createDiv({ cls: "rclone-lite-preview-group" });
      const heading = groupEl.createEl("h4", {
        text: `冲突 - 请逐个选择处理方式（直接覆盖，不留备份）(${this.plan.conflicts.length})`,
      });
      heading.addClass("rclone-lite-badge-conflict");

      for (const conflict of this.plan.conflicts) {
        const row = groupEl.createDiv({ cls: "rclone-lite-conflict-row" });
        row.createSpan({ text: conflict.path, cls: "rclone-lite-conflict-path" });

        const select = row.createEl("select", {
          cls: "dropdown rclone-lite-conflict-select",
        });
        select.createEl("option", { value: "keep-local", text: "保留本地" });
        select.createEl("option", { value: "use-remote", text: "使用远端" });
        select.value = this.conflictResolutions[conflict.path];
        select.addEventListener("change", () => {
          this.conflictResolutions[conflict.path] =
            select.value as ConflictResolution;
        });
      }
    }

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
      void this.onConfirm(this.conflictResolutions);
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
