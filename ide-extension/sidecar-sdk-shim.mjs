import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const IDE_MODE = process.env.ANTIGRAVITY_IDE_MODE === '1';
const CONV_ID_RE = /^[0-9a-f]{8}-[0-9a-f-]{12,}$/i;

const sqliteMod = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
const DatabaseSync = sqliteMod?.DatabaseSync || null;

function getShimDataDir() {
  return process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'context-telemetry', 'telemetry_pane', 'data');
}

function getPrefsPath() {
  return join(getShimDataDir(), 'ide-ui-prefs.json');
}

function loadPrefs() {
  try {
    const p = getPrefsPath();
    if (!existsSync(p)) return {};
    const parsed = JSON.parse(readFileSync(p, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function savePrefs(prefs) {
  try {
    mkdirSync(getShimDataDir(), { recursive: true });
    writeFileSync(getPrefsPath(), JSON.stringify(prefs, null, 2), 'utf-8');
  } catch {
    // Ignore read-only data dir errors gracefully.
  }
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function normalizeFsPath(p) {
  let s = String(p || '').trim();
  if (!s) return '';
  if (s.startsWith('file://')) {
    try {
      s = fileURLToPath(s);
    } catch {
      s = s.replace(/^file:\/+/i, '');
    }
  }
  s = s.replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') s = s.toLowerCase();
  return s;
}

function findBrainAppDataDirs() {
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      return existsSync(join(appData, 'brain')) ? [appData] : [];
    }
    return [];
  }
  const root = join(homedir(), '.gemini');
  return safeReaddir(root)
    .sort()
    .map((name) => join(root, name))
    .filter((dir) => existsSync(join(dir, 'brain')));
}

function readSummaryMetaMap(appDataDir) {
  const map = new Map();
  if (!DatabaseSync) return map;
  const dbPath = join(appDataDir, 'conversation_summaries.db');
  if (!existsSync(dbPath)) return map;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const rows = db.prepare(
      'SELECT conversation_id, title, workspace_uris, parent_conversation_id FROM conversation_summaries',
    ).all();
    for (const r of rows) {
      const id = String(r?.conversation_id || '').trim();
      if (!id) continue;
      map.set(id, {
        title: String(r?.title || '').trim(),
        workspaceUris: String(r?.workspace_uris || ''),
        parentId: String(r?.parent_conversation_id || '').trim(),
      });
    }
  } catch {
    // Fallback cleanly without blocking telemetry if DB is locked or absent.
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
  return map;
}

function collectSubagentIds(brainRoot) {
  const subs = new Set();
  for (const convDir of safeReaddir(brainRoot)) {
    if (!CONV_ID_RE.test(convDir)) continue;
    const sysDir = join(brainRoot, convDir, '.system_generated');
    const subDir = join(sysDir, 'subagents');
    for (const file of safeReaddir(subDir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(subDir, file), 'utf-8'));
        const sid = String(parsed?.conversationId || file.replace(/\.json$/i, '')).trim();
        if (sid) subs.add(sid);
      } catch {}
    }
    const membersPath = join(sysDir, 'swarm', 'members.json');
    if (existsSync(membersPath)) {
      try {
        const parsed = JSON.parse(readFileSync(membersPath, 'utf-8'));
        const members = parsed?.members && typeof parsed.members === 'object' ? parsed.members : {};
        for (const [name, info] of Object.entries(members)) {
          if (name === 'coordinator' || !info?.conversation_id) continue;
          subs.add(String(info.conversation_id).trim());
        }
      } catch {}
    }
  }
  return subs;
}

function extractFallbackTitle(transcriptPath, convId) {
  try {
    const raw = readFileSync(transcriptPath, 'utf-8').slice(0, 8192);
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line);
      const role = String(parsed?.role || parsed?.sender || '').toLowerCase();
      if (role !== 'user') continue;
      const text = String(parsed?.content || parsed?.text || parsed?.message || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (text) return text.slice(0, 48);
    }
  } catch {}
  return `会话 ${convId.slice(0, 8)}`;
}

function matchesWorkspace(workspaceUrisRaw, normWsPath) {
  if (!normWsPath || !workspaceUrisRaw) return false;
  let candidates = [];
  try {
    const parsed = JSON.parse(workspaceUrisRaw);
    if (Array.isArray(parsed)) candidates = parsed;
    else if (typeof parsed === 'string') candidates = [parsed];
  } catch {
    candidates = String(workspaceUrisRaw).split(/[\r\n,;]+/);
  }
  for (const cand of candidates) {
    const norm = normalizeFsPath(cand);
    if (!norm) continue;
    if (norm === normWsPath || normWsPath.startsWith(`${norm}/`) || norm.startsWith(`${normWsPath}/`)) {
      return true;
    }
  }
  return false;
}

let cachedConvScan = { ts: 0, ws: '', items: [] };

function discoverConversations(force = false) {
  const rawWs = String(process.env.ANTIGRAVITY_WORKSPACE_PATH || '').trim();
  const normWs = normalizeFsPath(rawWs);
  const now = Date.now();
  if (!force && cachedConvScan.ws === normWs && now - cachedConvScan.ts < 3000) {
    return cachedConvScan.items;
  }

  const found = [];
  const seen = new Set();

  for (const appDataDir of findBrainAppDataDirs()) {
    const brainRoot = join(appDataDir, 'brain');
    const summaryMap = readSummaryMetaMap(appDataDir);
    const subIds = collectSubagentIds(brainRoot);

    for (const convId of safeReaddir(brainRoot)) {
      if (!CONV_ID_RE.test(convId) || seen.has(convId)) continue;
      const sum = summaryMap.get(convId);
      if (subIds.has(convId) || (sum && sum.parentId)) continue;

      const transcriptPath = join(brainRoot, convId, '.system_generated', 'logs', 'transcript.jsonl');
      if (!existsSync(transcriptPath)) continue;

      let mtimeMs = 0;
      try {
        mtimeMs = Math.round(statSync(transcriptPath).mtimeMs);
      } catch {
        continue;
      }

      seen.add(convId);
      const workspaceMatch = matchesWorkspace(sum?.workspaceUris || '', normWs);
      found.push({
        id: convId,
        title: sum?.title || '',
        transcriptPath,
        workspaceMatch,
        mtimeMs,
      });
    }
  }

  found.sort((a, b) => {
    if (a.workspaceMatch !== b.workspaceMatch) return a.workspaceMatch ? -1 : 1;
    return b.mtimeMs - a.mtimeMs;
  });

  const capped = found.slice(0, 40).map((item) => ({
    id: item.id,
    title: item.title || extractFallbackTitle(item.transcriptPath, item.id),
    workspaceMatch: item.workspaceMatch,
    mtimeMs: item.mtimeMs,
  }));

  cachedConvScan = { ts: now, ws: normWs, items: capped };
  return capped;
}

function resolveIdeSelection(prefs, conversations) {
  const autoFollow = prefs.__ideAutoFollow !== 'false';
  const savedId = String(prefs.__ideConversationId || '').trim();
  if (!autoFollow && savedId && conversations.some((c) => c.id === savedId)) {
    return { activeId: savedId, autoFollow: false };
  }
  const latestWorkspace = conversations.find((c) => c.workspaceMatch);
  const top = latestWorkspace || conversations[0] || null;
  return {
    activeId: top?.id || savedId || '',
    autoFollow: true,
  };
}

export class Response {
  constructor(body = '', init = {}) {
    const opts = init && typeof init === 'object' ? init : {};
    this.status = Number.isInteger(opts.status) ? opts.status : 200;
    this.headers = {};
    if (opts.headers && typeof opts.headers === 'object') {
      for (const [k, v] of Object.entries(opts.headers)) {
        if (v !== undefined && v !== null) this.headers[k] = String(v);
      }
    }
    const contentType = opts.contentType || this.headers['Content-Type'] || this.headers['content-type'];
    if (contentType) {
      this.headers['Content-Type'] = String(contentType);
    }
    if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
      this.body = Buffer.from(body);
    } else if (typeof body === 'string') {
      this.body = body;
      if (!this.headers['Content-Type']) this.headers['Content-Type'] = 'text/plain; charset=utf-8';
    } else if (body === undefined || body === null) {
      this.body = '';
    } else {
      this.body = JSON.stringify(body);
      if (!this.headers['Content-Type']) this.headers['Content-Type'] = 'application/json; charset=utf-8';
    }
  }
}

function normalizeMethod(m) {
  return String(m || 'GET').trim().toUpperCase() || 'GET';
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(raw);
      }
    });
    req.on('error', reject);
  });
}

function sendResult(res, result, defaultContentType = 'application/json; charset=utf-8') {
  if (result instanceof Response) {
    const headers = { 'Cache-Control': 'no-store', ...result.headers };
    if (!headers['Content-Type']) headers['Content-Type'] = defaultContentType;
    res.writeHead(result.status || 200, headers);
    res.end(result.body);
    return;
  }
  if (typeof result === 'string') {
    res.writeHead(200, {
      'Content-Type': defaultContentType,
      'Cache-Control': 'no-store',
    });
    res.end(result);
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(result === undefined ? {} : result));
}

function buildPreloadScript(initialPrefs, state) {
  const safePrefsJson = JSON.stringify(initialPrefs || {}).replace(/</g, '\\u003c');
  const safeStateJson = JSON.stringify({
    ideMode: IDE_MODE,
    activeId: state.activeId || '',
    autoFollow: state.autoFollow !== false,
    conversations: state.conversations || [],
    workspacePath: state.workspacePath || '',
  }).replace(/</g, '\\u003c');

  return `(() => {
  const INITIAL_PREFS = ${safePrefsJson};
  const IDE_STATE = ${safeStateJson};
  const KEY_PREFIX = 'agy-context-telemetry-';
  const mem = new Map(Object.entries(INITIAL_PREFS));
  const PAGE_BOOT_MS = Date.now();
  let flushTimer = null;

  function schedulePersist() {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      const obj = {};
      for (const [k, v] of mem.entries()) {
        if (!k.startsWith('__ide')) obj[k] = v;
      }
      try {
        fetch('/api/ide/prefs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(obj),
          keepalive: true,
        }).catch(() => {});
      } catch {}
    }, 120);
  }

  try {
    const origSet = Storage.prototype.setItem;
    const origGet = Storage.prototype.getItem;
    const origRemove = Storage.prototype.removeItem;
    for (const [k, v] of Object.entries(INITIAL_PREFS)) {
      if (!k.startsWith(KEY_PREFIX)) continue;
      try { origSet.call(window.localStorage, k, String(v)); } catch {}
    }
    Storage.prototype.getItem = function (key) {
      if (this === window.localStorage && typeof key === 'string' && key.startsWith(KEY_PREFIX) && mem.has(key)) {
        return mem.get(key);
      }
      return origGet.call(this, key);
    };
    Storage.prototype.setItem = function (key, val) {
      if (this === window.localStorage && typeof key === 'string' && key.startsWith(KEY_PREFIX)) {
        mem.set(String(key), String(val));
        schedulePersist();
      }
      return origSet.call(this, key, val);
    };
    Storage.prototype.removeItem = function (key) {
      if (this === window.localStorage && typeof key === 'string' && key.startsWith(KEY_PREFIX)) {
        mem.delete(String(key));
        schedulePersist();
      }
      return origRemove.call(this, key);
    };
  } catch {}

  const qsConv = new URLSearchParams(location.search).get('conversationId') || '';
  const initialConv = qsConv || IDE_STATE.activeId || '';

  window.sidecar = {
    conversationId: initialConv,
    fetch: (input, init) => fetch(input, init),
  };

  function applyHostTheme(payload) {
    if (!payload || typeof payload !== 'object') return;
    const root = document.documentElement;
    if (payload.vars && typeof payload.vars === 'object') {
      for (const [name, value] of Object.entries(payload.vars)) {
        if (typeof name === 'string' && name.startsWith('--') && typeof value === 'string' && value) {
          root.style.setProperty(name, value);
        }
      }
    }
    if (payload.theme === 'dark' || payload.theme === 'light') {
      root.dataset.theme = payload.theme;
      root.style.colorScheme = payload.theme;
    }
  }

  window.addEventListener('message', (event) => {
    const msg = event?.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'sidecar-theme' || msg.type === 'ct-theme') {
      applyHostTheme(msg);
    }
  });

  document.addEventListener('click', (event) => {
    const target = event.target?.closest?.('a[href]');
    if (!target || target.hasAttribute('download')) return;
    const href = target.getAttribute('href') || '';
    if (!/^https?:\\/\\//i.test(href)) return;
    try {
      const parsed = new URL(href, location.href);
      if (parsed.origin === location.origin) return;
      if (window.parent && window.parent !== window) {
        event.preventDefault();
        window.parent.postMessage({ type: 'sidecar-open-external', url: parsed.toString() }, '*');
      }
    } catch {}
  }, true);

  function fmtRelTime(mtimeMs) {
    if (!mtimeMs) return '';
    const diffSec = Math.max(0, Math.round((Date.now() - mtimeMs) / 1000));
    if (diffSec < 60) return '刚刚';
    if (diffSec < 3600) return Math.floor(diffSec / 60) + 'm 前';
    if (diffSec < 86400) return Math.floor(diffSec / 3600) + 'h 前';
    return Math.floor(diffSec / 86400) + 'd 前';
  }

  function injectIdeSessionBar() {
    if (!IDE_STATE.ideMode) return;
    if (document.getElementById('ct-ide-session-bar')) return;

    const style = document.createElement('style');
    style.textContent = \`
      #ct-ide-session-bar {
        position: sticky;
        top: 0;
        z-index: 95;
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 10px;
        border-bottom: 1px solid var(--ct-border, rgba(128,128,128,0.22));
        background: var(--ct-card-glass, var(--ct-card, rgba(20,23,28,0.9)));
        backdrop-filter: blur(10px);
        font-size: 11px;
        color: var(--ct-fg, inherit);
      }
      #ct-ide-session-badge {
        flex: 0 0 auto;
        padding: 2px 6px;
        border-radius: 999px;
        font-size: 10px;
        font-weight: 600;
        background: color-mix(in srgb, var(--ct-primary, #2563eb) 16%, transparent);
        color: var(--ct-primary, #38bdf8);
        border: 1px solid color-mix(in srgb, var(--ct-primary, #2563eb) 36%, transparent);
      }
      #ct-ide-session-select {
        flex: 1 1 auto;
        min-width: 0;
        height: 24px;
        padding: 0 6px;
        border-radius: 6px;
        border: 1px solid var(--ct-border, rgba(128,128,128,0.28));
        background: var(--ct-bg, #111317);
        color: var(--ct-fg, inherit);
        font-size: 11px;
        outline: none;
      }
      #ct-ide-session-refresh {
        flex: 0 0 auto;
        height: 24px;
        padding: 0 8px;
        border-radius: 6px;
        border: 1px solid var(--ct-border, rgba(128,128,128,0.28));
        background: var(--ct-fill, rgba(128,128,128,0.12));
        color: var(--ct-fg, inherit);
        cursor: pointer;
        font-size: 11px;
      }
      #ct-ide-session-refresh:hover {
        background: var(--ct-hover, rgba(128,128,128,0.22));
      }
    \`;
    document.head.appendChild(style);

    const bar = document.createElement('div');
    bar.id = 'ct-ide-session-bar';

    const badge = document.createElement('span');
    badge.id = 'ct-ide-session-badge';
    badge.textContent = 'IDE 会话';

    const select = document.createElement('select');
    select.id = 'ct-ide-session-select';
    select.title = '选择要在 Context & Speed 中监控的 Antigravity 会话';

    const refreshBtn = document.createElement('button');
    refreshBtn.id = 'ct-ide-session-refresh';
    refreshBtn.type = 'button';
    refreshBtn.textContent = '↻';
    refreshBtn.title = '刷新会话列表';

    bar.append(badge, select, refreshBtn);
    document.body.insertBefore(bar, document.body.firstChild);

    let currentAuto = IDE_STATE.autoFollow !== false;
    let currentList = Array.isArray(IDE_STATE.conversations) ? IDE_STATE.conversations : [];

    function renderOptions(list, activeId, autoFollow) {
      select.innerHTML = '';
      if (!list.length) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = '未发现本地 Antigravity 会话日志';
        select.appendChild(opt);
        return;
      }
      const autoOpt = document.createElement('option');
      const top = list.find((c) => c.workspaceMatch) || list[0];
      autoOpt.value = '__auto__';
      autoOpt.textContent = '自动跟随最新 · ' + (top ? top.title : '');
      select.appendChild(autoOpt);

      for (const item of list) {
        const opt = document.createElement('option');
        opt.value = item.id;
        const prefix = item.workspaceMatch ? '[当前项目] ' : '';
        const rel = fmtRelTime(item.mtimeMs);
        opt.textContent = prefix + item.title + (rel ? ' (' + rel + ')' : '');
        select.appendChild(opt);
      }

      if (autoFollow) {
        select.value = '__auto__';
      } else if (activeId && list.some((c) => c.id === activeId)) {
        select.value = activeId;
      } else {
        select.value = '__auto__';
      }
    }

    async function switchTarget(val) {
      const autoFollow = val === '__auto__';
      const chosenId = autoFollow ? '' : val;
      try {
        const res = await fetch('/api/ide/select-conversation', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: chosenId, autoFollow }),
        });
        const data = await res.json();
        const nextId = String(data?.activeId || '');
        const url = new URL(location.href);
        if (nextId) url.searchParams.set('conversationId', nextId);
        else url.searchParams.delete('conversationId');
        location.replace(url.toString());
      } catch {}
    }

    async function refreshConversations(autoSwitchIfNew) {
      try {
        const res = await fetch('/api/ide/conversations?force=1');
        const data = await res.json();
        if (!data?.ok) return;
        currentList = Array.isArray(data.conversations) ? data.conversations : [];
        currentAuto = data.autoFollow !== false;
        renderOptions(currentList, data.activeId, currentAuto);

        if (autoSwitchIfNew && currentAuto && data.activeId && data.activeId !== window.sidecar.conversationId) {
          const hit = currentList.find((c) => c.id === data.activeId);
          if (hit && hit.mtimeMs > PAGE_BOOT_MS) {
            const url = new URL(location.href);
            url.searchParams.set('conversationId', data.activeId);
            location.replace(url.toString());
          }
        }
      } catch {}
    }

    select.addEventListener('change', () => {
      void switchTarget(select.value);
    });
    refreshBtn.addEventListener('click', () => {
      void refreshConversations(false);
    });

    renderOptions(currentList, window.sidecar.conversationId, currentAuto);
    setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshConversations(true);
      }
    }, 5000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectIdeSessionBar, { once: true });
  } else {
    injectIdeSessionBar();
  }

  if (window.parent && window.parent !== window) {
    try { window.parent.postMessage({ type: 'sidecar-ready' }, '*'); } catch {}
  }
})();
`;
}

export class SidecarApp {
  constructor() {
    const initialList = IDE_MODE ? discoverConversations(true) : [];
    const initialPrefs = loadPrefs();
    const sel = IDE_MODE ? resolveIdeSelection(initialPrefs, initialList) : { activeId: '', autoFollow: true };
    const envConv = String(process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
    this.config = {
      conversationId: envConv || sel.activeId || '',
    };
    this._pages = new Map();
    this._routes = new Map();
  }

  page(route, handler) {
    this._pages.set(String(route || '/'), handler);
  }

  api(route, handler, method = 'GET') {
    const normalizedRoute = String(route || '/');
    const methods = Array.isArray(method) ? method : [method];
    for (const m of methods) {
      this._routes.set(`${normalizeMethod(m)} ${normalizedRoute}`, handler);
    }
  }

  _syncIdeConversationFromPrefs() {
    if (!IDE_MODE || process.env.ANTIGRAVITY_CONVERSATION_ID) return;
    const conversations = discoverConversations(false);
    const prefs = loadPrefs();
    const sel = resolveIdeSelection(prefs, conversations);
    if (sel.activeId) this.config.conversationId = sel.activeId;
  }

  async _handleRequest(req, res) {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    const method = normalizeMethod(req.method);

    if (method === 'GET' && pathname === '/preload.js') {
      const prefs = loadPrefs();
      const conversations = IDE_MODE ? discoverConversations(true) : [];
      const sel = IDE_MODE ? resolveIdeSelection(prefs, conversations) : { activeId: '', autoFollow: true };
      const reqConv = String(reqUrl.searchParams.get('conversationId') || '').trim();
      const activeId = reqConv || sel.activeId || this.config.conversationId;
      if (activeId) this.config.conversationId = activeId;
      return sendResult(
        res,
        buildPreloadScript(prefs, {
          activeId,
          autoFollow: sel.autoFollow,
          conversations,
          workspacePath: String(process.env.ANTIGRAVITY_WORKSPACE_PATH || ''),
        }),
        'application/javascript; charset=utf-8',
      );
    }

    if (method === 'GET' && pathname === '/api/ide/prefs') {
      return sendResult(res, { ok: true, prefs: loadPrefs() });
    }

    if (method === 'POST' && pathname === '/api/ide/prefs') {
      const body = await readJsonBody(req);
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        const current = loadPrefs();
        const next = { ...current };
        for (const k of Object.keys(next)) {
          if (k.startsWith('agy-context-telemetry-')) delete next[k];
        }
        for (const [k, v] of Object.entries(body)) {
          if (typeof k === 'string' && typeof v === 'string' && !k.startsWith('__ide')) {
            next[k] = v;
          }
        }
        savePrefs(next);
      }
      return sendResult(res, { ok: true });
    }

    if (method === 'GET' && pathname === '/api/ide/conversations') {
      const force = reqUrl.searchParams.get('force') === '1';
      const conversations = discoverConversations(force);
      const prefs = loadPrefs();
      const sel = resolveIdeSelection(prefs, conversations);
      if (sel.activeId) this.config.conversationId = sel.activeId;
      return sendResult(res, {
        ok: true,
        activeId: sel.activeId,
        autoFollow: sel.autoFollow,
        workspacePath: String(process.env.ANTIGRAVITY_WORKSPACE_PATH || ''),
        conversations,
      });
    }

    if (method === 'POST' && pathname === '/api/ide/select-conversation') {
      const body = await readJsonBody(req);
      const autoFollow = Boolean(body?.autoFollow);
      const requestedId = String(body?.conversationId || '').trim();
      const conversations = discoverConversations(true);
      const prefs = loadPrefs();
      prefs.__ideAutoFollow = autoFollow ? 'true' : 'false';
      if (!autoFollow && requestedId) {
        prefs.__ideConversationId = requestedId;
      } else if (autoFollow) {
        delete prefs.__ideConversationId;
      }
      savePrefs(prefs);
      const sel = resolveIdeSelection(prefs, conversations);
      if (sel.activeId) this.config.conversationId = sel.activeId;
      return sendResult(res, {
        ok: true,
        activeId: sel.activeId,
        autoFollow: sel.autoFollow,
      });
    }

    if (IDE_MODE && method === 'POST' && (pathname === '/api/update/apply' || pathname === '/api/update/rollback')) {
      return sendResult(
        res,
        new Response(
          JSON.stringify({
            ok: false,
            error: '当前运行在 Antigravity IDE 扩展模式：请从 GitHub Releases 下载新版 .vsix 安装，或运行一键安装脚本（-Target ide / --target ide）更新。',
          }),
          { status: 400, contentType: 'application/json; charset=utf-8' },
        ),
      );
    }

    if (method === 'GET' && this._pages.has(pathname)) {
      this._syncIdeConversationFromPrefs();
      const reqConv = String(reqUrl.searchParams.get('conversationId') || '').trim();
      if (reqConv) this.config.conversationId = reqConv;
      const handler = this._pages.get(pathname);
      const query = Object.fromEntries(reqUrl.searchParams.entries());
      const out = await handler(query);
      return sendResult(res, out, 'text/html; charset=utf-8');
    }

    const apiKey = `${method} ${pathname}`;
    if (this._routes.has(apiKey)) {
      const handler = this._routes.get(apiKey);
      const data = method === 'GET'
        ? Object.fromEntries(reqUrl.searchParams.entries())
        : await readJsonBody(req);
      if (data && typeof data === 'object' && data.conversationId) {
        this.config.conversationId = String(data.conversationId).trim();
      } else {
        this._syncIdeConversationFromPrefs();
      }
      const out = await handler(data);
      return sendResult(res, out, 'application/json; charset=utf-8');
    }

    return sendResult(
      res,
      new Response(JSON.stringify({ ok: false, error: `Not Found: ${method} ${pathname}` }), {
        status: 404,
        contentType: 'application/json; charset=utf-8',
      }),
    );
  }

  run() {
    const server = createServer((req, res) => {
      Promise.resolve(this._handleRequest(req, res)).catch((err) => {
        const msg = String(err?.message || err || 'Internal Server Error');
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        }
        res.end(JSON.stringify({ ok: false, error: msg }));
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        console.log(`[sidecar] listening on 127.0.0.1:${addr.port}`);
      }
    });

    const shutdown = () => {
      try {
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 500).unref();
      } catch {
        process.exit(0);
      }
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return server;
  }
}
