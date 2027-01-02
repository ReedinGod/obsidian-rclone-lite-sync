import { App, PluginSettingTab, Setting } from "obsidian";
import type RCloneLiteSyncPlugin from "./main";
import {
  AutoSyncIntervalMinutes,
  FilenameEncryptionMode,
  SyncBackendType,
  SyncMode,
} from "./types";

export class RCloneLiteSettingTab extends PluginSettingTab {
  private readonly plugin: RCloneLiteSyncPlugin;

  constructor(app: App, plugin: RCloneLiteSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  public display(): void {
    const { containerEl } = this;
    containerEl.empty();

    // --- 同步后端 ---
    new Setting(containerEl).setName("同步后端").setHeading();

    new Setting(containerEl)
      .setName("后端类型")
      .setDesc("选择使用 WebDAV（支持群晖 NAS、坚果云、Nextcloud 等）或 Google Drive。")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("webdav", "WebDAV")
          .addOption("gdrive", "Google Drive (API v3)")
          .setValue(this.plugin.settings.backendType)
          .onChange(async (value) => {
            this.plugin.settings.backendType = value as SyncBackendType;
            await this.plugin.savePluginData();
            this.display();
          })
      );

    new Setting(containerEl)
      .setName("同步模式")
      .setDesc(
        "双向同步：智能比对并保留冲突副本；仅上传（备份）：只把本地新增/修改上传到远端，绝不下载或删除；仅下载（覆盖本地）：只用远端文件覆盖本地，绝不上传或删除远端。"
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption("bidirectional", "双向同步（默认）")
          .addOption("upload-only", "仅上传（备份）")
          .addOption("download-only", "仅下载（覆盖本地）")
          .setValue(this.plugin.settings.syncMode ?? "bidirectional")
          .onChange(async (value) => {
            this.plugin.settings.syncMode = value as SyncMode;
            await this.plugin.savePluginData();
          })
      );

    if (this.plugin.settings.backendType === "webdav") {
      this.renderWebDAVSettings(containerEl);
    } else {
      this.renderGoogleDriveSettings(containerEl);
    }

    // --- 过滤规则 ---
    new Setting(containerEl).setName("文件过滤规则").setHeading();

    const whitelistSetting = new Setting(containerEl)
      .setName("允许同步列表（白名单）")
      .setDesc(
        "每行一条相对路径、通配符（含 * 可匹配任意层级子目录，如 *01_青少年备课讲义）或正则（/pattern/flags）。若非空，则仅同步命中的路径。"
      )
      .addTextArea((text) =>
        text
          .setPlaceholder("【工作】计划和会议\nTemp")
          .setValue(this.plugin.settings.filter.whitelist)
          .onChange(async (value) => {
            this.plugin.settings.filter.whitelist = value;
            await this.plugin.savePluginData();
          })
      );
    whitelistSetting.settingEl.addClass("rclone-lite-setting-textarea");

    const blacklistSetting = new Setting(containerEl)
      .setName("忽略列表（黑名单）")
      .setDesc(
        "每行一条相对路径、通配符（*.tmp）或正则（/pattern/flags）。在白名单筛选后再排除命中的路径。"
      )
      .addTextArea((text) =>
        text
          .setPlaceholder("_audio\n.DS_Store\n*.tmp")
          .setValue(this.plugin.settings.filter.blacklist)
          .onChange(async (value) => {
            this.plugin.settings.filter.blacklist = value;
            await this.plugin.savePluginData();
          })
      );
    blacklistSetting.settingEl.addClass("rclone-lite-setting-textarea");

    const configDir = this.app.vault.configDir;
    new Setting(containerEl)
      .setName(`同步 ${configDir} 配置目录`)
      .setDesc(
        `独立开关。开启后将同步 ${configDir} 目录（但自动跳过本插件自身的 data.json 以免覆盖凭据与快照）。`
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.filter.syncObsidianConfig)
          .onChange(async (value) => {
            this.plugin.settings.filter.syncObsidianConfig = value;
            await this.plugin.savePluginData();
          })
      );

    new Setting(containerEl)
      .setName("同步库根目录 .md 文件")
      .setDesc(
        "独立开关。启用白名单时，也同步库根目录下的 .md 文件（如 首页看板.md），仍受黑名单和大小限制过滤。远端仅额外执行 1 次非递归扫描。"
      )
      .addToggle((toggle) =>
        toggle
          .setValue(Boolean(this.plugin.settings.filter.syncRootMarkdown))
          .onChange(async (value) => {
            this.plugin.settings.filter.syncRootMarkdown = value;
            await this.plugin.savePluginData();
          })
      );

    new Setting(containerEl)
      .setName("最大文件大小限制 (MB)")
      .setDesc("跳过超过此大小的单个文件。填写 0 表示不限制。")
      .addText((text) =>
        text
          .setPlaceholder("20")
          .setValue(String(this.plugin.settings.filter.maxFileSizeMB))
          .onChange(async (value) => {
            const parsed = parseFloat(value.trim());
            this.plugin.settings.filter.maxFileSizeMB =
              Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
            await this.plugin.savePluginData();
          })
      );

    // --- RClone Crypt 加密 ---
    new Setting(containerEl).setName("RClone Crypt 端到端加密").setHeading();

    new Setting(containerEl)
      .setName("启用 RClone Crypt 加密")
      .setDesc(
        "使用 scrypt + XSalsa20-Poly1305 分块加密文件内容，与桌面端 rclone crypt 兼容。"
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.crypt.enabled)
          .onChange(async (value) => {
            this.plugin.settings.crypt.enabled = value;
            await this.plugin.savePluginData();
            this.display();
          })
      );

    if (this.plugin.settings.crypt.enabled) {
      new Setting(containerEl)
        .setName("主密码 (password)")
        .setDesc("对应 rclone 配置中的明文主密码。")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("输入主密码")
            .setValue(this.plugin.settings.crypt.password)
            .onChange(async (value) => {
              this.plugin.settings.crypt.password = value;
              await this.plugin.savePluginData();
            });
        });

      new Setting(containerEl)
        .setName("盐值密码 (password2，可选)")
        .setDesc("对应 rclone 配置中的明文盐值密码；留空则使用官方默认盐值。")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("留空使用默认盐值")
            .setValue(this.plugin.settings.crypt.password2)
            .onChange(async (value) => {
              this.plugin.settings.crypt.password2 = value;
              await this.plugin.savePluginData();
            });
        });

      new Setting(containerEl)
        .setName("文件名加密模式")
        .setDesc("standard 使用 AES-256-EME + base32hex，完全兼容官方 rclone。")
        .addDropdown((dropdown) =>
          dropdown
            .addOption("standard", "standard（标准加密）")
            .addOption("obfuscate", "obfuscate（混淆）")
            .addOption("off", "off（不加密文件名）")
            .setValue(this.plugin.settings.crypt.filenameEncryption)
            .onChange(async (value) => {
              this.plugin.settings.crypt.filenameEncryption =
                value as FilenameEncryptionMode;
              await this.plugin.savePluginData();
            })
        );
    }

    // --- 触发时机与预览 ---
    new Setting(containerEl).setName("同步时机与预览").setHeading();

    new Setting(containerEl)
      .setName("手动同步时先预览 (Dry-run)")
      .setDesc("点击左侧栏图标或执行命令时，先列出上传/下载/删除/冲突清单，确认后再执行。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.dryRunOnManualSync)
          .onChange(async (value) => {
            this.plugin.settings.dryRunOnManualSync = value;
            await this.plugin.savePluginData();
          })
      );

    new Setting(containerEl)
      .setName("启动后自动同步")
      .setDesc("Obsidian 启动完成后延迟 3~5 秒自动运行 1 次同步。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoSyncOnStartup)
          .onChange(async (value) => {
            this.plugin.settings.autoSyncOnStartup = value;
            await this.plugin.savePluginData();
          })
      );

    new Setting(containerEl)
      .setName("启动延迟秒数")
      .setDesc("建议 3~5 秒，等待插件与索引初始化完成。")
      .addSlider((slider) =>
        slider
          .setLimits(3, 5, 1)
          .setValue(this.plugin.settings.startupDelaySeconds)
          .onChange(async (value) => {
            this.plugin.settings.startupDelaySeconds = value;
            await this.plugin.savePluginData();
          })
      );

    new Setting(containerEl)
      .setName("定时自动同步间隔")
      .setDesc("若当前正在同步中，将自动忽略本次定时触发以防并发冲突。")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("0", "关闭")
          .addOption("15", "每 15 分钟")
          .addOption("30", "每 30 分钟")
          .addOption("60", "每 1 小时")
          .setValue(String(this.plugin.settings.autoSyncIntervalMinutes))
          .onChange(async (value) => {
            this.plugin.settings.autoSyncIntervalMinutes = parseInt(
              value,
              10
            ) as AutoSyncIntervalMinutes;
            await this.plugin.savePluginData();
            this.plugin.restartAutoSyncTimer();
          })
      );

    new Setting(containerEl)
      .setName("并发请求数")
      .setDesc("扫描远端目录时的最大并发数（默认 5）。若遇服务器限流或超时报错，可适当调低至 1 或 3。")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("1", "1（最稳妥）")
          .addOption("3", "3")
          .addOption("5", "5（默认）")
          .addOption("8", "8")
          .addOption("10", "10")
          .setValue(String(this.plugin.settings.maxConcurrency ?? 5))
          .onChange(async (value) => {
            this.plugin.settings.maxConcurrency = parseInt(value, 10) || 5;
            await this.plugin.savePluginData();
          })
      );

    // --- 状态与快照 ---
    new Setting(containerEl).setName("同步状态").setHeading();

    const lastSyncText = this.plugin.lastSyncAt
      ? new Date(this.plugin.lastSyncAt).toLocaleString()
      : "尚未同步";
    const snapshotCount = Object.keys(this.plugin.snapshot).length;
    const diagLine = this.plugin.lastSyncDiagText
      ? ` · 诊断：${this.plugin.lastSyncDiagText}`
      : "";

    new Setting(containerEl)
      .setName("同步快照信息")
      .setDesc(`上次同步：${lastSyncText} · 已记录文件快照数：${snapshotCount}${diagLine}`)
      .addButton((btn) =>
        btn
          .setButtonText("清空本地快照")
          .onClick(async () => {
            await this.plugin.clearSnapshot();
            this.display();
          })
      );
  }

  private renderWebDAVSettings(containerEl: HTMLElement): void {
    new Setting(containerEl)
      .setName("WebDAV 服务器地址")
      .setDesc("例如：https://nas.example.com:5006")
      .addText((text) =>
        text
          .setPlaceholder("https://nas.example.com:5006")
          .setValue(this.plugin.settings.webdav.url)
          .onChange(async (value) => {
            this.plugin.settings.webdav.url = value.trim();
            await this.plugin.savePluginData();
          })
      );

    new Setting(containerEl)
      .setName("用户名")
      .addText((text) =>
        text
          .setPlaceholder("username")
          .setValue(this.plugin.settings.webdav.username)
          .onChange(async (value) => {
            this.plugin.settings.webdav.username = value;
            await this.plugin.savePluginData();
          })
      );

    new Setting(containerEl)
      .setName("密码")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("password")
          .setValue(this.plugin.settings.webdav.password)
          .onChange(async (value) => {
            this.plugin.settings.webdav.password = value;
            await this.plugin.savePluginData();
          });
      });

    new Setting(containerEl)
      .setName("远程基础路径")
      .setDesc("相对于 WebDAV 根目录的子目录，例如：/obsidian-sync")
      .addText((text) =>
        text
          .setPlaceholder("/obsidian-sync")
          .setValue(this.plugin.settings.webdav.basePath)
          .onChange(async (value) => {
            this.plugin.settings.webdav.basePath = value.trim();
            await this.plugin.savePluginData();
          })
      );
  }

  private renderGoogleDriveSettings(containerEl: HTMLElement): void {
    new Setting(containerEl)
      .setName("Client ID")
      .setDesc("Google Cloud OAuth 2.0 客户端 ID。")
      .addText((text) =>
        text
          .setPlaceholder("xxxx.apps.googleusercontent.com")
          .setValue(this.plugin.settings.gdrive.clientId)
          .onChange(async (value) => {
            this.plugin.settings.gdrive.clientId = value.trim();
            await this.plugin.savePluginData();
          })
      );

    new Setting(containerEl)
      .setName("Client Secret")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("GOCSPX-...")
          .setValue(this.plugin.settings.gdrive.clientSecret)
          .onChange(async (value) => {
            this.plugin.settings.gdrive.clientSecret = value.trim();
            await this.plugin.savePluginData();
          });
      });

    new Setting(containerEl)
      .setName("Refresh Token")
      .setDesc("用于自动刷新 Access Token 的 OAuth Refresh Token。")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("1//0g...")
          .setValue(this.plugin.settings.gdrive.refreshToken)
          .onChange(async (value) => {
            this.plugin.settings.gdrive.refreshToken = value.trim();
            await this.plugin.savePluginData();
          });
      });

    new Setting(containerEl)
      .setName("目标 Folder ID")
      .setDesc("Google Drive 目标文件夹 URL 末尾的文件夹 ID。")
      .addText((text) =>
        text
          .setPlaceholder("1AbCdEfGhIjKlMnOpQrStUvWxYz")
          .setValue(this.plugin.settings.gdrive.folderId)
          .onChange(async (value) => {
            this.plugin.settings.gdrive.folderId = value.trim();
            await this.plugin.savePluginData();
          })
      );
  }
}
