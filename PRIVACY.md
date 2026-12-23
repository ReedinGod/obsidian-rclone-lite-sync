# Privacy Policy — RClone Lite Sync

Last updated: 2026-12-23

**RClone Lite Sync** is a local-first Obsidian community plugin designed for personal file synchronization between an Obsidian vault and a user-configured **WebDAV** server or **Google Drive** account.

## Data Collection & Usage

- **No developer-operated servers**: This plugin does **not** collect, transmit, store, or share any user data, notes, credentials, or analytics with the developer or any third party.
- **Direct communication only**: All network requests go directly from your Obsidian client to the endpoint you configure (your WebDAV server, or Google OAuth / Google Drive API v3 endpoints).
- **Local credential storage**: Configuration values (including WebDAV credentials, Google OAuth Client ID, Client Secret, Refresh Token, optional RClone Crypt passwords, and file sync snapshots) are stored locally inside your Obsidian vault at `.obsidian/plugins/rclone-lite-sync/data.json`.
- **Google Drive API usage**: When Google Drive sync is enabled, the plugin only reads, lists, uploads, updates, and deletes files inside the target Google Drive folder specified by your configured `Folder ID`, in order to synchronize your selected vault files.
- **Encryption**: When optional RClone Crypt encryption is enabled, file contents (and optionally filenames) are encrypted locally before upload and decrypted locally after download.

## Revoking Access

You can revoke the plugin's access to your Google Drive at any time from your Google Account security settings:
https://myaccount.google.com/permissions

## Contact

For questions or issues, please open an issue in this repository:
https://github.com/ReedinGod/obsidian-rclone-lite-sync/issues
