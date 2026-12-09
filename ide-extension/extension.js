const vscode = require('vscode');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');

const VIEW_ID = 'antigravityContextTelemetry.view';

let activeServer = null;
let startPromise = null;
let viewProvider = null;

function escHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function inspectNodeCandidate(binPath) {
  if (!binPath) return null;
  if (binPath !== 'node' && !fs.existsSync(binPath)) return null;
  try {
    const raw = execFileSync(binPath, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    }).trim();
    const major = Number.parseInt(raw.split('.')[0], 10);
    if (!Number.isFinite(major)) return null;
    return { binPath, version: raw, major };
  } catch {
    return null;
  }
}

function resolveNodeExecutable() {
  const cfgPath = String(
    vscode.workspace.getConfiguration('antigravityContextTelemetry').get('nodePath') || '',
  ).trim();
  const candidates = [];
  if (cfgPath) candidates.push(cfgPath);
  if (process.env.ANTIGRAVITY_NODE_PATH) candidates.push(process.env.ANTIGRAVITY_NODE_PATH.trim());
  candidates.push('node');

  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localApp = process.env.LOCALAPPDATA || '';
    const nvmSym = process.env.NVM_SYMLINK || '';
    if (nvmSym) candidates.push(path.join(nvmSym, 'node.exe'));
    candidates.push(path.join(pf, 'nodejs', 'node.exe'));
    if (localApp) candidates.push(path.join(localApp, 'Programs', 'nodejs', 'node.exe'));
    candidates.push(path.join(pf86, 'nodejs', 'node.exe'));
  } else {
    candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node');
  }

  let tooOld = null;
  for (const cand of candidates) {
    const info = inspectNodeCandidate(cand);
    if (!info) continue;
    if (info.major >= 22) return { ok: true, ...info };
    if (!tooOld) tooOld = info;
  }

  if (tooOld) {
    return {
      ok: false,
      reason: `检测到 Node.js v${tooOld.version}（${tooOld.binPath}），但 Context & Speed 需要 Node.js >= 22。`,
    };
  }
  return {
    ok: false,
    reason: '未在系统 PATH 中找到 Node.js >= 22。请安装 Node.js 22+，或在扩展设置 antigravityContextTelemetry.nodePath 中指定路径。',
  };
}

function buildChildEnv() {
  const env = { ...process.env };
  // Keep ANTIGRAVITY_EXECUTABLE_DATA_DIR unset so telemetry_pane scans ~/.gemini/*/brain automatically.
  delete env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  env.ANTIGRAVITY_IDE_MODE = '1';
  env.ANTIGRAVITY_IDE_APP = String(vscode.env.appName || 'Antigravity IDE');
  const firstFolder = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath || '';
  if (firstFolder) env.ANTIGRAVITY_WORKSPACE_PATH = firstFolder;
  return env;
}

function stopSidecarServer() {
  startPromise = null;
  const current = activeServer;
  activeServer = null;
  if (!current || !current.child) return;
  try {
    current.child.kill();
  } catch {
    // Ignore already exited child.
  }
}

async function ensureSidecarServer(context, forceRestart = false) {
  if (forceRestart) stopSidecarServer();
  if (activeServer && activeServer.child && !activeServer.child.killed && activeServer.port) {
    return activeServer;
  }
  if (startPromise) return startPromise;

  startPromise = new Promise((resolve, reject) => {
    const nodeInfo = resolveNodeExecutable();
    if (!nodeInfo.ok) {
      reject(new Error(nodeInfo.reason));
      return;
    }

    const serverRoot = path.join(context.extensionPath, 'server');
    const entryPath = path.join(serverRoot, 'sidecars', 'telemetry_pane', 'main.mjs');
    if (!fs.existsSync(entryPath)) {
      reject(new Error(`缺少服务端入口文件: ${entryPath}`));
      return;
    }

    const child = spawn(nodeInfo.binPath, [entryPath], {
      cwd: os.tmpdir(),
      env: buildChildEnv(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const recentLogs = [];
    const pushLog = (chunk) => {
      const text = String(chunk || '').trim();
      if (!text) return;
      for (const line of text.split(/\r?\n/)) {
        if (!line) continue;
        recentLogs.push(line);
        if (recentLogs.length > 20) recentLogs.shift();
      }
    };

    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error(`启动本地监控服务超时。\n${recentLogs.join('\n')}`.trim()));
    }, 15000);

    const onOutput = (chunk) => {
      pushLog(chunk);
      const match = String(chunk || '').match(/\[sidecar\]\s+listening\s+on\s+127\.0\.0\.1:(\d+)/i);
      if (match && !settled) {
        settled = true;
        clearTimeout(timeout);
        const port = Number(match[1]);
        activeServer = { child, port };
        resolve(activeServer);
      }
    };

    child.stdout.on('data', onOutput);
    child.stderr.on('data', onOutput);

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`无法启动 Node.js 服务: ${err?.message || err}`));
      }
    });

    child.on('exit', (code, signal) => {
      if (activeServer && activeServer.child === child) {
        activeServer = null;
        startPromise = null;
      }
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`本地监控服务提前退出 (code=${code ?? 'null'}, signal=${signal ?? 'none'})。\n${recentLogs.join('\n')}`.trim()));
      }
    });
  }).finally(() => {
    startPromise = null;
  });

  return startPromise;
}

function buildErrorHtml(message) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<style>
  html, body { margin: 0; padding: 14px; font-family: var(--vscode-font-family, system-ui, sans-serif); background: var(--vscode-sideBar-background, transparent); color: var(--vscode-foreground, #e5e7eb); font-size: 12px; line-height: 1.55; }
  .card { border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.28)); background: var(--vscode-editorWidget-background, rgba(128,128,128,0.08)); border-radius: 10px; padding: 14px; }
  .title { font-weight: 600; font-size: 13px; margin-bottom: 8px; }
  .msg { white-space: pre-wrap; opacity: 0.9; margin-bottom: 12px; word-break: break-word; }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; }
  button { cursor: pointer; border: 0; border-radius: 6px; padding: 6px 12px; font-size: 12px; background: var(--vscode-button-background, #2563eb); color: var(--vscode-button-foreground, #fff); }
  button.secondary { background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.22)); color: var(--vscode-button-secondaryForeground, inherit); }
</style>
</head>
<body>
  <div class="card">
    <div class="title">Context &amp; Speed 服务未就绪</div>
    <div class="msg">${escHtml(message)}</div>
    <div class="actions">
      <button onclick="vscodeApi.postMessage({ type: 'sidecar-retry-server' })">重试启动</button>
      <button class="secondary" onclick="vscodeApi.postMessage({ type: 'sidecar-open-external', url: 'https://nodejs.org/' })">下载 Node.js 22+</button>
    </div>
  </div>
  <script>const vscodeApi = acquireVsCodeApi();</script>
</body>
</html>`;
}

function buildWebviewHtml(port) {
  const nonce = randomBytes(16).toString('hex');
  const frameUrl = `http://127.0.0.1:${port}/`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src http://127.0.0.1:${port} http://localhost:${port}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<style>
  html, body, iframe {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    border: 0;
    overflow: hidden;
    background: var(--vscode-sideBar-background, transparent);
  }
  iframe { display: block; }
</style>
</head>
<body>
  <iframe id="ct-frame" src="${frameUrl}" allow="clipboard-write"></iframe>
  <script nonce="${nonce}">
    const vscodeApi = acquireVsCodeApi();
    const frame = document.getElementById('ct-frame');

    function collectThemePayload() {
      const cls = document.body.classList;
      const theme = (cls.contains('vscode-light') && !cls.contains('vscode-high-contrast')) ? 'light' : 'dark';
      const cs = getComputedStyle(document.documentElement);
      const bcs = getComputedStyle(document.body);
      const readVar = (...names) => {
        for (const n of names) {
          const val = (cs.getPropertyValue(n) || bcs.getPropertyValue(n) || '').trim();
          if (val) return val;
        }
        return '';
      };
      const vars = {
        '--background': readVar('--vscode-sideBar-background', '--vscode-editor-background'),
        '--card': readVar('--vscode-editorWidget-background', '--vscode-sideBarSectionHeader-background', '--vscode-editor-background'),
        '--foreground': readVar('--vscode-sideBar-foreground', '--vscode-foreground'),
        '--muted-foreground': readVar('--vscode-descriptionForeground', '--vscode-disabledForeground'),
        '--card-border': readVar('--vscode-panel-border', '--vscode-widget-border', '--vscode-sideBar-border'),
        '--primary': readVar('--vscode-button-background', '--vscode-focusBorder'),
        '--font-family': readVar('--vscode-font-family'),
        '--editor-font-family': readVar('--vscode-editor-font-family'),
      };
      return { type: 'sidecar-theme', theme, vars };
    }

    function pushTheme() {
      if (!frame || !frame.contentWindow) return;
      try {
        frame.contentWindow.postMessage(collectThemePayload(), '*');
      } catch {}
    }

    frame.addEventListener('load', pushTheme);
    new MutationObserver(pushTheme).observe(document.body, {
      attributes: true,
      attributeFilter: ['class', 'style'],
    });
    new MutationObserver(pushTheme).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style'],
    });

    window.addEventListener('message', (event) => {
      const msg = event && event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'sidecar-ready') {
        pushTheme();
      } else if (msg.type === 'sidecar-open-external' && typeof msg.url === 'string') {
        vscodeApi.postMessage({ type: 'sidecar-open-external', url: msg.url });
      }
    });
  </script>
</body>
</html>`;
}

class ContextTelemetryViewProvider {
  constructor(context) {
    this._context = context;
    this._view = null;
  }

  async render(forceRestart = false) {
    if (!this._view) return;
    try {
      const srv = await ensureSidecarServer(this._context, forceRestart);
      this._view.webview.options = {
        enableScripts: true,
        portMapping: [{ webviewPort: srv.port, extensionHostPort: srv.port }],
      };
      this._view.webview.html = buildWebviewHtml(srv.port);
    } catch (err) {
      this._view.webview.options = { enableScripts: true };
      this._view.webview.html = buildErrorHtml(err?.message || String(err));
    }
  }

  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.onDidDispose(() => {
      if (this._view === webviewView) this._view = null;
    });
    webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'sidecar-open-external' && typeof msg.url === 'string') {
        if (/^https?:\/\//i.test(msg.url)) {
          await vscode.env.openExternal(vscode.Uri.parse(msg.url));
        }
      } else if (msg.type === 'sidecar-retry-server') {
        await this.render(true);
      }
    });
    void this.render(false);
  }
}

function activate(context) {
  viewProvider = new ContextTelemetryViewProvider(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, viewProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('antigravityContextTelemetry.refresh', () => {
      if (viewProvider) void viewProvider.render(false);
    }),
    vscode.commands.registerCommand('antigravityContextTelemetry.restartServer', () => {
      if (viewProvider) void viewProvider.render(true);
    }),
    vscode.commands.registerCommand('antigravityContextTelemetry.openInBrowser', async () => {
      try {
        const srv = await ensureSidecarServer(context, false);
        await vscode.env.openExternal(vscode.Uri.parse(`http://127.0.0.1:${srv.port}/`));
      } catch (err) {
        vscode.window.showErrorMessage(`无法打开 Context & Speed: ${err?.message || err}`);
      }
    }),
    { dispose: () => stopSidecarServer() },
  );
}

function deactivate() {
  stopSidecarServer();
}

module.exports = { activate, deactivate };
