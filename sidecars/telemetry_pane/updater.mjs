import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';

export const UPDATE_REPO = 'abosstt/antigravity-context-telemetry';
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const MAX_ZIP_BYTES = 10 * 1024 * 1024;
export const MAX_UNZIP_BYTES = 20 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 500;
export const MAX_BACKUPS = 3;
export const BACKUP_ITEMS = ['plugin.json', 'README.md', 'assets', 'hooks.json', 'hooks', 'sidecars'];

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/;
const STATE_FILENAME = 'update-state.json';

/** Returns true when v matches standard major.minor.patch semver (optional v prefix). */
export function isValidSemver(v) {
  return SEMVER_RE.test(String(v || '').trim());
}

/** Compares two semver strings numerically (ignores leading v and prerelease/build tags). */
export function compareSemver(a, b) {
  const parse = (input) => {
    const clean = String(input || '').trim().replace(/^v/i, '').split(/[-+]/)[0];
    const parts = clean.split('.').map((n) => Number.parseInt(n, 10));
    return [
      Number.isFinite(parts[0]) ? parts[0] : 0,
      Number.isFinite(parts[1]) ? parts[1] : 0,
      Number.isFinite(parts[2]) ? parts[2] : 0,
    ];
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

/** Strict HTTPS download URL allowlist restricted to the upstream GitHub repo & release CDNs. */
export function validateDownloadUrl(urlStr, repo = UPDATE_REPO) {
  let u;
  try {
    u = new URL(String(urlStr || '').trim());
  } catch {
    return { ok: false, error: '无效的更新下载地址' };
  }
  if (u.protocol !== 'https:') {
    return { ok: false, error: '更新包仅允许通过 HTTPS 下载' };
  }
  const host = u.hostname.toLowerCase();
  const repoPrefix = `/${String(repo || UPDATE_REPO).toLowerCase()}/`;
  const pathLower = u.pathname.toLowerCase();

  const allowed =
    ((host === 'github.com' || host === 'codeload.github.com') && pathLower.startsWith(repoPrefix)) ||
    host === 'objects.githubusercontent.com' ||
    host === 'release-assets.githubusercontent.com';

  if (!allowed) {
    return { ok: false, error: `下载地址域名或仓库不在白名单内：${host}` };
  }
  return { ok: true, url: u.toString() };
}

function isSafeZipEntryPath(rawName) {
  if (!rawName || rawName.includes('\0') || rawName.includes(':')) return false;
  const normalized = rawName.replace(/\\/g, '/');
  if (normalized.startsWith('/')) return false;
  const parts = normalized.split('/');
  for (const part of parts) {
    if (part === '..' || part === '.') return false;
  }
  const rel = relative('/', resolve('/', normalized));
  if (!rel || rel.startsWith('..')) return false;
  return true;
}

/**
 * Pure Node zero-dependency ZIP extractor (method 0 Store & method 8 Deflate)
 * with Zip-Slip path sanitization and entry/byte caps.
 */
export function extractZipBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('无效的 ZIP 压缩包');
  }

  let eocdOffset = -1;
  const minScan = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minScan; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('ZIP 文件头损坏（未找到 EOCD）');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP 文件条目过多（${totalEntries} > ${MAX_ZIP_ENTRIES}）`);
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error('ZIP 中央目录越界');
  }

  const files = new Map();
  let totalUnzipBytes = 0;
  let pos = cdOffset;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('ZIP 中央目录格式无效');
    }
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const nameEnd = pos + 46 + nameLen;
    if (nameEnd > buf.length) {
      throw new Error('ZIP 文件名越界');
    }
    const rawName = buf.subarray(pos + 46, nameEnd).toString('utf8').replace(/\\/g, '/');
    pos = nameEnd + extraLen + commentLen;

    if (rawName.endsWith('/')) continue;
    if (!isSafeZipEntryPath(rawName)) {
      throw new Error(`检测到不安全的 ZIP 路径（Zip-Slip 防护拦截）：${rawName}`);
    }
    if (uncompSize > MAX_UNZIP_BYTES || totalUnzipBytes + uncompSize > MAX_UNZIP_BYTES) {
      throw new Error(`ZIP 解压体积超过安全上限（${Math.round(MAX_UNZIP_BYTES / (1024 * 1024))} MB）`);
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`ZIP 本地文件头无效：${rawName}`);
    }
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      throw new Error(`ZIP 文件内容越界：${rawName}`);
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    let content;
    if (method === 0) {
      content = Buffer.from(compressed);
    } else if (method === 8) {
      content = inflateRawSync(compressed, { maxOutputLength: MAX_UNZIP_BYTES });
    } else {
      throw new Error(`不支持的 ZIP 压缩算法（method=${method}）`);
    }

    totalUnzipBytes += content.length;
    if (totalUnzipBytes > MAX_UNZIP_BYTES) {
      throw new Error(`ZIP 解压实际体积超过安全上限（${Math.round(MAX_UNZIP_BYTES / (1024 * 1024))} MB）`);
    }
    files.set(rawName, content);
  }

  return files;
}

function defaultState() {
  return {
    autoCheck: true,
    ignoredVersion: '',
    checkedAtMs: 0,
    latestVersion: '',
    releaseUrl: `https://github.com/${UPDATE_REPO}/releases`,
    releaseNotes: '',
    publishedAt: '',
    downloadUrl: '',
    source: '',
    lastBackup: null,
  };
}

export function readUpdateState(dataDir) {
  const fp = join(dataDir, STATE_FILENAME);
  if (!existsSync(fp)) return defaultState();
  try {
    const parsed = JSON.parse(readFileSync(fp, 'utf-8'));
    if (!parsed || typeof parsed !== 'object') return defaultState();
    return {
      ...defaultState(),
      ...parsed,
      autoCheck: parsed.autoCheck !== false,
      ignoredVersion: typeof parsed.ignoredVersion === 'string' ? parsed.ignoredVersion.trim() : '',
    };
  } catch {
    return defaultState();
  }
}

export function writeUpdateState(dataDir, state) {
  const fp = join(dataDir, STATE_FILENAME);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(fp, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
  return state;
}

export function buildUpdateResponse(state, currentVersion, extra = {}) {
  const latestVersion = state.latestVersion || currentVersion;
  const hasUpdate =
    isValidSemver(latestVersion) &&
    isValidSemver(currentVersion) &&
    compareSemver(latestVersion, currentVersion) > 0;
  const ignoredVersion = state.ignoredVersion || '';
  const isVersionIgnored = Boolean(
    hasUpdate &&
    ignoredVersion &&
    isValidSemver(ignoredVersion) &&
    compareSemver(latestVersion, ignoredVersion) === 0,
  );
  const autoCheck = state.autoCheck !== false;
  const showBadge = Boolean(autoCheck && hasUpdate && !isVersionIgnored);

  return {
    ok: true,
    repo: UPDATE_REPO,
    currentVersion,
    latestVersion,
    hasUpdate,
    isVersionIgnored,
    autoCheck,
    ignoredVersion,
    showBadge,
    checkedAtMs: state.checkedAtMs || 0,
    releaseUrl: state.releaseUrl || `https://github.com/${UPDATE_REPO}/releases`,
    releaseNotes: state.releaseNotes || '',
    publishedAt: state.publishedAt || '',
    downloadUrl: state.downloadUrl || '',
    source: state.source || '',
    lastBackup: state.lastBackup || null,
    ...extra,
  };
}

/** Updates autoCheck and/or ignoredVersion preferences. */
export function setUpdatePrefs({ dataDir, currentVersion, autoCheck, ignoredVersion }) {
  const state = readUpdateState(dataDir);
  if (typeof autoCheck === 'boolean') {
    state.autoCheck = autoCheck;
  }
  if (ignoredVersion !== undefined) {
    state.ignoredVersion = ignoredVersion ? String(ignoredVersion).trim().replace(/^v/i, '') : '';
  }
  writeUpdateState(dataDir, state);
  return buildUpdateResponse(state, currentVersion);
}

async function fetchJsonWithTimeout(fetchFn, url, headers = {}, timeoutMs = 10_000) {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { signal: controller.signal, headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(tid);
  }
}

async function fetchRemoteReleaseInfo(repo, fetchFn) {
  const errors = [];

  // 1. Primary: GitHub Releases latest API
  try {
    const release = await fetchJsonWithTimeout(
      fetchFn,
      `https://api.github.com/repos/${repo}/releases/latest`,
      {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'antigravity-context-telemetry',
      },
      10_000,
    );
    const rawTag = String(release?.tag_name || '').trim();
    const version = rawTag.replace(/^v/i, '');
    if (!isValidSemver(version)) {
      throw new Error(`Release tag 非有效版本号：${rawTag}`);
    }
    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const zipAsset = assets.find((a) => /context-telemetry.*\.zip$/i.test(String(a?.name || '')))
      || assets.find((a) => /\.zip$/i.test(String(a?.name || '')));
    const downloadUrl = zipAsset?.browser_download_url
      ? String(zipAsset.browser_download_url)
      : `https://codeload.github.com/${repo}/zip/refs/tags/${encodeURIComponent(rawTag)}`;

    return {
      latestVersion: version,
      releaseUrl: String(release?.html_url || `https://github.com/${repo}/releases/tag/${rawTag}`),
      releaseNotes: String(release?.body || '').slice(0, 4000),
      publishedAt: String(release?.published_at || ''),
      downloadUrl,
      source: 'GitHub Releases',
    };
  } catch (err) {
    errors.push(`GitHub Releases: ${err?.name === 'AbortError' ? '请求超时' : (err?.message || err)}`);
  }

  // 2. Fallback: plugin.json from main branch (GitHub raw -> jsDelivr CDN)
  const fallbacks = [
    {
      label: 'GitHub Raw (main)',
      url: `https://raw.githubusercontent.com/${repo}/main/plugin.json`,
    },
    {
      label: 'jsDelivr CDN (main)',
      url: `https://cdn.jsdelivr.net/gh/${repo}@main/plugin.json`,
    },
  ];
  for (const fb of fallbacks) {
    try {
      const manifest = await fetchJsonWithTimeout(
        fetchFn,
        fb.url,
        { Accept: 'application/json', 'User-Agent': 'antigravity-context-telemetry' },
        10_000,
      );
      const version = String(manifest?.version || '').trim().replace(/^v/i, '');
      if (!isValidSemver(version)) {
        throw new Error('远端 plugin.json 版本号无效');
      }
      return {
        latestVersion: version,
        releaseUrl: `https://github.com/${repo}/releases`,
        releaseNotes: `来自 ${repo} main 分支最新清单（当前尚未发布 Release Tag，更新将拉取 main 分支打包）。`,
        publishedAt: '',
        downloadUrl: `https://codeload.github.com/${repo}/zip/refs/heads/main`,
        source: fb.label,
      };
    } catch (err) {
      errors.push(`${fb.label}: ${err?.name === 'AbortError' ? '请求超时' : (err?.message || err)}`);
    }
  }

  throw new Error(errors.join(' | '));
}

/**
 * Checks for updates with 24h caching, autoCheck opt-out, and version-skip support.
 */
export async function checkForUpdates({
  currentVersion,
  dataDir,
  force = false,
  silent = false,
  repo = UPDATE_REPO,
  fetchFn = fetch,
}) {
  const state = readUpdateState(dataDir);

  if (!force && state.autoCheck === false) {
    return buildUpdateResponse(state, currentVersion, { skippedByPref: true });
  }

  if (!force && state.checkedAtMs > 0 && Date.now() - state.checkedAtMs < CHECK_INTERVAL_MS && state.latestVersion) {
    return buildUpdateResponse(state, currentVersion, { cached: true });
  }

  try {
    const remote = await fetchRemoteReleaseInfo(repo, fetchFn);
    const nextState = {
      ...state,
      checkedAtMs: Date.now(),
      latestVersion: remote.latestVersion,
      releaseUrl: remote.releaseUrl,
      releaseNotes: remote.releaseNotes,
      publishedAt: remote.publishedAt,
      downloadUrl: remote.downloadUrl,
      source: remote.source,
    };
    writeUpdateState(dataDir, nextState);
    return buildUpdateResponse(nextState, currentVersion, { cached: false });
  } catch (err) {
    const msg = String(err?.message || '检查更新失败').trim();
    if (silent) {
      return buildUpdateResponse(state, currentVersion, { checkError: msg });
    }
    throw new Error(msg);
  }
}

function findPluginPrefix(extractedMap) {
  const candidates = [];
  for (const key of extractedMap.keys()) {
    if (key === 'plugin.json' || key.endsWith('/plugin.json')) {
      candidates.push(key.slice(0, -'plugin.json'.length));
    }
  }
  if (candidates.length === 0) {
    throw new Error('更新包中未找到 plugin.json');
  }
  // Prefer root-level repo folder (e.g. antigravity-context-telemetry-main/), then context-telemetry/, then plugin/, then root.
  candidates.sort((a, b) => {
    const score = (p) => {
      if (p === '') return 0;
      const clean = p.replace(/\/$/, '');
      if (!clean.includes('/')) return 1;
      if (p.endsWith('context-telemetry/')) return 2;
      if (p.endsWith('plugin/')) return 3;
      return 4 + p.length;
    };
    return score(a) - score(b);
  });
  return candidates[0];
}

function copyItemsToDir(srcRoot, dstRoot, items) {
  mkdirSync(dstRoot, { recursive: true });
  for (const item of items) {
    const src = join(srcRoot, item);
    if (!existsSync(src)) continue;
    const dst = join(dstRoot, item);
    cpSync(src, dst, { recursive: true, force: true });
  }
}

function pruneOldBackups(backupsRoot) {
  if (!existsSync(backupsRoot)) return;
  const dirs = readdirSync(backupsRoot)
    .map((name) => {
      const fullPath = join(backupsRoot, name);
      try {
        const st = statSync(fullPath);
        return st.isDirectory() ? { fullPath, mtimeMs: st.mtimeMs || st.birthtimeMs || 0 } : null;
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const old of dirs.slice(MAX_BACKUPS)) {
    try {
      rmSync(old.fullPath, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Downloads, validates, backs up, and hot-applies a plugin update ZIP.
 * Automatically restores the backup on any copy error.
 */
export async function applyUpdate({
  pluginRoot,
  dataDir,
  downloadUrl,
  currentVersion,
  repo = UPDATE_REPO,
  fetchFn = fetch,
}) {
  const urlCheck = validateDownloadUrl(downloadUrl, repo);
  if (!urlCheck.ok) {
    throw new Error(urlCheck.error);
  }

  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), 20_000);
  let buf;
  try {
    const res = await fetchFn(urlCheck.url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'antigravity-context-telemetry' },
    });
    if (!res.ok) {
      throw new Error(`下载更新包失败：HTTP ${res.status}`);
    }
    if (res.url) {
      const finalCheck = validateDownloadUrl(res.url, repo);
      if (!finalCheck.ok) {
        throw new Error(`重定向地址被安全拦截：${finalCheck.error}`);
      }
    }
    const contentLen = Number(res.headers?.get?.('content-length') || 0);
    if (Number.isFinite(contentLen) && contentLen > MAX_ZIP_BYTES) {
      throw new Error(`更新包体积超出限制（${Math.round(MAX_ZIP_BYTES / (1024 * 1024))} MB）`);
    }
    const arrBuf = await res.arrayBuffer();
    if (arrBuf.byteLength > MAX_ZIP_BYTES) {
      throw new Error(`更新包实际体积超出限制（${Math.round(MAX_ZIP_BYTES / (1024 * 1024))} MB）`);
    }
    buf = Buffer.from(arrBuf);
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error('下载更新包超时（20s）');
    }
    throw err;
  } finally {
    clearTimeout(tid);
  }

  const extracted = extractZipBuffer(buf);
  const prefix = findPluginPrefix(extracted);
  const pluginFiles = new Map();
  for (const [key, content] of extracted.entries()) {
    if (!key.startsWith(prefix)) continue;
    const rel = key.slice(prefix.length);
    if (!rel || rel.endsWith('/')) continue;
    if (!isSafeZipEntryPath(rel)) {
      throw new Error(`检测到不安全的 ZIP 路径：${rel}`);
    }
    pluginFiles.set(rel, content);
  }

  const manifestBuf = pluginFiles.get('plugin.json');
  if (!manifestBuf) throw new Error('更新包内缺少 plugin.json');
  let manifest;
  try {
    manifest = JSON.parse(manifestBuf.toString('utf8'));
  } catch {
    throw new Error('更新包内 plugin.json 格式损坏');
  }
  if (manifest?.name !== 'context-telemetry' || !isValidSemver(manifest?.version)) {
    throw new Error('更新包 manifest 校验失败（名称或版本号不匹配）');
  }
  if (!pluginFiles.has('sidecars/telemetry_pane/main.mjs')) {
    throw new Error('更新包缺少核心入口 sidecars/telemetry_pane/main.mjs');
  }

  const targetVersion = String(manifest.version).trim().replace(/^v/i, '');
  const nowStamp = Date.now();
  const backupsRoot = join(dataDir, 'backups');
  const backupDir = join(backupsRoot, `v${String(currentVersion || 'unknown').replace(/[^0-9A-Za-z._-]/g, '_')}-${nowStamp}`);
  const stagingDir = join(dataDir, `staging-${nowStamp}`);

  mkdirSync(stagingDir, { recursive: true });
  try {
    for (const [rel, content] of pluginFiles.entries()) {
      const targetPath = resolve(stagingDir, rel);
      const relCheck = relative(stagingDir, targetPath);
      if (!relCheck || relCheck.startsWith('..')) {
        throw new Error(`临时目录路径越界：${rel}`);
      }
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, content);
    }

    copyItemsToDir(pluginRoot, backupDir, BACKUP_ITEMS);
    pruneOldBackups(backupsRoot);

    try {
      copyItemsToDir(stagingDir, pluginRoot, BACKUP_ITEMS);
    } catch (copyErr) {
      try {
        copyItemsToDir(backupDir, pluginRoot, BACKUP_ITEMS);
      } catch {}
      throw new Error(`写入更新文件失败，已自动回滚到 v${currentVersion}：${copyErr?.message || copyErr}`);
    }
  } finally {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {}
  }

  const state = readUpdateState(dataDir);
  state.lastBackup = {
    version: currentVersion,
    dir: backupDir,
    createdAtMs: nowStamp,
  };
  state.latestVersion = targetVersion;
  state.ignoredVersion = '';
  state.checkedAtMs = nowStamp;
  writeUpdateState(dataDir, state);

  return {
    ok: true,
    fromVersion: currentVersion,
    toVersion: targetVersion,
    backupDir,
    needReload: true,
  };
}

/** Restores the most recent automatic backup into pluginRoot. */
export function rollbackUpdate({ pluginRoot, dataDir }) {
  const state = readUpdateState(dataDir);
  const backupDir = state?.lastBackup?.dir;
  if (!backupDir) {
    throw new Error('暂无可回滚的备份记录');
  }

  const backupsRoot = resolve(join(dataDir, 'backups'));
  const resolvedBackup = resolve(backupDir);
  const rel = relative(backupsRoot, resolvedBackup);
  if (!rel || rel.startsWith('..') || !existsSync(join(resolvedBackup, 'plugin.json'))) {
    throw new Error('备份目录无效或已被清理，无法回滚');
  }

  let restoredVersion = state.lastBackup.version || 'unknown';
  try {
    const manifest = JSON.parse(readFileSync(join(resolvedBackup, 'plugin.json'), 'utf8'));
    if (manifest?.version) restoredVersion = String(manifest.version);
  } catch {}

  copyItemsToDir(resolvedBackup, pluginRoot, BACKUP_ITEMS);

  state.lastBackup = null;
  state.checkedAtMs = 0;
  writeUpdateState(dataDir, state);

  return {
    ok: true,
    restoredVersion,
    needReload: true,
  };
}
