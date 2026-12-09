# Context & Speed for Antigravity

[English](README.md) | [简体中文](README.zh-CN.md)

A zero-dependency Antigravity auxiliary sidecar plugin & Antigravity IDE / VS Code `.vsix` sidebar extension (`Context & Speed`) that monitors your **live conversation context window usage**, **official quota pools**, **streaming decode speed / TTFT**, **API/agent/MCP error diagnostics**, and **interactive session file explorer** right inside Antigravity Desktop and Antigravity IDE.

## Showcase

| Live Monitor & Turn Timeline | Session File Explorer & Quick Type Filter |
| :---: | :---: |
| ![Live Monitor](docs/images/monitor-overview.png) | ![Session File Explorer](docs/images/files-explorer.png) |

## Key Features

- **Real-Time Context Window & Quota Monitor**:
  - Live SVG donut gauge, cache-hit breakdown bar, `>200k` long-context threshold marker, compaction count, and exact official context category breakdown (`System Prompt`, `Skills & Rules`, `MCP Tools`, `Builtin Tools`, `Chat Messages`).
  - Read-only local RPC integration for official model quota pools (`5h` & weekly reset countdowns) and pure streaming decode `tok/s` + TTFT + public API reference cost.
- **Sticky Frosted Topbar & Live Runtime Strip**:
  - Pinned header, liquid tab switcher, and real-time `MCP / Plugins / Skills` status strip with expandable runtime diagnostics drawer.
- **Color-Coded Session File Explorer**:
  - Automatically collects files read, edited, created, or linked in each turn with color-coded timestamps (`HH:mm`), extension-specific inline SVG icons, inline diff/Markdown preview, fullscreen viewer, and frosted gliding right-click context menu.
  - **Quick Type Multi-Select + Zero-Conflict Multi-File Search**: Embedded `类型 ▾` quick picker lists all file extensions in the active session for instant multi-select/clear, while search supports space/comma/`|` separated keywords and extensions (e.g. `app.js, styles.css` or `.js .png`).
- **Antigravity IDE / VS Code Sidebar Extension (`.vsix`, v0.8.0)**:
  - Packaged via `ide-extension/` using a zero-dependency `sidecar_sdk` loopback shim (`127.0.0.1` only), sharing the exact same `sidecars/telemetry_pane` UI and server logic.
  - Injects a workspace-aware sticky session selector bar (`#ct-ide-session-bar`) that ranks active IDE project conversations first and automatically follows newly started conversations.
- **Built-In Online Updater (v0.7.0)**:
  - Silent 24h update check against GitHub Releases (`abosstt/antigravity-context-telemetry`) with **Skip this version** (`不更新本次`), **Disable auto-checks permanently** (`永久不更新`), automatic 3-backup retention, and one-click rollback.
  - Zero-dependency ZIP extractor with strict HTTPS URL allowlist and Zip-Slip guard.

## Requirements

- **Antigravity** (Desktop, Antigravity IDE / VS Code, and/or `agy` CLI)
- **Node.js >= 22** (uses built-in `node:sqlite`, `node:zlib`, `node:test`, and native `fetch`; zero `npm install` needed)

## Installation

### Option 1: One-Line Remote Installer (Desktop + IDE, Recommended)

- **Windows (PowerShell)**:
  ```powershell
  # Auto-install Desktop plugin + Antigravity IDE extension (when Antigravity IDE is detected)
  irm https://raw.githubusercontent.com/abosstt/antigravity-context-telemetry/main/install.ps1 | iex

  # Install IDE .vsix extension only (Antigravity IDE / VS Code / Cursor)
  $env:AGY_INSTALL_TARGET='ide'; irm https://raw.githubusercontent.com/abosstt/antigravity-context-telemetry/main/install.ps1 | iex
  ```
- **macOS / Linux**:
  ```bash
  # Auto-install Desktop plugin + Antigravity IDE extension (when Antigravity IDE is detected)
  curl -fsSL https://raw.githubusercontent.com/abosstt/antigravity-context-telemetry/main/install.sh | bash

  # Install IDE .vsix extension only
  curl -fsSL https://raw.githubusercontent.com/abosstt/antigravity-context-telemetry/main/install.sh | AGY_INSTALL_TARGET=ide bash
  ```

Both scripts automatically fetch the latest release: Desktop plugin installs into `~/.gemini/config/plugins/context-telemetry` (preserving `sidecar_data`), while IDE mode installs `context-telemetry-ide-*.vsix` (supporting both IDE CLI and direct `~/.antigravity-ide/extensions` registration).

### Option 2: Antigravity IDE Direct `.vsix` Download

Download `context-telemetry-ide-<version>.vsix` directly from [GitHub Releases](https://github.com/abosstt/antigravity-context-telemetry/releases/latest), then in Antigravity IDE / VS Code open **Extensions -> `...` -> Install from VSIX...** and select the downloaded `.vsix` file.

### Option 3: Antigravity CLI (`agy`) & Local Scripts

This repository uses a **root-as-plugin** structure, so Antigravity CLI can install it directly from GitHub:

```bash
agy plugin install https://github.com/abosstt/antigravity-context-telemetry
```

Or run `./install.ps1 -Target auto|app|ide|all` / `./install.sh --target auto|app|ide|all` from a cloned copy.

### Option 4: Manual Desktop Plugin Install

Clone or download this repository into your Antigravity plugins folder named `context-telemetry`:
- Windows: `%USERPROFILE%\.gemini\config\plugins\context-telemetry`
- macOS / Linux: `~/.gemini/config/plugins/context-telemetry`

Then restart Antigravity (or toggle **Context & Speed** off and back on in **Plugins Manager**).

## Security & Privacy

- **100% Local & Read-Only Inspection**: All transcripts, local RPC endpoints (`127.0.0.1` loopback only), and SQLite state queries stay strictly on your machine.
- **No Sensitive Data Transmitted**: Quota summaries intentionally exclude user PII/emails/tokens, and update checks only talk to GitHub Releases / raw / jsDelivr endpoints for `abosstt/antigravity-context-telemetry`.

## License

[MIT](LICENSE)
