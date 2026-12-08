import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { computeTelemetry, isOpenHookActive, parseExecMetadataHeader } from './telemetry-core.mjs';
import { decodeErrorStepRow, decodeExecErrorPayload } from './error-diagnostics.mjs';
import { extractSessionData, openAllowlistedTarget, readAllowlistedFile } from './file-tools.mjs';
import { detectRuntimeEnvironment, ensureLanguageServerStartMs, getLanguageServerStartMs, mergeSessionTelemetry } from './runtime-tools.mjs';
import { fetchContextBreakdown, fetchQuotaSnapshot } from './ls-rpc.mjs';
import {
  applyUpdate,
  checkForUpdates,
  rollbackUpdate,
  setUpdatePrefs,
  UPDATE_REPO,
} from './updater.mjs';

const sqliteMod = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
const DatabaseSync = sqliteMod?.DatabaseSync || null;

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..', '..');
const ID_RE = /^[0-9a-f-]{8,}$/i;
const SERVER_BOOT = Date.now().toString(36);
let updateInFlight = false;

function getDataDir() {
  return process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'context-telemetry', 'telemetry_pane', 'data');
}

function getCurrentPluginVersion() {
  try {
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    return String(manifest?.version || '0.7.0').trim();
  } catch {
    return '0.7.0';
  }
}

const STATIC_FILES = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function findAppDataDirs() {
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

function statOf(filePath) {
  try {
    const s = statSync(filePath);
    return { mtime: Math.round(s.mtimeMs), size: s.size };
  } catch {
    return { mtime: 0, size: -1 };
  }
}

const fileCache = new Map();
function readCached(filePath) {
  const s = statOf(filePath);
  if (s.size < 0) return { text: '', key: 'missing' };
  const key = `${s.mtime}:${s.size}`;
  const hit = fileCache.get(filePath);
  if (hit && hit.key === key) return { text: hit.text, key };
  try {
    const text = readFileSync(filePath, 'utf-8');
    fileCache.set(filePath, { key, text });
    if (fileCache.size > 32) {
      const oldestKey = fileCache.keys().next().value;
      if (oldestKey) fileCache.delete(oldestKey);
    }
    return { text, key };
  } catch {
    return { text: '', key: 'err' };
  }
}

function resolveTranscriptPath(convId) {
  for (const appData of findAppDataDirs()) {
    const p = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(p)) return p;
  }
  return '';
}

function resolveConversationDbPath(convId) {
  for (const appData of findAppDataDirs()) {
    const p = join(appData, 'conversations', `${convId}.db`);
    if (existsSync(p)) return p;
  }
  return '';
}

const dbExecCache = new Map();
/**
 * Read minimal execution/cancellation state from Antigravity's conversation SQLite DB
 * so user cancellation (which may skip firing the Stop hook) settles active status immediately.
 */
function readDbExecState(convId) {
  if (!DatabaseSync || !convId || !ID_RE.test(convId)) {
    return { execState: null, sig: 'nodb' };
  }
  const dbPath = resolveConversationDbPath(convId);
  if (!dbPath) return { execState: null, sig: 'missing' };
  const dbStat = statOf(dbPath);
  if (dbStat.size < 0) return { execState: null, sig: 'missing' };
  const walStat = statOf(`${dbPath}-wal`);
  const dbKey = `${dbStat.mtime}:${dbStat.size}|${walStat.mtime}:${walStat.size}`;
  const cached = dbExecCache.get(dbPath);
  if (cached && cached.dbKey === dbKey) return cached.result;

  let db = null;
  let result = { execState: null, sig: 'err' };
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 150'); } catch {}
    const execRow = db.prepare('SELECT idx, substr(data, 1, 64) AS head FROM executor_metadata ORDER BY idx DESC LIMIT 1').get();
    const stepRow = db.prepare('SELECT idx, status FROM steps ORDER BY idx DESC LIMIT 1').get();
    const runningRows = db.prepare('SELECT idx FROM steps WHERE status = 2 ORDER BY idx ASC LIMIT 32').all();
    const runningStepIds = runningRows.map((r) => r.idx).filter(Number.isFinite);
    const errRows = db.prepare('SELECT idx, status, metadata, step_payload FROM steps WHERE step_type = 17 ORDER BY idx DESC LIMIT 50').all();
    const dbErrors = [];
    for (let i = errRows.length - 1; i >= 0; i -= 1) {
      const decoded = decodeErrorStepRow(errRows[i]);
      if (decoded) dbErrors.push(decoded);
    }

    const head = execRow?.head ? parseExecMetadataHeader(execRow.head) : null;
    const lastExecIdx = Number.isFinite(execRow?.idx) ? execRow.idx : -1;
    const lastExecStatus = head?.lastExecStatus ?? null;
    const lastExecMaxStep = head?.lastExecMaxStep ?? null;
    const tailStepIdx = Number.isFinite(stepRow?.idx) ? stepRow.idx : null;
    const tailStepStatus = Number.isFinite(stepRow?.status) ? stepRow.status : null;
    const dbMtimeMs = Math.max(dbStat.mtime, walStat.size > 0 ? walStat.mtime : 0);

    // Fallback: only read full executor_metadata row when lastExecStatus===1 (ERROR) and no step_type=17 covered it.
    let execFallbackError = null;
    if (lastExecStatus === 1 && lastExecIdx >= 0) {
      const coveredByStep = dbErrors.some((e) => (
        e.isTerminal && (lastExecMaxStep === null || (e.stepIndex !== null && e.stepIndex >= lastExecMaxStep))
      ));
      if (!coveredByStep) {
        const fullExec = db.prepare('SELECT data FROM executor_metadata WHERE idx = ?').get(lastExecIdx);
        const errText = fullExec?.data ? decodeExecErrorPayload(fullExec.data) : '';
        if (errText) {
          execFallbackError = {
            maxStep: lastExecMaxStep,
            tsMs: dbMtimeMs || null,
            text: errText,
          };
        }
      }
    }

    const execState = {
      lastExecIdx,
      lastExecStatus,
      lastExecMaxStep,
      tailStepIdx,
      tailStepStatus,
      runningStepIds,
      dbMtimeMs,
      dbErrors,
      execFallbackError,
    };
    const lastErrStep = dbErrors.length ? dbErrors[dbErrors.length - 1].stepIndex : '';
    const sig = `${lastExecIdx}:${lastExecStatus ?? ''}:${lastExecMaxStep ?? ''}:${tailStepIdx ?? ''}:${tailStepStatus ?? ''}:r${runningStepIds.join(',')}:e${dbErrors.length}@${lastErrStep}:${execFallbackError ? 1 : 0}`;
    result = { execState, sig };
  } catch {
    result = { execState: null, sig: 'err' };
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
  dbExecCache.set(dbPath, { dbKey, result });
  if (dbExecCache.size > 32) {
    const oldest = dbExecCache.keys().next().value;
    if (oldest) dbExecCache.delete(oldest);
  }
  return result;
}

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

for (const [route, [file, contentType]] of Object.entries(STATIC_FILES)) {
  app.api(route, () => new Response(readFileSync(join(__dirname, file), 'utf-8'), { contentType }), 'GET');
}

/**
 * Inspect active subagents and swarm workers owned by this conversation without reading large transcripts.
 */
function readAsyncPeerState(transcriptPath, serverStartMs) {
  if (!transcriptPath) {
    return { data: { subagents: [], activeSwarmWorkers: [] }, sig: 'none' };
  }
  const sysGenDir = dirname(dirname(transcriptPath));
  const subDir = join(sysGenDir, 'subagents');
  const subFiles = safeReaddir(subDir).filter((f) => f.endsWith('.json')).sort();

  const peerExecMap = new Map();
  const inspectPeerExec = (peerId) => {
    if (peerExecMap.has(peerId)) return peerExecMap.get(peerId);
    const peerHookPath = join(tmpdir(), 'agy-context-telemetry', `${peerId}.jsonl`);
    const peerHook = readCached(peerHookPath);
    const peerDb = readDbExecState(peerId);
    const peerExec = peerDb.execState;
    const hookOpen = isOpenHookActive(peerHook.text, serverStartMs, peerExec);
    const recentDb = !serverStartMs || ((peerExec?.dbMtimeMs || 0) >= serverStartMs - 5000);
    const dbRunning = Boolean(
      peerExec
      && recentDb
      && (peerExec.lastExecStatus === 2 || (Array.isArray(peerExec.runningStepIds) && peerExec.runningStepIds.length > 0)),
    );
    const hasTerminal = Boolean(
      peerExec
      && (peerExec.lastExecStatus === 0 || peerExec.lastExecStatus === 1 || peerExec.lastExecStatus === 4)
      && (!Array.isArray(peerExec.runningStepIds) || peerExec.runningStepIds.length === 0),
    );
    const entry = {
      sig: `${peerHook.key}/${peerDb.sig}`,
      isRunning: hookOpen || dbRunning,
      hasTerminal,
    };
    peerExecMap.set(peerId, entry);
    return entry;
  };

  const activeSwarmWorkers = [];
  const swarmSigs = [];
  const swarmPeerIds = new Set();
  const membersPath = join(sysGenDir, 'swarm', 'members.json');
  const membersStat = statOf(membersPath);
  const membersRaw = membersStat.size >= 0 ? readCached(membersPath) : { text: '', key: 'missing' };
  if (membersRaw.text) {
    try {
      const parsed = JSON.parse(membersRaw.text);
      const members = parsed?.members && typeof parsed.members === 'object' ? parsed.members : {};
      for (const [name, info] of Object.entries(members)) {
        if (!info || typeof info !== 'object' || name === 'coordinator') continue;
        const peerId = String(info.conversation_id || '').trim();
        if (peerId && ID_RE.test(peerId)) swarmPeerIds.add(peerId);
        const desired = String(info.desired_state || '');
        const phase = String(info.phase || '');
        if (info.killed === true || desired === 'KILLED' || phase === 'KILLED' || desired === 'STOPPED' || phase === 'STOPPED') {
          continue;
        }
        const peer = peerId && ID_RE.test(peerId) ? inspectPeerExec(peerId) : null;
        const wakeWorking = info.wake_mode === 'working'
          && (phase === 'RUNNING' || desired === 'RUNNING')
          && (!serverStartMs || (membersStat.mtime > 0 && membersStat.mtime >= serverStartMs - 5000));
        const active = Boolean(peer?.isRunning || (wakeWorking && !peer?.hasTerminal));
        swarmSigs.push(`${name}:${info.wake_mode || ''}:${phase}:${peer?.sig || '-'}:${active ? 1 : 0}`);
        if (active) {
          activeSwarmWorkers.push({
            name,
            role: String(info.role || 'worker'),
            sinceMs: null,
          });
        }
      }
    } catch {}
  }

  const subagents = [];
  const subSigs = [];
  for (const file of subFiles) {
    const fp = join(subDir, file);
    const raw = readCached(fp);
    if (!raw.text) continue;
    try {
      const meta = JSON.parse(raw.text);
      const id = String(meta?.conversationId || file.replace(/\.json$/i, '')).trim();
      if (!id || !ID_RE.test(id)) continue;
      const state = String(meta?.state || '');
      const isSwarmMember = swarmPeerIds.has(id);
      let isRunning = false;
      let runSig = state;
      if (state === 'SUBAGENT_STATE_ALIVE' && !isSwarmMember) {
        const peer = inspectPeerExec(id);
        isRunning = peer.isRunning;
        runSig = `${state}:${peer.sig}:${isRunning ? 1 : 0}`;
      }
      subagents.push({
        id,
        typeName: String(meta?.subagentDescriptor?.typeName || ''),
        role: String(meta?.subagentDescriptor?.role || ''),
        state,
        isSwarmMember,
        spawnStepIndex: Number.isFinite(meta?.spawnStepIndex) ? meta.spawnStepIndex : null,
        isRunning,
      });
      subSigs.push(`${id.slice(0, 8)}@${raw.key}:${runSig}`);
    } catch {}
  }

  const sig = `sub[${subSigs.join(',')}]|sw[${membersRaw.key}:${swarmSigs.join(',')}]`;
  return {
    data: { subagents, activeSwarmWorkers },
    sig,
  };
}

const telemetryCache = new Map();
function getOrComputeTelemetry(conv, transcriptPath, clientEtag = '') {
  const hookPath = join(tmpdir(), 'agy-context-telemetry', `${conv}.jsonl`);
  const tData = transcriptPath ? readCached(transcriptPath) : { text: '', key: 'missing' };
  const hData = readCached(hookPath);
  const dbInfo = readDbExecState(conv);
  const serverStartMs = getLanguageServerStartMs();
  const asyncInfo = readAsyncPeerState(transcriptPath, serverStartMs);

  const baseEtag = `${SERVER_BOOT}|${conv}|${tData.key}|${hData.key}|${dbInfo.sig}|ss:${serverStartMs}|${asyncInfo.sig}`;
  const nowMs = Date.now();
  let cached = telemetryCache.get(baseEtag);
  const expired = Boolean(cached?.activeRequest?.expiresAtMs && nowMs >= cached.activeRequest.expiresAtMs);
  if (expired) {
    telemetryCache.delete(baseEtag);
    cached = null;
  }

  const currentEtag = cached && cached.activeRequest == null ? `${baseEtag}|idle` : baseEtag;
  if (cached && clientEtag && clientEtag === currentEtag) {
    return { unchanged: true, etag: currentEtag, telemetry: cached };
  }

  const combinedExecState = {
    ...(dbInfo.execState || {}),
    serverStartMs,
    subagents: asyncInfo.data.subagents,
    activeSwarmWorkers: asyncInfo.data.activeSwarmWorkers,
  };
  const val = computeTelemetry(tData.text, hData.text, nowMs, combinedExecState);
  telemetryCache.set(baseEtag, val);
  if (telemetryCache.size > 16) {
    const oldest = telemetryCache.keys().next().value;
    if (oldest) telemetryCache.delete(oldest);
  }
  const finalEtag = val.activeRequest == null ? `${baseEtag}|idle` : baseEtag;
  return { unchanged: false, etag: finalEtag, telemetry: val };
}

app.api('/api/telemetry', async (data) => {
  const conv = String(data?.conversationId || app.config.conversationId || '');
  if (!conv || !ID_RE.test(conv)) {
    return { conversationId: null, found: false };
  }

  const transcriptPath = resolveTranscriptPath(conv);
  const hookPath = join(tmpdir(), 'agy-context-telemetry', `${conv}.jsonl`);
  if (!transcriptPath && !resolveConversationDbPath(conv) && !existsSync(hookPath)) {
    return { conversationId: conv, found: false, etag: `${SERVER_BOOT}|${conv}|missing` };
  }

  if (getLanguageServerStartMs() === 0) {
    await ensureLanguageServerStartMs();
  }

  const res = getOrComputeTelemetry(conv, transcriptPath, data?.etag || '');
  if (res.unchanged) {
    return { conversationId: conv, found: true, unchanged: true, etag: res.etag };
  }

  return {
    conversationId: conv,
    found: true,
    etag: res.etag,
    ...res.telemetry,
  };
}, 'GET');

app.api('/api/runtime-tools', async (data) => {
  const conv = String(data?.conversationId || app.config.conversationId || '');
  let telemetry = null;
  if (conv && ID_RE.test(conv)) {
    const transcriptPath = resolveTranscriptPath(conv);
    if (transcriptPath) {
      telemetry = getOrComputeTelemetry(conv, transcriptPath).telemetry;
    }
  }
  const force = data?.force === '1' || data?.force === 'true';
  const runtimeSnapshot = await detectRuntimeEnvironment({ force });
  return {
    conversationId: conv || null,
    ...mergeSessionTelemetry(runtimeSnapshot, telemetry),
  };
}, 'GET');

app.api('/api/quota', async (data) => {
  const force = data?.force === '1' || data?.force === 'true';
  return fetchQuotaSnapshot(findAppDataDirs(), { force });
}, 'GET');

app.api('/api/context-breakdown', async (data) => {
  const conv = String(data?.conversationId || app.config.conversationId || '');
  if (!conv || !ID_RE.test(conv)) {
    return { ok: false, available: false };
  }
  const force = data?.force === '1' || data?.force === 'true';
  return fetchContextBreakdown(findAppDataDirs(), conv, { force });
}, 'GET');

app.api('/api/files', (data) => {
  const conv = String(data?.conversationId || app.config.conversationId || '');
  if (!conv || !ID_RE.test(conv)) {
    return { conversationId: null, found: false, files: [], turns: [] };
  }

  const transcriptPath = resolveTranscriptPath(conv);
  const tData = transcriptPath ? readCached(transcriptPath) : { text: '', key: 'missing' };
  const etag = `files|${SERVER_BOOT}|${conv}|${tData.key}`;
  if (data?.etag && data.etag === etag) {
    return { conversationId: conv, found: Boolean(transcriptPath), unchanged: true, etag };
  }

  if (!transcriptPath) {
    return { conversationId: conv, found: false, files: [], turns: [], etag };
  }

  const { files, turns } = extractSessionData(tData.text);
  return {
    conversationId: conv,
    found: true,
    etag,
    files,
    turns,
  };
}, 'GET');

app.api('/api/file-read', (data) => {
  const conv = String(data?.conversationId || app.config.conversationId || '');
  const reqPath = String(data?.path || '');
  if (!conv || !ID_RE.test(conv) || !reqPath) {
    return new Response(JSON.stringify({ ok: false, error: '参数无效' }), {
      status: 400,
      contentType: 'application/json',
    });
  }
  const transcriptPath = resolveTranscriptPath(conv);
  if (!transcriptPath) {
    return new Response(JSON.stringify({ ok: false, error: '未找到会话日志' }), {
      status: 404,
      contentType: 'application/json',
    });
  }
  const tData = readCached(transcriptPath);
  const res = readAllowlistedFile(tData.text, reqPath, { preview: Boolean(data?.preview) });
  if (!res.ok) {
    return new Response(JSON.stringify(res), {
      status: res.status || 400,
      contentType: 'application/json',
    });
  }
  return res;
}, 'POST');

app.api('/api/file-open', async (data) => {
  const conv = String(data?.conversationId || app.config.conversationId || '');
  const reqPath = String(data?.path || '');
  const mode = String(data?.mode || 'reveal');
  if (!conv || !ID_RE.test(conv) || !reqPath) {
    return new Response(JSON.stringify({ ok: false, error: '参数无效' }), {
      status: 400,
      contentType: 'application/json',
    });
  }
  const transcriptPath = resolveTranscriptPath(conv);
  if (!transcriptPath) {
    return new Response(JSON.stringify({ ok: false, error: '未找到会话日志' }), {
      status: 404,
      contentType: 'application/json',
    });
  }
  const tData = readCached(transcriptPath);
  const res = await openAllowlistedTarget(tData.text, reqPath, mode);
  if (!res.ok) {
    return new Response(JSON.stringify(res), {
      status: res.status || 400,
      contentType: 'application/json',
    });
  }
  return res;
}, 'POST');

app.api('/api/health', () => ({
  ok: true,
  boot: SERVER_BOOT,
  version: getCurrentPluginVersion(),
  repo: UPDATE_REPO,
}), 'GET');

app.api('/api/update/check', async (data) => {
  const force = data?.force === '1' || data?.force === 'true';
  const silent = data?.silent === '1' || data?.silent === 'true';
  try {
    return await checkForUpdates({
      currentVersion: getCurrentPluginVersion(),
      dataDir: getDataDir(),
      force,
      silent,
    });
  } catch (err) {
    const msg = String(err?.message || '检查更新失败').trim();
    return new Response(JSON.stringify({ ok: false, error: msg }), {
      status: 502,
      contentType: 'application/json',
    });
  }
}, 'GET');

app.api('/api/update/prefs', (data) => {
  const body = data && typeof data === 'object' ? data : {};
  return setUpdatePrefs({
    dataDir: getDataDir(),
    currentVersion: getCurrentPluginVersion(),
    autoCheck: typeof body.autoCheck === 'boolean' ? body.autoCheck : undefined,
    ignoredVersion: body.ignoredVersion !== undefined ? body.ignoredVersion : undefined,
  });
}, 'POST');

app.api('/api/update/apply', async (data) => {
  if (updateInFlight) {
    return new Response(JSON.stringify({ ok: false, error: '正在执行更新或回滚，请稍候' }), {
      status: 409,
      contentType: 'application/json',
    });
  }
  updateInFlight = true;
  try {
    const body = data && typeof data === 'object' ? data : {};
    const currentVersion = getCurrentPluginVersion();
    const dataDir = getDataDir();
    let downloadUrl = String(body?.downloadUrl || '').trim();
    if (!downloadUrl) {
      const checked = await checkForUpdates({ currentVersion, dataDir, force: true, silent: false });
      downloadUrl = String(checked?.downloadUrl || '').trim();
    }
    if (!downloadUrl) {
      throw new Error('未获取到有效更新包下载地址');
    }
    return await applyUpdate({
      pluginRoot: PLUGIN_ROOT,
      dataDir,
      downloadUrl,
      currentVersion,
    });
  } catch (err) {
    const msg = String(err?.message || '应用更新失败').trim();
    return new Response(JSON.stringify({ ok: false, error: msg }), {
      status: 500,
      contentType: 'application/json',
    });
  } finally {
    updateInFlight = false;
  }
}, 'POST');

app.api('/api/update/rollback', () => {
  if (updateInFlight) {
    return new Response(JSON.stringify({ ok: false, error: '正在执行更新或回滚，请稍候' }), {
      status: 409,
      contentType: 'application/json',
    });
  }
  updateInFlight = true;
  try {
    return rollbackUpdate({
      pluginRoot: PLUGIN_ROOT,
      dataDir: getDataDir(),
    });
  } catch (err) {
    const msg = String(err?.message || '回滚失败').trim();
    return new Response(JSON.stringify({ ok: false, error: msg }), {
      status: 500,
      contentType: 'application/json',
    });
  } finally {
    updateInFlight = false;
  }
}, 'POST');

detectRuntimeEnvironment().catch(() => {});
app.run();
