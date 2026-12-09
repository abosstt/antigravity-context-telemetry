# Context & Speed for Antigravity（中文说明）

[English](README.md) | [简体中文](README.zh-CN.md)

零外部依赖的 Antigravity 侧边栏插件与 Antigravity IDE / VS Code `.vsix` 扩展（`Context & Speed`），用于实时监控当前对话的**上下文窗口占比与构成**、**官方模型 5h/周额度池**、**流式解码速率（tok/s）与 TTFT**、**报错/卡顿根因诊断**以及**按轮归档的交互式文件快捷箱**。

## 界面预览

| 实时监控与轮次时间轴 | 会话文件快捷箱与类型多选 |
| :---: | :---: |
| ![实时监控](docs/images/monitor-overview.png) | ![文件快捷箱](docs/images/files-explorer.png) |

## 核心特性

- **实时上下文窗口、官方配额与速率监控**：
  - 渐进环形指示器、缓存命中拆解条、`>200k` 长上下文警戒线、压缩次数以及官方精细上下文构成（系统提示词 / Skills & Rules / MCP / 内置工具 / 对话消息）。
  - 通过本机回环只读接口读取官方模型额度（5h 与周池重置倒计时）、纯流式解码速率（过滤短样本抖动）、TTFT 及按公开 API 费率估算的参考费用。
- **固定磨砂顶栏与实时工具运行态**：
  - 顶部标题栏、Tab 2 切换与 `MCP / 插件 / Skills` 存活状态条在滚动时始终吸顶固定，展开详情即可查看各工具调用次数与耗时。
- **按类型着色的会话文件快捷箱**：
  - 按轮次时间戳（`HH:mm` / 跨天 `MM-DD HH:mm`）自动归档本会话读写、修改与引用过的所有文件，配备按扩展名区分的彩色矢量 SVG 图标、左键内联预览、全屏代码/Markdown 查看与磨砂悬浮右键菜单（定位 / Obsidian / 默认程序 / 复制）。
  - **本会话类型快捷多选 + 多文件组合检索**：搜索框内嵌带柔和流光提示的 `类型 ▾` 多选器，动态列出本会话出现过的所有后缀与目录；搜索框支持空格、逗号、分号或 `|` 分隔多个关键词/后缀（如 `app.js, styles.css` 或 `.js .png`），与快捷多选互补且不冲突。
- **Antigravity IDE / VS Code 原生侧边栏扩展（`.vsix`，v0.8.0）**：
  - 基于 `ide-extension/` 纯 Node 回环垫片构建，直接复用同一套 `sidecars/telemetry_pane` 界面与底层逻辑，零代码分叉。
  - 在 IDE 内自动注入工作区优先的粘性会话切换栏（`#ct-ide-session-bar`），支持优先排序当前打开项目的对话并在新开会话时自动跟随刷新。
- **内置在线检查更新、跳过与回滚（v0.7.0）**：
  - 每 24 小时静默检查 `abosstt/antigravity-context-telemetry` GitHub Releases 并在顶栏显示轻提示红点；支持**「不更新本次」**、**「永久不更新（不再提示）」**、更新前自动备份（保留最近 3 份）与一键回滚。

## 环境要求

- **Antigravity**（Desktop、Antigravity IDE / VS Code 与/或 `agy` CLI）
- **Node.js >= 22**（仅使用 Node 内置模块，无需 `npm install`）

## 安装方法

### 方式一：终端单行命令一键安装（支持桌面端 + IDE，推荐）

不用手动克隆仓库或解压，复制一行命令在终端执行即可自动安装或更新到最新 Release，并保留已有偏好与备份：

- **Windows（PowerShell）**：
  ```powershell
  # 自动安装桌面端插件，并在检测到 Antigravity IDE 时自动装入 IDE 扩展
  irm https://raw.githubusercontent.com/abosstt/antigravity-context-telemetry/main/install.ps1 | iex

  # 仅安装或更新 Antigravity IDE（或 VS Code / Cursor）侧边栏扩展
  $env:AGY_INSTALL_TARGET='ide'; irm https://raw.githubusercontent.com/abosstt/antigravity-context-telemetry/main/install.ps1 | iex
  ```
- **macOS / Linux**：
  ```bash
  # 自动安装桌面端插件，并在检测到 Antigravity IDE 时自动装入 IDE 扩展
  curl -fsSL https://raw.githubusercontent.com/abosstt/antigravity-context-telemetry/main/install.sh | bash

  # 仅安装或更新 Antigravity IDE 扩展
  curl -fsSL https://raw.githubusercontent.com/abosstt/antigravity-context-telemetry/main/install.sh | AGY_INSTALL_TARGET=ide bash
  ```

> **Windows 特别说明**：安装脚本会自动读取 User/Machine `PATH` 与注册表里的 `Antigravity IDE` 安装路径；若当前 IDE CLI 异常，会自动将 `.vsix` 解压并注册到 `~/.antigravity-ide/extensions/`，之后在 IDE 内执行 `Ctrl+Shift+P` -> `Developer: Reload Window` 即可激活。

### 方式二：直接下载 `.vsix` 手动导入 Antigravity IDE

前往 [GitHub Releases 最新版本](https://github.com/abosstt/antigravity-context-telemetry/releases/latest) 下载 `context-telemetry-ide-<version>.vsix`，在 Antigravity IDE 左侧扩展栏右上角点击 `...` -> **Install from VSIX...** 选中安装即可。

### 方式三：使用 Antigravity CLI（`agy`）或本地脚本安装

本仓库采用**根目录即插件**结构，装有 `agy` CLI 时可直接一条命令从 GitHub 安装：

```bash
agy plugin install https://github.com/abosstt/antigravity-context-telemetry
```

或在克隆本地后运行 `./install.ps1 -Target auto|app|ide|all` / `./install.sh --target auto|app|ide|all`。

### 方式四：手动安装桌面端插件

将本仓库克隆或解压放到 Antigravity 插件目录，并保持目录名为 `context-telemetry`：
- Windows：`%USERPROFILE%\.gemini\config\plugins\context-telemetry`
- macOS / Linux：`~/.gemini/config/plugins/context-telemetry`

安装完成后，重启 Antigravity 或在 **Plugins Manager** 中开关一次 **Context & Speed** 即可使用。

## 安全与隐私说明

- **全部分析仅在本机完成**：会话日志、SQLite 与回环只读 RPC（强制校验 `127.0.0.1`）均不离开本机；配额解析主动剔除用户邮箱与账号凭证信息。
- **在线更新安全隔离**：仅允许向 `abosstt/antigravity-context-telemetry` 关联的官方 GitHub / CDN HTTPS 地址拉取更新包，带 Zip-Slip 路径防穿越与异常自动回滚。

## 开源协议

[MIT License](LICENSE)
