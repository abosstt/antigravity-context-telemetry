# Changelog

All notable changes to **Context & Speed** (`context-telemetry`) are documented in this file.

## v0.8.0 (2026-12-09)

- **Antigravity IDE / VS Code Sidebar Extension (`.vsix`)**:
  - Added `ide-extension/` (`antigravity-context-telemetry-ide`) with a zero-dependency `sidecar_sdk` loopback HTTP shim (`sidecar-sdk-shim.mjs`) sharing `sidecars/telemetry_pane` directly.
  - Added workspace-aware sticky conversation switcher (`#ct-ide-session-bar`) with auto-follow for newly started conversations, live IDE theme sync, persistent UI preferences (`ide-ui-prefs.json`), and pure-Node `.vsix` packaging (`ide-extension/build-vsix.mjs`).
- **One-Click IDE Installation & CI Release Pipeline**:
  - Upgraded `install.ps1` (`-Target auto|app|ide|all`, `AGY_INSTALL_TARGET`) and `install.sh` (`--target`) to auto-discover Antigravity IDE from User/Machine `PATH` and Windows uninstall registry entries, deduplicate `.cmd` wrappers, and fall back cleanly to direct `~/.antigravity-ide/extensions` registration.
  - Added `.github/workflows/release.yml` to run syntax checks, `ls-rpc.test.mjs`, build `.vsix`, and publish GitHub Releases with both Desktop `.zip` and IDE `.vsix` assets.

## v0.7.0 (2026-12-08)

- **Built-in Online Auto/Manual Updater (`updater.mjs`)**:
  - Added 24h silent GitHub Releases update check (`abosstt/antigravity-context-telemetry`) with `raw.githubusercontent.com` / `jsDelivr` fallback and subtle topbar notification dot.
  - Added update preferences: **Skip this version** (`不更新本次`) and **Disable auto-check permanently** (`永久不更新（不再提示）`), while keeping manual check/update and auto-backup rollback (`POST /api/update/rollback`).
  - Added pure Node zero-dependency ZIP extractor with strict HTTPS URL allowlist, Zip-Slip guard, and size/entry caps.
- **Open-Source Release Preparation**:
  - Adopted root-as-plugin repository layout so `agy plugin install https://github.com/abosstt/antigravity-context-telemetry` works out of the box.
  - Added 1-line remote installers (`install.ps1` / `install.sh`), MIT `LICENSE`, and bilingual documentation (`README.md` / `README.zh-CN.md`).

## v0.6.10 – v0.6.12 (2026-12-08)

- **Sticky Frosted Topbar & Timeline Timestamps**: Pinned the header, tab switcher, and live runtime strip on scroll; replaced relative turn badges (`上3轮`) with color-tiered timestamps (`HH:mm` / `MM-DD HH:mm`).
- **Color-Coded SVG File Type Icons**: Replaced generic file icons with extension-aware inline SVGs (`JS`, `TS`, `CSS`, `HTML`, `JSON`, `MD`, `PY`, `SQL`, logs, images, configs, Obsidian notes, folders).
- **Dropdown Style 3 + Filter Animation A**: Upgraded file & context-limit selects to neon-gradient frosted popovers with sliding highlight tracks, and upgraded category filter pills with a color-adaptive liquid slider.
- **Embedded Session File-Type Multi-Select & Multi-File Search**: Added a glowing `类型 ▾` quick picker inside the file search bar with multi-select/clear and non-conflicting multi-token search (`.js .png`, `app.js, styles.css`).
