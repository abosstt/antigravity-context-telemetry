import { execFile } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractPromptPreview, parseJsonl, unquoteArg } from './telemetry-core.mjs';

const MAX_COPY_BYTES = 1024 * 1024; // 1 MiB cap for clipboard copy
const PREVIEW_CHUNK_BYTES = 256 * 1024; // 256 KiB preview window for oversized logs/files
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MiB cap for inline image preview
const IMAGE_MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
};
const FILE_URL_RE = /file:\/\/\/[^\s)\]>'"`]+/gi;

function cleanFileUri(rawUri) {
  let clean = String(rawUri || '').replace(/[.,;:!?]+$/, '');
  const hashIdx = clean.indexOf('#');
  if (hashIdx !== -1) clean = clean.slice(0, hashIdx);
  let local = '';
  try {
    local = fileURLToPath(clean);
  } catch {
    try {
      local = decodeURIComponent(clean.replace(/^file:\/\/\/?/i, ''));
    } catch {
      return '';
    }
  }
  // Strip trailing stack-trace :line or :line:col suffixes.
  return local.replace(/:\d+(?::\d+)?$/, '');
}

function normalizeWinPath(p) {
  if (!p || typeof p !== 'string') return '';
  let s = p.trim();
  if (!s) return '';
  // Normalize forward-slash Windows drive paths like /D:/foo -> D:\foo
  if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
  if (!isAbsolute(s) && !/^[A-Za-z]:[\\/]/.test(s)) return '';
  return normalize(resolve(s));
}

function pathKey(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

const OS_TEMP_PATH = normalizeWinPath(tmpdir());
const OS_TEMP_KEY = OS_TEMP_PATH ? pathKey(OS_TEMP_PATH) : '';
const INTERMEDIATE_DIR_RE = /[\\\/](?:\.gemini[\\\/]antigravity[\\\/](?:brain[\\\/][^\\\/]+[\\\/](?:\.system_generated|\.user_uploaded|scratch)|sidecar_data)|appdata[\\\/]local[\\\/]temp)(?:[\\\/]|$)/i;
const BRAIN_EVIDENCE_DIR_RE = /[\\\/]\.gemini[\\\/]antigravity[\\\/]brain[\\\/][^\\\/]+[\\\/](?:browser_evidence|browser_sandbox)(?:[\\\/]|$)/i;
const BUILD_DEP_DIR_RE = /[\\\/](?:node_modules|__pycache__)(?:[\\\/]|$)/i;
const BRAIN_DIR_RE = /[\\\/]\.gemini[\\\/]antigravity[\\\/]brain([\\\/]|$)/i;
const TEMP_BASENAME_RE = /^(?:tmp[_-]|temp[_-]|\.~)|(?:\.(?:tmp|temp|bak|swp))$/i;
const EXEC_ACTION_TOOLS = new Set(['run_command', 'invoke_subagent', 'run_workflow', 'swarm', 'send_message']);
const DELIVERED_FRESH_PRE_SLACK_MS = 2000;
const DELIVERED_FRESH_POST_SLACK_MS = 5 * 60 * 1000;

function isIntermediatePath(normPath) {
  if (!normPath) return false;
  if (INTERMEDIATE_DIR_RE.test(normPath)) return true;
  if (OS_TEMP_KEY) {
    const key = pathKey(normPath);
    const prefix = OS_TEMP_KEY.endsWith(sep) ? OS_TEMP_KEY : OS_TEMP_KEY + sep;
    if (key === OS_TEMP_KEY || key.startsWith(prefix)) return true;
  }
  return TEMP_BASENAME_RE.test(basename(normPath));
}

function readObsidianVaults() {
  const vaults = [];
  try {
    const appData = process.env.APPDATA;
    if (!appData) return vaults;
    const cfgPath = join(appData, 'obsidian', 'obsidian.json');
    if (!existsSync(cfgPath)) return vaults;
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf-8'));
    for (const v of Object.values(parsed?.vaults || {})) {
      if (!v?.path) continue;
      const vp = normalizeWinPath(String(v.path));
      if (!vp) continue;
      vaults.push({ name: basename(vp), path: vp, key: pathKey(vp) });
    }
    // Prefer deepest nested vault first (e.g. /notes/work before /notes).
    vaults.sort((a, b) => b.path.length - a.path.length);
  } catch {
    // Ignore Obsidian config errors.
  }
  return vaults;
}

function findObsidianTarget(targetPath, vaults) {
  const key = pathKey(targetPath);
  for (const v of vaults) {
    const prefix = v.key.endsWith(sep) ? v.key : v.key + sep;
    if (key === v.key || key.startsWith(prefix)) {
      const rel = relative(v.path, targetPath).replace(/\\/g, '/');
      return { vaultName: v.name, relPath: rel };
    }
  }
  return null;
}

const TOOL_KIND_MAP = {
  write_file: 'write',
  edit_file: 'edit',
  multi_replace_file_content: 'edit',
  replace_file_content: 'edit',
  write_to_file: 'write',
  read_file: 'read',
  view_file: 'read',
};


function resolvePrimaryKind(kindsSet) {
  if (kindsSet.has('write')) return 'write';
  if (kindsSet.has('edit')) return 'edit';
  if (kindsSet.has('link')) return 'link';
  return 'read';
}

function compareItems(a, b) {
  const am = Number.isFinite(a.mtimeMs) ? a.mtimeMs : -1;
  const bm = Number.isFinite(b.mtimeMs) ? b.mtimeMs : -1;
  if (bm !== am) return bm - am;
  if (b.lastStep !== a.lastStep) return b.lastStep - a.lastStep;
  return b.lastSeq - a.lastSeq;
}

function isGhostLink(entry, fsInfo) {
  return !fsInfo.exists && entry.kinds.size === 1 && entry.kinds.has('link');
}

function parseStepMs(createdAt) {
  if (!createdAt) return null;
  const t = Date.parse(createdAt);
  return Number.isFinite(t) ? t : null;
}

function isDeliveredFreshArtifact(entry, fsInfo, scopeCtx) {
  if (!entry.delivered || !fsInfo.exists || fsInfo.isDir) return false;
  if (BUILD_DEP_DIR_RE.test(entry.path)) return false;
  if (!scopeCtx?.hasExecAction || !Number.isFinite(fsInfo.mtimeMs)) return false;
  if (!Number.isFinite(scopeCtx.minStartMs) || !Number.isFinite(scopeCtx.maxEndMs)) return false;
  return (
    fsInfo.mtimeMs >= scopeCtx.minStartMs - DELIVERED_FRESH_PRE_SLACK_MS &&
    fsInfo.mtimeMs <= scopeCtx.maxEndMs + DELIVERED_FRESH_POST_SLACK_MS
  );
}

function resolveEntryRole(entry, fsInfo, scopeCtx = null) {
  if (isIntermediatePath(entry.path)) return 'intermediate';
  const hasWrite = entry.kinds.has('write') || entry.kinds.has('edit');
  // Read-only library files under node_modules/__pycache__ stay reference; writes there are intermediate.
  if (hasWrite && BUILD_DEP_DIR_RE.test(entry.path)) return 'intermediate';
  if (BRAIN_DIR_RE.test(entry.path)) {
    if (hasWrite && entry.artifactUserFacing === true && fsInfo.exists && !fsInfo.isDir) {
      return 'output';
    }
    if (!hasWrite && !BRAIN_EVIDENCE_DIR_RE.test(entry.path) && isDeliveredFreshArtifact(entry, fsInfo, scopeCtx)) {
      return 'output';
    }
    return hasWrite ? 'intermediate' : 'reference';
  }
  if (hasWrite) {
    return fsInfo.exists && !fsInfo.isDir ? 'output' : 'intermediate';
  }
  if (isDeliveredFreshArtifact(entry, fsInfo, scopeCtx)) {
    return 'output';
  }
  return 'reference';
}

export function extractSessionData(transcriptText, options = {}) {
  const steps = parseJsonl(transcriptText);
  const vaults = readObsidianVaults();
  const statImpl = typeof options?.statFn === 'function' ? options.statFn : statSync;
  const byKey = new Map(); // normalized lower path -> global entry
  const turns = [];
  let currentTurn = null;
  let touchSeq = 0;
  let sessionStartMs = null;
  let sessionEndMs = null;
  let sessionHasExecAction = false;

  const ensureTurn = (stepIndex, createdAt, prompt = '', isUserTurn = false) => {
    const turnNum = turns.length + 1;
    const stepMs = parseStepMs(createdAt);
    const t = {
      turnNum,
      startStepIndex: stepIndex,
      createdAt: createdAt || '',
      startMs: stepMs,
      endMs: stepMs,
      hasExecAction: false,
      prompt,
      isUserTurn,
      byKey: new Map(),
    };
    turns.push(t);
    currentTurn = t;
    return t;
  };

  const upsertMapEntry = (map, key, norm, kind, stepIndex, createdAt, seq, opts, trackWriteStep) => {
    let entry = map.get(key);
    if (!entry) {
      entry = {
        path: norm,
        name: basename(norm) || norm,
        dir: dirname(norm),
        kinds: new Set(),
        lastStep: stepIndex,
        lastSeq: seq,
        lastTime: createdAt || '',
        artifactUserFacing: null,
        delivered: false,
      };
      if (trackWriteStep) entry.lastWriteStep = -1;
      map.set(key, entry);
    }
    entry.kinds.add(kind);
    entry.lastSeq = seq;
    if (trackWriteStep && (kind === 'write' || kind === 'edit') && stepIndex >= entry.lastWriteStep) {
      entry.lastWriteStep = stepIndex;
    }
    if (typeof opts?.userFacing === 'boolean') {
      entry.artifactUserFacing = opts.userFacing;
    }
    if (opts?.delivered) {
      entry.delivered = true;
    }
    if (stepIndex >= entry.lastStep) {
      entry.lastStep = stepIndex;
      if (createdAt) entry.lastTime = createdAt;
    }
  };

  const recordPath = (rawPath, kind, stepIndex, createdAt, opts = null) => {
    const norm = normalizeWinPath(rawPath);
    if (!norm) return;
    touchSeq += 1;
    const key = pathKey(norm);

    upsertMapEntry(byKey, key, norm, kind, stepIndex, createdAt, touchSeq, opts, true);
    const turn = currentTurn || ensureTurn(stepIndex, createdAt, '', false);
    upsertMapEntry(turn.byKey, key, norm, kind, stepIndex, createdAt, touchSeq, opts, false);
  };

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const stepIndex = Number.isFinite(s.step_index) ? s.step_index : i;
    const createdAt = String(s.created_at || '');
    const stepMs = parseStepMs(createdAt);
    if (stepMs !== null) {
      sessionStartMs = sessionStartMs === null ? stepMs : Math.min(sessionStartMs, stepMs);
      sessionEndMs = sessionEndMs === null ? stepMs : Math.max(sessionEndMs, stepMs);
    }

    if (s.type === 'USER_INPUT') {
      const prompt = extractPromptPreview(s.content);
      // Merge adjacent duplicate USER_INPUT entries sharing the exact same step_index.
      if (currentTurn && currentTurn.isUserTurn && currentTurn.startStepIndex === stepIndex && currentTurn.byKey.size === 0) {
        currentTurn.createdAt = createdAt || currentTurn.createdAt;
        if (stepMs !== null) {
          currentTurn.startMs = currentTurn.startMs === null ? stepMs : Math.min(currentTurn.startMs, stepMs);
          currentTurn.endMs = currentTurn.endMs === null ? stepMs : Math.max(currentTurn.endMs, stepMs);
        }
        if (prompt) currentTurn.prompt = prompt;
      } else {
        ensureTurn(stepIndex, createdAt, prompt, true);
      }
      continue;
    }

    const turn = currentTurn || ensureTurn(stepIndex, createdAt, '', false);
    if (stepMs !== null) {
      turn.startMs = turn.startMs === null ? stepMs : Math.min(turn.startMs, stepMs);
      turn.endMs = turn.endMs === null ? stepMs : Math.max(turn.endMs, stepMs);
    }

    const hasToolCalls = Array.isArray(s.tool_calls) && s.tool_calls.length > 0;
    if (hasToolCalls) {
      for (const tc of s.tool_calls) {
        const tcName = String(tc?.name || '').trim();
        if (EXEC_ACTION_TOOLS.has(tcName) || tcName === 'call_mcp_tool' || tcName.startsWith('mcp_')) {
          turn.hasExecAction = true;
          sessionHasExecAction = true;
        }
        const kind = TOOL_KIND_MAP[tcName] || '';
        if (!kind || !tc?.args) continue;
        const raw = unquoteArg(tc.args.Path || tc.args.AbsolutePath || tc.args.TargetFile);
        if (!raw) continue;
        const meta = tc.args.ArtifactMetadata ?? tc.args.artifactMetadata;
        const userFacing = meta && typeof meta === 'object'
          ? Boolean(meta.UserFacing ?? meta.userFacing)
          : null;
        recordPath(raw, kind, stepIndex, createdAt, { userFacing });
      }
    }

    if (typeof s.content === 'string' && s.content.includes('file://')) {
      const isReplyLink = s.type === 'PLANNER_RESPONSE' && !hasToolCalls;
      const matches = s.content.match(FILE_URL_RE) || [];
      for (const uri of matches) {
        const local = cleanFileUri(uri);
        if (local) recordPath(local, 'link', stepIndex, createdAt, { delivered: isReplyLink });
      }
    }
  }

  const statCache = new Map();
  const statForPath = (targetPath) => {
    const key = pathKey(targetPath);
    if (statCache.has(key)) return statCache.get(key);
    let info = { exists: false, isDir: false, size: null, mtimeMs: null, obsidian: null };
    try {
      const st = statImpl(targetPath);
      const isDir = typeof st.isDirectory === 'function' ? st.isDirectory() : Boolean(st.isDir);
      info = {
        exists: true,
        isDir,
        size: isDir ? null : st.size,
        mtimeMs: Number.isFinite(st.mtimeMs) ? st.mtimeMs : null,
        obsidian: !isDir && /\.md$/i.test(targetPath) ? findObsidianTarget(targetPath, vaults) : null,
      };
    } catch {
      // File may have been moved or deleted.
    }
    statCache.set(key, info);
    return info;
  };

  const serializeEntries = (entries, includeWriteStep = false, scopeCtx = null) => {
    const out = [];
    for (const entry of entries) {
      const fsInfo = statForPath(entry.path);
      if (isGhostLink(entry, fsInfo)) continue;
      const role = resolveEntryRole(entry, fsInfo, scopeCtx);
      const item = {
        path: entry.path,
        name: entry.name,
        dir: entry.dir,
        role,
        delivered: role === 'output' && Boolean(entry.delivered),
        primaryKind: resolvePrimaryKind(entry.kinds),
        kinds: [...entry.kinds],
        lastStep: entry.lastStep,
        lastSeq: entry.lastSeq,
        lastTime: entry.lastTime,
        ...fsInfo,
      };
      if (includeWriteStep) item.lastWriteStep = entry.lastWriteStep;
      out.push(item);
    }
    return out.sort(compareItems);
  };

  const sessionScopeCtx = {
    minStartMs: sessionStartMs,
    maxEndMs: sessionEndMs,
    hasExecAction: sessionHasExecAction,
  };
  const files = serializeEntries(byKey.values(), true, sessionScopeCtx);

  const totalTurns = turns.length;
  const turnGroups = [];
  for (let idx = turns.length - 1; idx >= 0; idx--) {
    const t = turns[idx];
    if (t.byKey.size === 0) continue;
    const turnScopeCtx = {
      minStartMs: t.startMs ?? sessionStartMs,
      maxEndMs: sessionEndMs ?? t.endMs,
      hasExecAction: t.hasExecAction,
    };
    const items = serializeEntries(t.byKey.values(), false, turnScopeCtx);
    if (items.length === 0) continue;
    turnGroups.push({
      turnNum: t.turnNum,
      turnsAgo: totalTurns - 1 - idx,
      prompt: t.prompt,
      createdAt: t.createdAt,
      items,
    });
  }

  return { files, turns: turnGroups };
}

export function extractSessionFiles(transcriptText) {
  return extractSessionData(transcriptText).files;
}

export function resolveAllowlistedPath(transcriptText, requestedPath) {
  const normReq = normalizeWinPath(requestedPath);
  if (!normReq) return null;
  const reqKey = pathKey(normReq);
  const files = extractSessionFiles(transcriptText);
  return files.find((f) => pathKey(f.path) === reqKey) || null;
}

function readFileSlice(realPath, position, length) {
  const fd = openSync(realPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buf, 0, length, position);
    return buf.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

export function readAllowlistedFile(transcriptText, requestedPath, options = {}) {
  const preview = Boolean(options?.preview);
  const match = resolveAllowlistedPath(transcriptText, requestedPath);
  if (!match) return { ok: false, status: 403, error: '路径不在当前会话允许列表中' };
  if (!match.exists) return { ok: false, status: 404, error: '文件不存在或已被删除' };
  if (match.isDir) return { ok: false, status: 400, error: '文件夹不支持查看内容，可打开窗口或复制路径' };

  let real;
  try {
    real = realpathSync(match.path);
    const st = statSync(real);
    const ext = extname(real).toLowerCase();
    const imgMime = preview ? (IMAGE_MIME_MAP[ext] || '') : '';

    if (imgMime) {
      if (st.size > MAX_IMAGE_BYTES) {
        return { ok: false, status: 413, error: '图片超过 5 MB，请用默认程序打开查看' };
      }
      const buf = readFileSync(real);
      return {
        ok: true,
        kind: 'image',
        mimeType: imgMime,
        dataUrl: `data:${imgMime};base64,${buf.toString('base64')}`,
        path: match.path,
        name: match.name,
        size: st.size,
        mtimeMs: Number.isFinite(st.mtimeMs) ? st.mtimeMs : null,
      };
    }

    if (st.size > MAX_COPY_BYTES) {
      if (!preview) {
        return { ok: false, status: 413, error: `文件超过 ${(MAX_COPY_BYTES / 1024).toFixed(0)} KB，请用外部编辑器打开` };
      }
      const headSample = readFileSlice(real, 0, Math.min(st.size, 4096));
      if (headSample.includes(0)) {
        return { ok: false, status: 415, error: '疑似二进制文件，无法在面板中文本查看' };
      }
      const isTail = ext === '.log' || ext === '.jsonl';
      const readLen = Math.min(st.size, PREVIEW_CHUNK_BYTES);
      const startPos = isTail ? Math.max(0, st.size - readLen) : 0;
      const chunk = readFileSlice(real, startPos, readLen);
      if (chunk.includes(0)) {
        return { ok: false, status: 415, error: '疑似二进制文件，无法在面板中文本查看' };
      }
      let content = chunk.toString('utf-8');
      if (isTail && startPos > 0) {
        const nl = content.indexOf('\n');
        if (nl !== -1) content = content.slice(nl + 1);
      }
      return {
        ok: true,
        kind: 'text',
        truncated: true,
        truncatedMode: isTail ? 'tail' : 'head',
        path: match.path,
        name: match.name,
        size: st.size,
        mtimeMs: Number.isFinite(st.mtimeMs) ? st.mtimeMs : null,
        content,
      };
    }

    const buf = readFileSync(real);
    // Reject obvious binary files containing NUL bytes in prefix.
    const sample = buf.subarray(0, Math.min(buf.length, 4096));
    if (sample.includes(0)) {
      return { ok: false, status: 415, error: '疑似二进制文件，无法作为文本查看或复制' };
    }
    return {
      ok: true,
      kind: 'text',
      truncated: false,
      path: match.path,
      name: match.name,
      size: st.size,
      mtimeMs: Number.isFinite(st.mtimeMs) ? st.mtimeMs : null,
      content: buf.toString('utf-8').replace(/^\uFEFF/, ''),
    };
  } catch (err) {
    return { ok: false, status: 500, error: err?.message || '读取文件失败' };
  }
}

/**
 * Build explorer.exe args/options for revealing a file or opening a folder on Windows.
 * Uses windowsVerbatimArguments so Node/libuv does not wrap `/select,<path>` as a single
 * quoted token (`"/select,..."`), which explorer.exe fails to parse and falls back to Documents.
 */
export function buildExplorerRevealSpec(targetPath, isDir = false) {
  const winTarget = String(targetPath || '').replace(/\//g, '\\').replace(/"/g, '');
  if (isDir) {
    // Avoid quoting drive/UNC roots ending with '\' (e.g. C:\) to prevent trailing backslash escaping.
    if (winTarget.endsWith('\\')) {
      return { args: [winTarget], options: { windowsHide: false } };
    }
    return {
      args: [`"${winTarget}"`],
      options: { windowsHide: false, windowsVerbatimArguments: true },
    };
  }
  return {
    args: [`/select,"${winTarget}"`],
    options: { windowsHide: false, windowsVerbatimArguments: true },
  };
}

export function openAllowlistedTarget(transcriptText, requestedPath, mode = 'reveal') {
  const match = resolveAllowlistedPath(transcriptText, requestedPath);
  if (!match) return Promise.resolve({ ok: false, status: 403, error: '路径不在当前会话允许列表中' });
  if (!match.exists) return Promise.resolve({ ok: false, status: 404, error: '文件或目录不存在' });

  let target;
  try {
    target = realpathSync(match.path);
  } catch {
    target = match.path;
  }

  const openViaPowerShell = (psScript, envKey, envVal) => new Promise((resolvePromise) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { env: { ...process.env, [envKey]: envVal }, windowsHide: true },
      (err, _stdout, stderr) => {
        if (err) {
          const stderrMsg = String(stderr || '').trim().split(/\r?\n/).find(Boolean);
          resolvePromise({ ok: false, status: 500, error: stderrMsg || err.message || '打开失败' });
        } else {
          resolvePromise({ ok: true, mode, path: target });
        }
      },
    );
  });

  if (mode === 'obsidian' && match.obsidian?.vaultName && match.obsidian?.relPath) {
    const uri = `obsidian://open?vault=${encodeURIComponent(match.obsidian.vaultName)}&file=${encodeURIComponent(match.obsidian.relPath)}`;
    return openViaPowerShell(
      'Start-Process -FilePath $env:AGY_OPEN_URI -ErrorAction Stop',
      'AGY_OPEN_URI',
      uri,
    );
  }

  if (mode === 'default') {
    return openViaPowerShell(
      'Start-Process -FilePath $env:AGY_OPEN_TARGET -ErrorAction Stop',
      'AGY_OPEN_TARGET',
      target,
    );
  }

  return new Promise((resolvePromise) => {
    // Default fallback: 'reveal' in Windows Explorer.
    const { args, options } = buildExplorerRevealSpec(target, match.isDir);
    execFile('explorer.exe', args, options, (err) => {
      // Spawn failures carry a string err.code (e.g. ENOENT); explorer.exe commonly exits with numeric code 1 on success.
      if (err && typeof err.code === 'string') {
        resolvePromise({ ok: false, status: 500, error: err.message || '打开资源管理器失败' });
        return;
      }
      resolvePromise({ ok: true, mode: 'reveal', path: target });
    });
  });
}
