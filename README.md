# RClone Lite Sync

A lightweight Obsidian community plugin for syncing selected folders to **WebDAV** (Synology NAS, Nutstore, Nextcloud, AList, etc.) or **Google Drive (API v3)**, with optional end-to-end encryption compatible with desktop `rclone crypt`.

Built purely with browser APIs and pure JS/TS crypto libraries (`scrypt-js`, `tweetnacl`, `@noble/ciphers`) — zero Node.js built-in modules, compatible with both desktop and **iOS / iPadOS**.

## Features (English Overview)

- **Dual sync backends**: WebDAV (via Obsidian's `requestUrl`, Basic Auth, Unicode/CJK URL encoding) and Google Drive API v3 (OAuth 2.0 `Client ID`, `Client Secret`, `Refresh Token`, and target `Folder ID` with automatic Access Token refresh).
- **Whitelist + blacklist filtering**: Relative paths, wildcards (`*.tmp`), and regex (`/pattern/flags`), plus an independent toggle for your vault config directory (uses `Vault#configDir`, automatically skipping this plugin's own `data.json`) and an optional max file size limit (MB).
- **Optional RClone Crypt E2EE**: `scrypt` key derivation (`password` + optional `password2`), `RCLONE\x00\x00` header + 64KB chunked `XSalsa20-Poly1305` content encryption, and filename encryption modes (`standard` / `obfuscate` / `off`).
- **Data-loss prevention & Dry-run preview**: Persists the last synced snapshot (`path`, `mtime`, `size`) in `data.json`, shows a Dry-run preview modal on manual sync, and saves conflicting remote files as `<name> (conflict-YYYYMMDD-HHmmss).<ext>` instead of silently overwriting.
- **Triggers & concurrency lock**: Ribbon icon and command palette triggers, optional delayed startup sync (3–5s), periodic interval sync (off / 15m / 30m / 1h), and an `isSyncing` reentrancy lock.

## Installation

1. Run `npm install && npm run build`.
2. Copy `manifest.json`, `main.js`, and `styles.css` to `<vault>/<configDir>/plugins/rclone-lite-sync/`.
3. Enable **RClone Lite Sync** in Obsidian **Settings → Community plugins**.

For full privacy details, see [PRIVACY.md](./PRIVACY.md).

---

## 中文说明

轻量级 Obsidian 社区同步插件，支持将指定文件夹同步到 **WebDAV**（群晖 NAS、坚果云、Nextcloud、AList 等）或 **Google Drive**，并可选开启与桌面端 `rclone crypt` 互通的端到端加密。

> 全程使用纯浏览器端 API 与纯 JS/TS 加密库（无 Node.js 专属模块），兼容桌面端与 **iOS / iPadOS**。

## 核心特性

- **双同步后端**：
  - **WebDAV**：基于 Obsidian 内置 `requestUrl` 发起请求，支持 Basic Auth、自定义远程基础路径、中文路径 URL 编解码，适用于群晖 NAS、坚果云、Nextcloud 等支持标准 WebDAV 的服务。
  - **Google Drive (API v3)**：填入 `Client ID`、`Client Secret`、`Refresh Token` 与目标 `Folder ID`，自动静默刷新 Access Token。
- **白名单 + 黑名单组合过滤**：
  - 支持相对路径、通配符（如 `*.tmp`）和正则表达式（`/pattern/flags`）。
  - 独立开关控制是否同步 `.obsidian` 配置目录（自动跳过本插件自身的 `data.json`）。
  - 支持设置单文件最大体积限制（MB，填 `0` 不限制）。
  - 执行顺序：`.obsidian` 开关 → 白名单（非空时）→ 黑名单 → 最大文件大小。未通过筛选的文件不读取、不上传、不下载。
- **可选 RClone Crypt 端到端加密**：
  - 纯 JS/TS 实现（`scrypt-js` + `tweetnacl` + `@noble/ciphers`）：`scrypt` 派生密钥 + `RCLONE\x00\x00` 文件头 + 64KB 分块 `XSalsa20-Poly1305` 内容加密。
  - 支持三种文件名加密模式：`standard`（AES-256-EME + base32hex）、`obfuscate`（字符混淆）、`off`（不加密文件名）。
- **防丢机制与预览模式**：
  - 在 `data.json` 中持久化上次同步成功的文件快照（`path`、`mtime`、`size`）。
  - 支持手动同步 **Dry-run 预览**：先分类列出「上传 / 下载 / 删除 / 冲突」清单，确认后再执行。
  - 冲突保护：两端同时修改同一文件时绝不静默覆盖，会将远端版本下载并另存为 `原名 (conflict-YYYYMMDD-HHmmss).扩展名`。
- **同步触发与防并发**：
  - 左侧 Ribbon 图标手动触发 + 命令面板命令（立即同步 / 预览同步差异）。
  - 可选启动后延迟 3~5 秒自动同步 1 次。
  - 支持定时自动同步（关闭 / 每 15 分钟 / 每 30 分钟 / 每 1 小时）。
  - 内建 `isSyncing` 防重入锁，避免并发写入冲突。

## 安装方式

### 从源码构建

```bash
npm install
npm run build
```

构建完成后，将以下文件复制到你的 Obsidian 库目录 `.obsidian/plugins/rclone-lite-sync/`：

- `manifest.json`
- `main.js`
- `styles.css`

然后在 **设置 → 第三方插件** 中启用 **RClone Lite Sync**。

### 开发监听

```bash
npm run dev
```

## 后端配置指南

### 1. WebDAV

在插件设置中选择 **后端类型 → WebDAV**，填写：

- **WebDAV 服务器地址**：例如群晖 `https://nas.example.com:5006`，或坚果云 `https://dav.jianguoyun.com/dav/`。
- **用户名 / 密码**：WebDAV 账号与密码（坚果云需使用「应用密码」）。
- **远程基础路径**：相对于 WebDAV 根目录的子目录，例如 `/obsidian-sync`。

### 2. Google Drive

在插件设置中选择 **后端类型 → Google Drive (API v3)**，填写：

- **Client ID** 与 **Client Secret**：在 [Google Cloud Console](https://console.cloud.google.com/) 启用 **Google Drive API**，创建 Web 应用类型的 OAuth 凭据，并在重定向 URI 中添加 `https://developers.google.com/oauthplayground`。
- **Refresh Token**：在 [Google OAuth 2.0 Playground](https://developers.google.com/oauthplayground/) 右上角填入自己的 Client ID / Secret，授权 `https://www.googleapis.com/auth/drive`（或 `drive.file`）后交换获取。
- **目标 Folder ID**：打开 Google Drive 目标文件夹后，浏览器地址栏 `/folders/` 后面的 ID 字符串。

#### 如何解除 Google Drive 的「7 天失效」限制

Google OAuth 应用在 **Testing（测试）** 状态下签发的 Refresh Token 会在 **7 天后过期**。个人自用可按以下步骤解除：

1. 打开 [Google Cloud Console](https://console.cloud.google.com/)，进入你的项目。
2. 左侧菜单进入 **API 和服务（APIs & Services） → OAuth 同意屏幕（OAuth consent screen）**（新版界面叫 **Google Auth Platform → 目标群体 / Audience**）。
3. 找到 **发布状态（Publishing status）**，点击 **发布应用（Publish App）**，将其从 **Testing（测试）** 切换为 **In production（正式版）**。
   - 仅自己使用时，**不需要**点击 **提交验证（Submit for verification）**。
4. **重新获取一次 Refresh Token** 并填入插件设置（切换前签发的旧 Token 仍受 7 天限制）。
5. 授权时页面会弹出警告「此应用未经 Google 验证」，点击左下角 **高级（Advanced） → 转至 [你的应用名]（不安全）**，勾选权限并继续。

完成后，Refresh Token 不会再每 7 天过期（仅在连续 6 个月未使用、修改 Google 账号密码或手动撤销授权时才会失效）。

## RClone Crypt 配置说明

开启 **启用 RClone Crypt 加密** 后：

- **主密码 (`password`)**：对应 rclone 配置中的明文主密码。
- **盐值密码 (`password2`，可选)**：对应 rclone 配置中的明文盐值密码；留空则使用官方默认盐值。
- **文件名加密模式**：推荐 `standard`，与桌面端 `rclone crypt` 兼容。

## 同步与冲突规则

- **上传 / 下载 / 删除**：基于本地文件、远端文件与本地快照三方比对。
- **安全保护**：若一端删除了文件但另一端有新修改，优先保留被修改的一端，不执行删除。
- **冲突处理**：若两端均相对快照发生变化（或首次同步两端均存在且内容不一致），保留本地文件，并将远端副本下载为 `原名 (conflict-YYYYMMDD-HHmmss).扩展名`。

## 项目结构

```text
.
├── esbuild.config.mjs      # esbuild 打包配置
├── package.json            # 依赖与脚本
├── tsconfig.json           # TypeScript 配置
└── src/
    ├── main.ts             # 插件入口、触发时机与防重入锁
    ├── settings.ts         # 设置面板 UI
    ├── filter.ts           # 白名单/黑名单/大小/.obsidian 过滤
    ├── sync-engine.ts      # 三方比对、快照与冲突处理引擎
    ├── types.ts            # 类型定义与 SyncBackend 接口
    ├── crypto/
    │   └── rclone-crypt.ts # RClone Crypt 纯 JS/TS 加解密实现
    ├── backends/
    │   ├── webdav.ts       # WebDAV 后端（基于 requestUrl）
    │   └── gdrive.ts       # Google Drive API v3 后端
    └── ui/
        └── preview-modal.ts # Dry-run 同步预览弹窗
```

## 隐私政策

参见 [PRIVACY.md](./PRIVACY.md)。本插件完全在本地运行，不收集或上传任何数据至开发者或第三方服务器。

## License

MIT © [ReedinGod](https://github.com/ReedinGod)
