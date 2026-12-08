import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_QUOTA_TTL_MS = 4 * 60 * 1000;
const DEFAULT_BREAKDOWN_TTL_MS = 15 * 1000;
const MAX_BREAKDOWN_CACHE = 16;
const LONG_CONTEXT_THRESHOLD = 200_000;
const USD_TO_CNY_REF = 7.25;

const SHORT_SAMPLE_MIN_OUTPUT_TOKENS = 16;
const SHORT_SAMPLE_MIN_STREAM_SEC = 0.3;
const HARD_MIN_OUTPUT_TOKENS = 2;
const HARD_MIN_STREAM_SEC = 0.05;

const MODEL_RATES_PER_M = [
  {
    match: /gemini[-_\s]?4[-_\s]?neon|gemini[-_\s]?pro|m532|m537/i,
    base: { input: 1.25, cacheRead: 0.125, output: 10.0 },
    long: { input: 2.5, cacheRead: 0.25, output: 15.0 },
  },
  {
    match: /gemini[-_\s]?4[-_\s]?(carbon|argon)|m667|m670|m668|m681/i,
    base: { input: 1.25, cacheRead: 0.125, output: 10.0 },
    long: { input: 2.5, cacheRead: 0.25, output: 15.0 },
  },
  {
    match: /gemini[-_\s]?4[-_\s]?hydrogen|gemini[-_\s]?flash|m525|m669/i,
    base: { input: 0.3, cacheRead: 0.03, output: 2.5 },
  },
  {
    match: /claude[-_\s]?opus/i,
    base: { input: 15.0, cacheRead: 1.5, output: 75.0 },
  },
  {
    match: /claude[-_\s]?sonnet/i,
    base: { input: 3.0, cacheRead: 0.3, output: 15.0 },
  },
  {
    match: /gpt[-_\s]?oss/i,
    base: { input: 0.5, cacheRead: 0.05, output: 1.5 },
  },
];

const CATEGORY_DEFS = [
  { key: 'system_prompt', label: '系统提示词', colorKey: 'system' },
  { key: 'skills_rules', label: '规则与技能', colorKey: 'rules' },
  { key: 'mcp_tools', label: 'MCP 工具', colorKey: 'mcp' },
  { key: 'builtin_tools', label: '内置工具', colorKey: 'tools' },
  { key: 'chat_messages', label: '对话与输出', colorKey: 'chat' },
];

function toNonNegInt(val) {
  if (val === undefined || val === null || val === '') return 0;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function parseTimestampMs(value) {
  if (!value || typeof value !== 'string') return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? ms : null;
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

/**
 * Scan `<appData>/daemon/hub_*.json` and return live hubs sorted by mtime descending.
 */
export function discoverLiveHubs(appDataDirs = [], options = {}) {
  const dirs = Array.isArray(appDataDirs) && appDataDirs.length > 0
    ? appDataDirs
    : [join(homedir(), '.gemini', 'antigravity')];
  const checkPid = typeof options.isPidAliveFn === 'function' ? options.isPidAliveFn : isPidAlive;
  const hubs = [];

  for (const dataDir of dirs) {
    if (!dataDir) continue;
    const daemonDir = join(dataDir, 'daemon');
    if (!existsSync(daemonDir)) continue;
    let files = [];
    try {
      files = readdirSync(daemonDir).filter((f) => /^hub_.*\.json$/i.test(f));
    } catch {
      continue;
    }

    for (const file of files) {
      const fp = join(daemonDir, file);
      try {
        const st = statSync(fp);
        const raw = JSON.parse(readFileSync(fp, 'utf8'));
        const pid = Number(raw?.pid);
        const csrfToken = typeof raw?.csrfToken === 'string' ? raw.csrfToken.trim() : '';
        if (!csrfToken || !checkPid(pid)) continue;

        const httpsPort = Number(raw?.httpsPort);
        const httpPort = Number(raw?.httpPort);
        const validHttps = Number.isInteger(httpsPort) && httpsPort >= 1 && httpsPort <= 65535 ? httpsPort : null;
        const validHttp = Number.isInteger(httpPort) && httpPort >= 1 && httpPort <= 65535 ? httpPort : null;
        if (!validHttps && !validHttp) continue;

        hubs.push({
          file,
          pid,
          csrfToken,
          httpsPort: validHttps,
          httpPort: validHttp,
          mtimeMs: Number(st.mtimeMs) || 0,
        });
      } catch {
        // Ignore malformed or vanished hub files.
      }
    }
  }

  hubs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return hubs;
}

function defaultTransport({ url, method = 'POST', headers = {}, body = '{}', timeoutMs = 4000 }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      reject(new Error('Invalid RPC URL'));
      return;
    }
    if (parsed.hostname !== '127.0.0.1') {
      reject(new Error('Refusing non-loopback RPC request'));
      return;
    }
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.request(
      parsed,
      {
        agent: false,
        rejectUnauthorized: false,
        method,
        headers,
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ statusCode: res.statusCode || 0, text }));
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Local RPC timeout')));
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}

/**
 * Call a read-only LanguageServerService Connect-RPC method over 127.0.0.1 only.
 * Tries HTTPS first, falling back to HTTP if configured.
 */
export async function callLsRpc(hub, method, body = {}, { timeoutMs = 4000, transport = defaultTransport } = {}) {
  if (!hub || typeof hub !== 'object') {
    throw new Error('Missing hub descriptor');
  }
  const csrfToken = String(hub.csrfToken || '').trim();
  if (!csrfToken) {
    throw new Error('Missing CSRF token');
  }

  const origins = [];
  if (hub.origin) {
    const parsed = new URL(String(hub.origin));
    if (parsed.hostname !== '127.0.0.1') {
      throw new Error('Refusing non-loopback RPC request');
    }
    origins.push(parsed.origin);
  } else {
    if (hub.httpsPort) origins.push(`https://127.0.0.1:${hub.httpsPort}`);
    if (hub.httpPort) origins.push(`http://127.0.0.1:${hub.httpPort}`);
  }
  if (origins.length === 0) {
    throw new Error('No loopback port available');
  }

  let lastErr = null;
  for (const origin of origins) {
    const parsed = new URL(origin);
    if (parsed.hostname !== '127.0.0.1') {
      throw new Error('Refusing non-loopback RPC request');
    }
    const url = `${parsed.origin}/exa.language_server_pb.LanguageServerService/${method}`;
    try {
      const res = await transport({
        url,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrfToken,
        },
        body: JSON.stringify(body || {}),
        timeoutMs,
      });
      if (res.statusCode !== 200) {
        lastErr = new Error(`HTTP ${res.statusCode}`);
        continue;
      }
      return JSON.parse(res.text || '{}');
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`RPC ${method} failed`);
}

function normalizeQuotaBucket(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawWin = String(raw.window || raw.bucketId || '').trim().toLowerCase();
  let windowKey = 'other';
  let label = String(raw.displayName || raw.bucketId || '额度').trim();
  let sortOrder = 9;

  if (rawWin.includes('5h') || rawWin.includes('5_hour')) {
    windowKey = '5h';
    label = '5h 额度';
    sortOrder = 1;
  } else if (rawWin.includes('weekly') || rawWin.includes('7d') || rawWin.includes('week')) {
    windowKey = 'weekly';
    label = '周额度';
    sortOrder = 2;
  } else if (rawWin.includes('24h') || rawWin.includes('daily')) {
    windowKey = '24h';
    label = '24h 额度';
    sortOrder = 3;
  }

  let fraction = null;
  for (const val of [raw.remainingFraction, raw.remaining_fraction, raw.fraction]) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      fraction = Math.max(0, Math.min(1, val));
      break;
    }
  }
  if (fraction === null) return null;

  const resetTime = typeof (raw.resetTime || raw.reset_time) === 'string'
    ? (raw.resetTime || raw.reset_time)
    : null;
  const resetAtMs = parseTimestampMs(resetTime);

  return {
    bucketId: String(raw.bucketId || raw.bucket_id || windowKey),
    window: windowKey,
    label,
    remainingFraction: fraction,
    remainingPct: Math.round(fraction * 1000) / 10,
    resetTime,
    resetAtMs,
    description: String(raw.description || '').trim(),
    _sortOrder: sortOrder,
  };
}

function parsePlanLabel(statusJson) {
  const us = statusJson?.userStatus || {};
  const userTier = us.userTier || {};
  const planInfo = us.planStatus?.planInfo || {};

  const primaryHints = [userTier.id, userTier.name, userTier.description]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ');
  const fallbackHints = [planInfo.planName, planInfo.plan_name, planInfo.teamsTier, planInfo.teams_tier]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ');
  const tierSource = primaryHints || fallbackHints;
  const userTierName = String(userTier.name || '').trim();

  if (/ultra/i.test(tierSource)) {
    return /ultra[-_\s]?lite/i.test(tierSource)
      ? 'Google AI Ultra (5x)'
      : 'Google AI Ultra (20x)';
  }
  if (/pro/i.test(tierSource)) return userTierName || 'Google AI Pro';
  if (/plus/i.test(tierSource)) return userTierName || 'Google AI Plus';
  if (/free/i.test(tierSource)) return userTierName || 'Free';
  return userTierName || '';
}

/**
 * Pure parser for RetrieveUserQuotaSummary + GetUserStatus responses.
 * Deliberately excludes PII such as email or tokens.
 */
export function parseQuotaPayload(summaryJson, statusJson = null) {
  const rawGroups = Array.isArray(summaryJson?.response?.groups)
    ? summaryJson.response.groups
    : [];

  const groups = [];
  for (const g of rawGroups) {
    if (!g || typeof g !== 'object') continue;
    const buckets = (Array.isArray(g.buckets) ? g.buckets : [])
      .map(normalizeQuotaBucket)
      .filter(Boolean)
      .sort((a, b) => a._sortOrder - b._sortOrder)
      .map(({ _sortOrder, ...rest }) => rest);

    if (buckets.length === 0) continue;
    groups.push({
      displayName: String(g.displayName || 'Model Pool').trim(),
      description: String(g.description || '').trim(),
      buckets,
    });
  }

  return {
    planLabel: parsePlanLabel(statusJson),
    groups,
    available: groups.length > 0,
  };
}

function estimateTextTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  let asciiCount = 0;
  let nonAsciiCount = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x7f) asciiCount++;
    else nonAsciiCount++;
  }
  return Math.round(asciiCount * 0.25 + nonAsciiCount * 0.65);
}

function allocateProportional(rawValues, targetTotal) {
  const totalRaw = rawValues.reduce((sum, v) => sum + v, 0);
  if (targetTotal <= 0 || totalRaw <= 0) return rawValues.map(() => 0);

  const exacts = rawValues.map((v) => (v / totalRaw) * targetTotal);
  const floors = exacts.map((v) => Math.floor(v));
  const remainder = targetTotal - floors.reduce((sum, v) => sum + v, 0);

  if (remainder > 0) {
    const order = exacts
      .map((v, idx) => ({ idx, frac: v - floors[idx] }))
      .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
    for (let i = 0; i < remainder; i++) {
      floors[order[i % order.length].idx]++;
    }
  }
  return floors;
}

function mapGroupTypeToCategory(rawType, nameHint = '') {
  const t = String(rawType || '').trim().toUpperCase();
  if (t === 'TOKEN_TYPE_MCP_TOOLS' || t === '4') return 'mcp_tools';
  if (t === 'TOKEN_TYPE_TOOLS' || t === '7') return 'builtin_tools';
  if (t === 'TOKEN_TYPE_RULES' || t === 'TOKEN_TYPE_SKILLS' || t === '3' || t === '5') {
    return 'skills_rules';
  }
  if (t === 'TOKEN_TYPE_SYSTEM_PROMPT' || t === 'TOKEN_TYPE_SUBAGENTS' || t === 'TOKEN_TYPE_PLUGINS' ||
      t === '1' || t === '6' || t === '9') {
    return 'system_prompt';
  }
  if (t === 'TOKEN_TYPE_CHAT_MESSAGES' || t === '2' || t === '8') return 'chat_messages';

  const low = String(nameHint || '').trim().toLowerCase();
  if (low.includes('mcp')) return 'mcp_tools';
  if (low === 'tools' || low.includes('tool')) return 'builtin_tools';
  if (low.includes('skill') || low.includes('rule')) return 'skills_rules';
  if (low.includes('system') || low.includes('subagent') || low.includes('plugin')) return 'system_prompt';
  return 'chat_messages';
}

function extractCompactionStats(entries) {
  let compactionCount = 0;
  let lastCompaction = null;
  let prevCheckpoint = -1;
  let prevTokens = 0;
  const seenCheckpoints = new Set();

  for (const entry of entries) {
    const cm = entry?.chatModel;
    if (!cm) continue;
    const usage = cm.usage || {};
    const promptTokens = toNonNegInt(usage.inputTokens ?? usage.input_tokens) +
      toNonNegInt(usage.cacheReadTokens ?? usage.cache_read_tokens);
    const cpIdx = Number(cm.chatStartMetadata?.checkpointIndex ?? -1);
    const trunc = cm.chatStartMetadata?.truncationReason || cm.chatStartMetadata?.truncation_reason;

    if (Number.isInteger(cpIdx) && cpIdx >= 0 && !seenCheckpoints.has(cpIdx)) {
      seenCheckpoints.add(cpIdx);
      compactionCount++;
      if (prevTokens > 0 && promptTokens > 0 && promptTokens < prevTokens) {
        lastCompaction = { beforeTokens: prevTokens, afterTokens: promptTokens };
      }
    } else if (trunc && (prevCheckpoint < 0 || cpIdx !== prevCheckpoint)) {
      compactionCount++;
      if (prevTokens > 0 && promptTokens > 0 && promptTokens < prevTokens) {
        lastCompaction = { beforeTokens: prevTokens, afterTokens: promptTokens };
      }
    }

    if (Number.isInteger(cpIdx) && cpIdx >= 0) prevCheckpoint = cpIdx;
    if (promptTokens > 0) prevTokens = promptTokens;
  }

  return { compactionCount, lastCompaction };
}

/**
 * Parse protobuf Duration string (e.g. "3.326521600s") or numeric seconds into positive seconds.
 */
export function parseProtoSeconds(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val > 0 ? val : null;
  }
  if (typeof val !== 'string') return null;
  const s = val.trim();
  if (!s) return null;
  const m = s.match(/^([+-]?\d+(?:\.\d+)?)s?$/i);
  if (!m) return null;
  const num = Number(m[1]);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function resolveRatesForModel(cm, promptTokens) {
  const hints = [cm?.modelDisplayName, cm?.responseModel, cm?.model, cm?.usage?.model]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ');
  if (!hints) return null;
  for (const row of MODEL_RATES_PER_M) {
    if (row.match.test(hints)) {
      if (row.long && promptTokens > LONG_CONTEXT_THRESHOLD) return row.long;
      return row.base;
    }
  }
  return null;
}

function normalizeModelTag(cm) {
  const raw = String(cm?.modelDisplayName || cm?.responseModel || cm?.model || '').trim();
  if (!raw) return '';
  return raw.replace(/\s+/g, ' ');
}

function computeSpeedAndRoutingAndCost(entries) {
  let validOutSum = 0;
  let validStreamSum = 0;
  let ttftSum = 0;
  let ttftCount = 0;
  let latestValid = null;
  let latestFallback = null;

  const distinctModels = [];
  const seenModels = new Set();
  let primaryModel = '';
  let executorModel = '';
  let activeModel = '';

  let usd = 0;
  let pricedCalls = 0;
  let unpricedCalls = 0;

  for (const entry of entries) {
    const cm = entry?.chatModel;
    if (!cm) continue;

    const modelName = normalizeModelTag(cm);
    if (modelName) {
      activeModel = modelName;
      if (!seenModels.has(modelName)) {
        seenModels.add(modelName);
        distinctModels.push(modelName);
      }
      if (/neon|carbon|argon|opus|sonnet|orchestrator/i.test(modelName) && !primaryModel) {
        primaryModel = modelName;
      } else if (/hydrogen|flash/i.test(modelName) && !executorModel) {
        executorModel = modelName;
      }
    }

    const usage = cm.usage || {};
    const inTok = toNonNegInt(usage.inputTokens ?? usage.input_tokens);
    const cacheTok = toNonNegInt(usage.cacheReadTokens ?? usage.cache_read_tokens);
    const outTok = toNonNegInt(usage.outputTokens ?? usage.output_tokens);
    const thinkTok = toNonNegInt(usage.thinkingOutputTokens ?? usage.thinking_output_tokens);
    const respTok = toNonNegInt(usage.responseOutputTokens ?? usage.response_output_tokens);
    const promptTokens = inTok + cacheTok;

    const rates = resolveRatesForModel(cm, promptTokens);
    if (rates && (inTok > 0 || cacheTok > 0 || outTok > 0)) {
      usd += (inTok * rates.input + cacheTok * rates.cacheRead + outTok * rates.output) / 1_000_000;
      pricedCalls++;
    } else if (inTok > 0 || cacheTok > 0 || outTok > 0) {
      unpricedCalls++;
    }

    const ttftSec = parseProtoSeconds(cm.timeToFirstToken ?? cm.time_to_first_token);
    if (ttftSec !== null) {
      ttftSum += ttftSec;
      ttftCount++;
    }

    const streamingSec = parseProtoSeconds(cm.streamingDuration ?? cm.streaming_duration);
    if (streamingSec !== null && streamingSec >= HARD_MIN_STREAM_SEC && outTok >= HARD_MIN_OUTPUT_TOKENS) {
      const rawTokPerSec = outTok / streamingSec;
      const isShortSample = outTok < SHORT_SAMPLE_MIN_OUTPUT_TOKENS || streamingSec < SHORT_SAMPLE_MIN_STREAM_SEC;
      const stepIndices = Array.isArray(entry.stepIndices) ? entry.stepIndices : [];
      const stepIndex = stepIndices.length > 0 ? stepIndices[stepIndices.length - 1] : null;
      const sample = {
        stepIndex,
        outputTokens: outTok,
        thinkingOutputTokens: thinkTok,
        responseOutputTokens: respTok,
        ttftSec,
        streamingSec,
        decodeTokPerSec: isShortSample ? null : rawTokPerSec,
        rawTokPerSec,
        isShortSample,
        modelDisplayName: modelName,
      };
      latestFallback = sample;
      if (!isShortSample) {
        validOutSum += outTok;
        validStreamSum += streamingSec;
        latestValid = sample;
      }
    }
  }

  if (!primaryModel && distinctModels.length > 0) {
    primaryModel = distinctModels[0];
  }
  const isOrchestrator = Boolean(
    (primaryModel && executorModel && primaryModel !== executorModel) ||
    distinctModels.length >= 2,
  );

  return {
    speedMetrics: {
      sessionAvgDecodeTokPerSec: validStreamSum > 0 ? validOutSum / validStreamSum : null,
      sessionAvgTtftSec: ttftCount > 0 ? ttftSum / ttftCount : null,
      latest: latestValid || latestFallback,
    },
    modelRouting: {
      isOrchestrator,
      primaryModel,
      executorModel,
      activeModel,
      distinctModels,
    },
    sessionCost: {
      available: pricedCalls > 0,
      usd,
      cny: usd * USD_TO_CNY_REF,
      fxRate: USD_TO_CNY_REF,
      pricedCalls,
      unpricedCalls,
    },
  };
}

/**
 * Pure parser for GetCascadeTrajectoryGeneratorMetadata responses.
 * Prefers official `chatStartMetadata.contextWindowMetadata.tokenBreakdown.groups`
 * and falls back to proportional CJK-aware estimation when absent.
 */
export function parseContextBreakdown(genMetaJson) {
  const entries = Array.isArray(genMetaJson?.generatorMetadata)
    ? genMetaJson.generatorMetadata
    : [];

  let latestCm = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.chatModel) {
      latestCm = entries[i].chatModel;
      break;
    }
  }

  if (!latestCm) {
    return {
      available: false,
      source: null,
      maxContextTokens: null,
      exactPromptTokens: 0,
      estimatedTokensUsed: 0,
      effectiveContextTokens: 0,
      totalTokens: 0,
      longContextThreshold: LONG_CONTEXT_THRESHOLD,
      exceedsLongContext: false,
      remainingToLimit: null,
      compactionCount: 0,
      lastCompaction: null,
      categories: [],
      modelDisplayName: '',
      thinkingOutputTokens: 0,
      speedMetrics: { sessionAvgDecodeTokPerSec: null, sessionAvgTtftSec: null, latest: null },
      modelRouting: { isOrchestrator: false, primaryModel: '', executorModel: '', activeModel: '', distinctModels: [] },
      sessionCost: { available: false, usd: 0, cny: 0, fxRate: USD_TO_CNY_REF, pricedCalls: 0, unpricedCalls: 0 },
    };
  }

  const usage = latestCm.usage || {};
  const ctxMeta = latestCm.chatStartMetadata?.contextWindowMetadata || {};
  const rawMax = Number(ctxMeta.maxContextTokens ?? latestCm.maxContextTokens ?? 0);
  const maxContextTokens = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : null;

  const promptFromUsage = toNonNegInt(usage.inputTokens ?? usage.input_tokens) +
    toNonNegInt(usage.cacheReadTokens ?? usage.cache_read_tokens);
  const estimatedTokensUsed = toNonNegInt(ctxMeta.estimatedTokensUsed);
  const tokenBreakdownTotal = toNonNegInt(ctxMeta.tokenBreakdown?.totalTokens);
  const exactPromptTokens = promptFromUsage > 0 ? promptFromUsage : estimatedTokensUsed;
  const effectiveContextTokens = Math.max(exactPromptTokens, estimatedTokensUsed, tokenBreakdownTotal);
  const exceedsLongContext = effectiveContextTokens > LONG_CONTEXT_THRESHOLD;
  const remainingToLimit = maxContextTokens ? Math.max(0, maxContextTokens - effectiveContextTokens) : null;

  const { compactionCount, lastCompaction } = extractCompactionStats(entries);
  const { speedMetrics, modelRouting, sessionCost } = computeSpeedAndRoutingAndCost(entries);
  const modelDisplayName = String(latestCm.modelDisplayName || '').trim();
  const thinkingOutputTokens = toNonNegInt(usage.thinkingOutputTokens ?? usage.thinking_output_tokens);

  const officialGroups = ctxMeta.tokenBreakdown?.groups;
  if (Array.isArray(officialGroups) && officialGroups.length > 0) {
    const acc = new Map(CATEGORY_DEFS.map((c) => [c.key, { tokens: 0, children: [] }]));
    for (const g of officialGroups) {
      if (!g || typeof g !== 'object') continue;
      const key = mapGroupTypeToCategory(g.type, g.name);
      const slot = acc.get(key);
      slot.tokens += toNonNegInt(g.numTokens);
      if (Array.isArray(g.children)) {
        for (const ch of g.children) {
          const chTok = toNonNegInt(ch?.numTokens);
          if (ch?.name && chTok > 0) {
            slot.children.push({ name: String(ch.name), numTokens: chTok });
          }
        }
      }
    }

    const sumTokens = CATEGORY_DEFS.reduce((s, c) => s + acc.get(c.key).tokens, 0);
    const totalTokens = tokenBreakdownTotal || sumTokens;

    const categories = CATEGORY_DEFS.map((c) => {
      const slot = acc.get(c.key);
      const children = slot.children
        .slice()
        .sort((a, b) => b.numTokens - a.numTokens)
        .slice(0, 8);
      const percent = totalTokens > 0 ? Math.round((slot.tokens / totalTokens) * 1000) / 10 : 0;
      return {
        key: c.key,
        label: c.label,
        colorKey: c.colorKey,
        tokens: slot.tokens,
        percent,
        children,
      };
    });

    return {
      available: true,
      source: 'official',
      maxContextTokens,
      exactPromptTokens,
      estimatedTokensUsed,
      effectiveContextTokens,
      totalTokens,
      longContextThreshold: LONG_CONTEXT_THRESHOLD,
      exceedsLongContext,
      remainingToLimit,
      compactionCount,
      lastCompaction,
      categories,
      modelDisplayName,
      thinkingOutputTokens,
      speedMetrics,
      modelRouting,
      sessionCost,
    };
  }

  // Fallback proportional estimation from promptSections / tools / messagePrompts
  const rawByKey = {
    system_prompt: 0,
    skills_rules: 0,
    mcp_tools: 0,
    builtin_tools: 0,
    chat_messages: 0,
  };

  for (const sec of latestCm.promptSections || []) {
    const key = mapGroupTypeToCategory(sec?.tokenType ?? sec?.token_type, sec?.title);
    rawByKey[key] += estimateTextTokens(`${sec?.title || ''}\n${sec?.content || ''}`);
  }
  for (const tool of latestCm.tools || []) {
    const server = String(tool?.serverName ?? tool?.server_name ?? '').trim();
    const schema = tool?.jsonSchemaString ?? tool?.json_schema_string ?? '';
    const tok = estimateTextTokens(`${tool?.name || ''}\n${tool?.description || ''}\n${schema}`);
    if (server) rawByKey.mcp_tools += tok;
    else rawByKey.builtin_tools += tok;
  }
  for (const msg of latestCm.messagePrompts || []) {
    const n = toNonNegInt(msg?.numTokens ?? msg?.num_tokens);
    rawByKey.chat_messages += n > 0 ? n : estimateTextTokens(msg?.prompt ?? msg?.content ?? '');
  }

  const rawList = CATEGORY_DEFS.map((c) => rawByKey[c.key]);
  const rawSum = rawList.reduce((s, v) => s + v, 0);
  if (rawSum === 0) {
    return {
      available: false,
      source: null,
      maxContextTokens,
      exactPromptTokens,
      estimatedTokensUsed,
      effectiveContextTokens,
      totalTokens: effectiveContextTokens,
      longContextThreshold: LONG_CONTEXT_THRESHOLD,
      exceedsLongContext,
      remainingToLimit,
      compactionCount,
      lastCompaction,
      categories: [],
      modelDisplayName,
      thinkingOutputTokens,
      speedMetrics,
      modelRouting,
      sessionCost,
    };
  }

  const scaled = allocateProportional(rawList, exactPromptTokens);
  const categories = CATEGORY_DEFS.map((c, idx) => {
    const tokens = scaled[idx];
    const percent = exactPromptTokens > 0 ? Math.round((tokens / exactPromptTokens) * 1000) / 10 : 0;
    return {
      key: c.key,
      label: c.label,
      colorKey: c.colorKey,
      tokens,
      percent,
      children: [],
    };
  });

  return {
    available: true,
    source: 'estimated',
    maxContextTokens,
    exactPromptTokens,
    estimatedTokensUsed,
    effectiveContextTokens,
    totalTokens: effectiveContextTokens,
    longContextThreshold: LONG_CONTEXT_THRESHOLD,
    exceedsLongContext,
    remainingToLimit,
    compactionCount,
    lastCompaction,
    categories,
    modelDisplayName,
    thinkingOutputTokens,
    speedMetrics,
    modelRouting,
    sessionCost,
  };
}

let quotaCache = null;
let quotaInFlight = null;

/**
 * Fetch account-wide quota summary with 4-minute TTL cache & stale fallback.
 */
export async function fetchQuotaSnapshot(appDataDirs = [], options = {}) {
  const force = options.force === true;
  const ttlMs = Number.isFinite(Number(options.ttlMs)) ? Number(options.ttlMs) : DEFAULT_QUOTA_TTL_MS;
  const nowMs = Date.now();

  if (!force && quotaCache && nowMs - quotaCache.updatedAtMs < ttlMs) {
    return { ...quotaCache, stale: false };
  }
  if (quotaInFlight) return quotaInFlight;

  quotaInFlight = (async () => {
    try {
      const hubs = discoverLiveHubs(appDataDirs);
      if (hubs.length === 0) {
        if (quotaCache) return { ...quotaCache, stale: true, error: '未检测到存活的本地 Language Server' };
        return { ok: false, available: false, updatedAtMs: nowMs, stale: false, planLabel: '', groups: [], error: '未检测到存活的本地 Language Server' };
      }

      const hub = hubs[0];
      const rpcOpts = { timeoutMs: options.timeoutMs || 4000, transport: options.transport };
      const [summaryRes, statusRes] = await Promise.allSettled([
        callLsRpc(hub, 'RetrieveUserQuotaSummary', {}, rpcOpts),
        callLsRpc(hub, 'GetUserStatus', {}, rpcOpts),
      ]);

      if (summaryRes.status !== 'fulfilled') {
        throw summaryRes.reason || new Error('RetrieveUserQuotaSummary failed');
      }

      const parsed = parseQuotaPayload(
        summaryRes.value,
        statusRes.status === 'fulfilled' ? statusRes.value : null,
      );
      const next = {
        ok: true,
        available: parsed.available,
        updatedAtMs: Date.now(),
        stale: false,
        planLabel: parsed.planLabel,
        groups: parsed.groups,
        error: null,
      };
      if (parsed.available) quotaCache = next;
      return next;
    } catch (err) {
      if (quotaCache) {
        return {
          ...quotaCache,
          stale: true,
          error: err?.message || 'RPC 请求失败',
        };
      }
      return {
        ok: false,
        available: false,
        updatedAtMs: Date.now(),
        stale: false,
        planLabel: '',
        groups: [],
        error: err?.message || 'RPC 请求失败',
      };
    } finally {
      quotaInFlight = null;
    }
  })();

  return quotaInFlight;
}

const breakdownCache = new Map();
const breakdownInFlight = new Map();

/**
 * Fetch per-conversation context breakdown with 15s LRU cache.
 */
export async function fetchContextBreakdown(appDataDirs = [], convId, options = {}) {
  if (!convId || typeof convId !== 'string') {
    return { ok: false, available: false, error: 'Invalid conversationId' };
  }
  const force = options.force === true;
  const ttlMs = Number.isFinite(Number(options.ttlMs)) ? Number(options.ttlMs) : DEFAULT_BREAKDOWN_TTL_MS;
  const nowMs = Date.now();

  const cached = breakdownCache.get(convId);
  if (!force && cached && nowMs - cached.updatedAtMs < ttlMs) {
    return { ...cached, stale: false };
  }
  if (breakdownInFlight.has(convId)) return breakdownInFlight.get(convId);

  const p = (async () => {
    try {
      const hubs = discoverLiveHubs(appDataDirs);
      if (hubs.length === 0) {
        if (cached) return { ...cached, stale: true, error: '未检测到存活的本地 Language Server' };
        return { ok: false, available: false, updatedAtMs: nowMs, stale: false, categories: [], error: '未检测到存活的本地 Language Server' };
      }

      const rpcOpts = { timeoutMs: options.timeoutMs || 5000, transport: options.transport };
      let res = null;
      let lastErr = null;
      for (const hub of hubs) {
        try {
          res = await callLsRpc(
            hub,
            'GetCascadeTrajectoryGeneratorMetadata',
            { cascadeId: convId, generatorMetadataOffset: 0, includeMessages: false },
            rpcOpts,
          );
          if (res) break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!res) throw lastErr || new Error('GetCascadeTrajectoryGeneratorMetadata failed');

      const parsed = parseContextBreakdown(res);
      const next = {
        ok: true,
        updatedAtMs: Date.now(),
        stale: false,
        error: null,
        ...parsed,
      };
      if (parsed.available || parsed.maxContextTokens) {
        breakdownCache.delete(convId);
        breakdownCache.set(convId, next);
        if (breakdownCache.size > MAX_BREAKDOWN_CACHE) {
          const oldest = breakdownCache.keys().next().value;
          if (oldest) breakdownCache.delete(oldest);
        }
      }
      return next;
    } catch (err) {
      if (cached) {
        return { ...cached, stale: true, error: err?.message || 'RPC 请求失败' };
      }
      return {
        ok: false,
        available: false,
        updatedAtMs: Date.now(),
        stale: false,
        categories: [],
        error: err?.message || 'RPC 请求失败',
      };
    } finally {
      breakdownInFlight.delete(convId);
    }
  })();

  breakdownInFlight.set(convId, p);
  return p;
}
