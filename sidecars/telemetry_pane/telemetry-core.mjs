/**
 * Pure transcript + hook parser for Context & Speed telemetry.
 * Kept free of sidecar_sdk imports so it can be unit-tested standalone.
 */

import { buildSessionDiagnostics } from './error-diagnostics.mjs';

export function parseJsonl(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') out.push(obj);
    } catch {
      // Skip a torn trailing line while transcript is mid-flush.
    }
  }
  return out;
}

export function unquoteArg(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

export function extractSkillFromPath(rawPath) {
  const clean = unquoteArg(rawPath);
  if (!clean) return '';
  const m = clean.match(/(?:^|[\\/])skills[\\/]([^\\/]+)[\\/]SKILL\.md$/i);
  return m ? m[1] : '';
}

const TOOL_KIND_PRIORITY = {
  mcp: 0,
  skill: 1,
  subagent: 2,
  tool: 3,
};

function recordToolItem(map, { key, label, kind, server = '', detail = '', tsMs = null }) {
  if (!key || !label) return;
  let item = map.get(key);
  if (!item) {
    item = {
      key,
      label,
      kind,
      server: server || '',
      count: 0,
      lastUsedMs: Number.isFinite(tsMs) ? tsMs : null,
      details: new Set(),
    };
    map.set(key, item);
  }
  item.count += 1;
  if (Number.isFinite(tsMs)) {
    item.lastUsedMs = item.lastUsedMs === null ? tsMs : Math.max(item.lastUsedMs, tsMs);
  }
  if (detail) item.details.add(detail);
}

function collectToolCalls(toolCalls, stepMs, map) {
  if (!Array.isArray(toolCalls) || !toolCalls.length) return;
  for (const tc of toolCalls) {
    const rawName = String(tc?.name || '').trim();
    if (!rawName) continue;
    const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};

    if (rawName === 'call_mcp_tool') {
      const server = unquoteArg(args.ServerName || args.serverName || '');
      const tool = unquoteArg(args.ToolName || args.toolName || '');
      const label = server && tool ? `${server}:${tool}` : (server || tool || 'call_mcp_tool');
      recordToolItem(map, {
        key: `mcp:${label}`,
        label,
        kind: 'mcp',
        server: server || 'unknown',
        tsMs: stepMs,
      });
      continue;
    }

    if (rawName.startsWith('mcp_')) {
      const rest = rawName.slice(4);
      const sep = rest.indexOf('_');
      const server = sep > 0 ? rest.slice(0, sep) : rest;
      const tool = sep > 0 ? rest.slice(sep + 1) : '';
      const label = tool ? `${server}:${tool}` : rest;
      recordToolItem(map, {
        key: `mcp:${label}`,
        label,
        kind: 'mcp',
        server: server || 'unknown',
        tsMs: stepMs,
      });
      continue;
    }

    if (rawName === 'invoke_subagent') {
      const typeName = unquoteArg(args.TypeName || args.typeName || '');
      const role = unquoteArg(args.Role || args.role || '');
      const label = typeName ? `sub:${typeName}` : 'subagent';
      recordToolItem(map, {
        key: `sub:${typeName || 'subagent'}`,
        label,
        kind: 'subagent',
        detail: role || typeName,
        tsMs: stepMs,
      });
      continue;
    }

    const actionDetail = rawName === 'swarm' ? unquoteArg(args.action || '') : '';
    recordToolItem(map, {
      key: `tool:${rawName}`,
      label: rawName,
      kind: 'tool',
      detail: actionDetail,
      tsMs: stepMs,
    });

    if (rawName === 'read_file' || rawName === 'view_file') {
      const skillName = extractSkillFromPath(args.Path || args.AbsolutePath || args.TargetFile || '');
      if (skillName) {
        recordToolItem(map, {
          key: `skill:${skillName}`,
          label: skillName,
          kind: 'skill',
          detail: unquoteArg(args.Path || args.AbsolutePath || args.TargetFile || ''),
          tsMs: stepMs,
        });
      }
    }
  }
}

function finalizeToolList(map) {
  return [...map.values()]
    .map((item) => ({
      key: item.key,
      label: item.label,
      kind: item.kind,
      server: item.server,
      count: item.count,
      lastUsedMs: item.lastUsedMs,
      details: [...item.details],
    }))
    .sort((a, b) => {
      const pa = TOOL_KIND_PRIORITY[a.kind] ?? 9;
      const pb = TOOL_KIND_PRIORITY[b.kind] ?? 9;
      if (pa !== pb) return pa - pb;
      if (b.count !== a.count) return b.count - a.count;
      return a.label.localeCompare(b.label);
    });
}

export function extractPromptPreview(rawContent, maxLen = 34) {
  const text = String(rawContent || '');
  const m = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  const cleaned = m
    ? m[1]
    : text
        .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, ' ')
        .replace(/<[^>]+>/g, ' ');
  const body = cleaned.replace(/\s+/g, ' ').trim();
  if (!body) return '';
  return body.length > maxLen ? `${body.slice(0, maxLen)}…` : body;
}

export function computeQuotaUnits({ uncachedInputTokens = 0, cacheReadTokens = 0, outputTokens = 0 } = {}) {
  return Math.round(
    Math.max(0, uncachedInputTokens) +
    Math.max(0, cacheReadTokens) * 0.1 +
    Math.max(0, outputTokens) * 4
  );
}

export function inferContextLimit(modelName, peakContext = 0) {
  const m = String(modelName || '').toLowerCase();
  if (!m || m === 'auto') return { limit: 1_000_000, inferredFrom: 'default-1m' };
  if (/gemini[-_\s]?4|neon|carbon|argon|hydrogen/.test(m)) {
    return peakContext > 520_000
      ? { limit: 1_000_000, inferredFrom: 'gemini4-1m' }
      : { limit: 512_000, inferredFrom: 'gemini4-512k' };
  }
  if (/gemini/.test(m)) return { limit: 1_000_000, inferredFrom: 'gemini-1m' };
  if (/claude.*1m|1m/.test(m)) return { limit: 1_000_000, inferredFrom: 'claude-1m' };
  // Newer Claude 4.6+/5.x models (e.g. claude-opus-5-5-high) or sessions exceeding 205k use 1M context.
  if (/claude/.test(m)) {
    if (/(opus|sonnet).*(4-[6-9]|[5-9])/.test(m) || peakContext > 205_000) {
      return { limit: 1_000_000, inferredFrom: 'claude-1m' };
    }
    return { limit: 200_000, inferredFrom: 'claude-200k' };
  }
  if (/gpt|oss|o1|o3|o4/.test(m)) {
    if (peakContext > 135_000) {
      return { limit: 400_000, inferredFrom: 'gpt-400k' };
    }
    return { limit: 128_000, inferredFrom: 'gpt-128k' };
  }
  return { limit: 1_000_000, inferredFrom: 'default-1m' };
}

function parseMs(iso) {
  if (!iso) return NaN;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : NaN;
}

/**
 * Pair PreInvocation/Stop hook events into completed invocation spans
 * so final-turn steps (without a following tool step) get ms-level timing.
 */
function buildHookSpans(hooks) {
  const spans = [];
  const preEvents = [];
  const hookStopIssues = [];
  let openPre = null;
  let latestModel = '';
  for (const h of hooks) {
    if (h.modelName) latestModel = String(h.modelName);
    if (h.event === 'PreInvocation' && Number.isFinite(h.ts)) {
      openPre = h;
      preEvents.push({
        ts: h.ts,
        modelName: h.modelName ? String(h.modelName) : latestModel,
        initialNumSteps: Number.isFinite(h.initialNumSteps) ? h.initialNumSteps : null,
      });
    } else if (h.event === 'Stop' && Number.isFinite(h.ts)) {
      const termReason = h.terminationReason ? String(h.terminationReason) : '';
      const stopErr = h.error ? String(h.error) : '';
      const isNormalStop =
        !stopErr &&
        (termReason === '' ||
          termReason === 'NO_TOOL_CALL' ||
          termReason === 'USER_CANCELED' ||
          termReason === 'TERMINAL_STEP_TYPE' ||
          termReason === 'INJECTED_RESPONSE');

      if (!isNormalStop) {
        hookStopIssues.push({
          tsMs: h.ts,
          preTsMs: openPre?.ts ?? null,
          stepIndex: Number.isFinite(openPre?.initialNumSteps) ? openPre.initialNumSteps : null,
          modelName: (h.modelName ? String(h.modelName) : '') || openPre?.modelName || latestModel || '',
          terminationReason: termReason || 'ERROR',
          error: stopErr,
        });
      }

      if (openPre && termReason !== 'ERROR') {
        spans.push({
          preTs: openPre.ts,
          stopTs: h.ts,
          durationMs: Math.max(100, h.ts - openPre.ts),
          modelName: openPre.modelName || latestModel,
          initialNumSteps: openPre.initialNumSteps,
          used: false,
        });
      }
      openPre = null;
    }
  }
  return { spans, preEvents, openPre, latestModel, hookStopIssues };
}

export function isOpenHookActive(hookText, minTs = 0, execState = null) {
  const { openPre } = buildHookSpans(parseJsonl(hookText));
  if (!openPre || !Number.isFinite(openPre.ts)) return false;
  if (Number.isFinite(minTs) && minTs > 0 && openPre.ts < minTs) return false;
  const term = checkOpenPreTerminated(openPre, [], execState);
  return !term.terminated;
}

function matchStopSpan(step, spans) {
  const stepSecMs = parseMs(step.createdAt);
  if (!Number.isFinite(stepSecMs)) return null;
  // Find the unused PreInvocation->Stop span closest to step's creation window.
  let best = null;
  let bestDist = Infinity;
  for (const sp of spans) {
    if (sp.used) continue;
    // PreInvocation fires right around step creation (allow +/- 5s clock/flush slack).
    if (sp.stopTs < stepSecMs - 2000) continue;
    if (sp.preTs > stepSecMs + 5000) continue;
    const dist = Math.abs(sp.preTs - stepSecMs);
    if (dist < bestDist) {
      bestDist = dist;
      best = sp;
    }
  }
  if (best) best.used = true;
  return best;
}

function findTurnModel(preEvents, startMs, endMs) {
  if (!preEvents.length || !Number.isFinite(startMs)) return '';
  const hi = Number.isFinite(endMs) ? endMs + 5000 : startMs + 60000;
  let matchedModel = '';
  for (const ev of preEvents) {
    if (ev.ts >= startMs - 5000 && ev.ts <= hi && ev.modelName) {
      matchedModel = ev.modelName;
    }
  }
  return matchedModel;
}

const DEFAULT_STALL_THRESHOLD_MS = 3 * 60 * 1000;
export const MAX_ACTIVE_IDLE_MS = 30 * 60 * 1000;

function readProtoVarint(buf, offset) {
  let val = 0;
  let mul = 1;
  let pos = offset;
  while (pos < buf.length && pos - offset < 10) {
    const b = buf[pos++];
    val += (b & 0x7f) * mul;
    if ((b & 0x80) === 0) return [val, pos];
    mul *= 128;
  }
  return [NaN, buf.length];
}

/**
 * Decode leading protobuf fields of Antigravity's executor_metadata row.
 * Field 1 is termination status (2=USER_CANCELED, 1=ERROR, 4=NO_TOOL_CALL);
 * Field 3 is the highest step index reached (omitted in proto3 when 0).
 */
export function parseExecMetadataHeader(bytes) {
  if (!bytes || !bytes.length) return null;
  const buf = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  const fields = {};
  let pos = 0;
  const limit = Math.min(buf.length, 64);
  while (pos < limit) {
    const [tag, o1] = readProtoVarint(buf, pos);
    if (!Number.isFinite(tag) || tag <= 0 || o1 <= pos) break;
    const fieldNum = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 0) {
      const [val, o2] = readProtoVarint(buf, o1);
      if (!Number.isFinite(val)) break;
      fields[fieldNum] = val;
      pos = o2;
    } else if (wireType === 2) {
      const [len, o2] = readProtoVarint(buf, o1);
      if (!Number.isFinite(len) || len < 0) break;
      pos = o2 + len;
    } else {
      break;
    }
  }
  const hasHeader = Number.isFinite(fields[1]);
  if (!hasHeader && !Number.isFinite(fields[3])) return null;
  return {
    lastExecStatus: hasHeader ? fields[1] : null,
    lastExecInvocations: Number.isFinite(fields[2]) ? fields[2] : 0,
    lastExecMaxStep: Number.isFinite(fields[3]) ? fields[3] : 0,
  };
}

function checkOpenPreTerminated(openPre, steps, execState) {
  if (!execState || typeof execState !== 'object') {
    return { terminated: false, reason: null };
  }
  const latestStepIdx = steps.length ? steps[steps.length - 1].stepIndex : null;
  const preMinStep = Number.isFinite(openPre.initialNumSteps)
    ? Math.max(0, openPre.initialNumSteps - 1)
    : latestStepIdx;
  const tailStepIdx = Number.isFinite(execState.tailStepIdx) ? execState.tailStepIdx : null;
  const tailStatus = execState.tailStepStatus;

  if (tailStatus === 2 && preMinStep !== null && tailStepIdx !== null && tailStepIdx >= preMinStep) {
    return { terminated: false, reason: null };
  }
  if (tailStatus === 6 && preMinStep !== null && tailStepIdx !== null && tailStepIdx >= preMinStep) {
    return { terminated: true, reason: 'user_canceled' };
  }

  const hasExecRow = Number.isFinite(execState.lastExecIdx) && execState.lastExecIdx >= 0;
  const execMaxStep = Number.isFinite(execState.lastExecMaxStep) ? execState.lastExecMaxStep : null;
  const freshForOpenPre = !Number.isFinite(execState.dbMtimeMs) || execState.dbMtimeMs >= openPre.ts - 500;
  if (
    tailStatus !== 2 &&
    hasExecRow &&
    preMinStep !== null &&
    execMaxStep !== null &&
    execMaxStep >= preMinStep &&
    (tailStepIdx === null || tailStepIdx <= execMaxStep) &&
    freshForOpenPre
  ) {
    return {
      terminated: true,
      reason: execState.lastExecStatus === 2 ? 'user_canceled' : 'db_stopped',
    };
  }
  return { terminated: false, reason: null };
}

function formatShortToolTarget(tc) {
  const rawName = String(tc?.name || '').trim();
  if (!rawName) return '';
  const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
  if (rawName === 'call_mcp_tool') {
    const server = unquoteArg(args.ServerName || args.serverName || '');
    const tool = unquoteArg(args.ToolName || args.toolName || '');
    return server && tool ? `${server}:${tool}` : (server || rawName);
  }
  if (rawName === 'invoke_subagent') {
    const t = unquoteArg(args.TypeName || args.typeName || '');
    return t ? `sub:${t}` : rawName;
  }
  return rawName;
}

export function computeTelemetry(transcriptText, hookText = '', nowMs = Date.now(), execState = null) {
  const rawSteps = parseJsonl(transcriptText);
  const rawHooks = parseJsonl(hookText);
  const { spans, preEvents, openPre, latestModel, hookStopIssues } = buildHookSpans(rawHooks);

  const steps = rawSteps.map((s, idx) => ({
    idx,
    stepIndex: Number.isFinite(s.step_index) ? s.step_index : idx,
    type: String(s.type || ''),
    source: String(s.source || ''),
    status: String(s.status || ''),
    error: s.error ? String(s.error) : '',
    createdAt: String(s.created_at || ''),
    createdAtMs: parseMs(s.created_at),
    content: s.content,
    inputTokens: Number.isFinite(s.input_tokens) ? s.input_tokens : 0,
    cacheReadTokens: Number.isFinite(s.cache_read_tokens) ? s.cache_read_tokens : 0,
    outputTokens: Number.isFinite(s.output_tokens) ? s.output_tokens : 0,
    hasTokenFields:
      Number.isFinite(s.input_tokens) ||
      Number.isFinite(s.cache_read_tokens) ||
      Number.isFinite(s.output_tokens),
    toolCalls: Array.isArray(s.tool_calls) ? s.tool_calls : [],
    toolCount: Array.isArray(s.tool_calls) ? s.tool_calls.length : 0,
  }));

  const plannerSteps = [];
  const rawTurns = [];
  const sessionToolsMap = new Map();
  let currentTurn = null;
  let totalOutputTokens = 0;
  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let peakContext = 0;
  let timedOutputTokens = 0;
  let timedDurationMs = 0;

  const ensureTurn = (stepIndex, createdAt, createdAtMs, prompt = '', isUserTurn = false) => {
    const t = {
      rawIndex: rawTurns.length + 1,
      startStepIndex: stepIndex,
      maxStepIndex: Number.isFinite(stepIndex) ? stepIndex : null,
      createdAt: createdAt || '',
      startAtMs: Number.isFinite(createdAtMs) ? createdAtMs : null,
      maxStepEndMs: Number.isFinite(createdAtMs) ? createdAtMs : null,
      prompt: prompt || '',
      isUserTurn,
      modelName: '',
      steps: [],
      issues: [],
      toolsMap: new Map(),
      pendingToolCount: 0,
      lastPlannerToolNames: [],
      plannerSteps: 0,
      compactionCount: 0,
      compactionInputTokens: 0,
      compactionCacheTokens: 0,
      compactionOutputTokens: 0,
      toolCallCount: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      firstContext: null,
      lastContext: null,
      peakContext: 0,
      timedOutputTokens: 0,
      timedDurationMs: 0,
    };
    rawTurns.push(t);
    currentTurn = t;
    return t;
  };

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];

    if (st.type === 'USER_INPUT') {
      const prompt = extractPromptPreview(st.content);
      // Merge duplicate USER_INPUT entries sharing step_index so retried prompts don't split turns.
      if (currentTurn && currentTurn.isUserTurn && currentTurn.startStepIndex === st.stepIndex && currentTurn.steps.length === 0 && currentTurn.compactionCount === 0) {
        currentTurn.createdAt = st.createdAt || currentTurn.createdAt;
        if (Number.isFinite(st.createdAtMs)) {
          currentTurn.startAtMs = st.createdAtMs;
          currentTurn.maxStepEndMs = st.createdAtMs;
        }
        if (prompt) currentTurn.prompt = prompt;
      } else {
        ensureTurn(st.stepIndex, st.createdAt, st.createdAtMs, prompt, true);
      }
      continue;
    }

    const turn = currentTurn || ensureTurn(st.stepIndex, st.createdAt, st.createdAtMs, '', false);
    if (Number.isFinite(st.stepIndex)) {
      turn.maxStepIndex = turn.maxStepIndex === null ? st.stepIndex : Math.max(turn.maxStepIndex, st.stepIndex);
    }
    if (Number.isFinite(st.createdAtMs)) {
      if (turn.startAtMs === null) turn.startAtMs = st.createdAtMs;
      turn.maxStepEndMs = turn.maxStepEndMs === null ? st.createdAtMs : Math.max(turn.maxStepEndMs, st.createdAtMs);
    }
    turn.toolCallCount += st.toolCount;
    if (st.toolCalls.length > 0) {
      collectToolCalls(st.toolCalls, st.createdAtMs, turn.toolsMap);
      collectToolCalls(st.toolCalls, st.createdAtMs, sessionToolsMap);
    }

    if (st.type === 'PLANNER_RESPONSE' && st.status === 'DONE') {
      if (st.toolCount > 0) {
        turn.pendingToolCount = st.toolCount;
        turn.lastPlannerToolNames = st.toolCalls.map(formatShortToolTarget).filter(Boolean);
      } else {
        turn.pendingToolCount = 0;
        turn.lastPlannerToolNames = [];
      }
    } else if (st.type === 'GENERIC' && (st.status === 'DONE' || st.status === 'ERROR') && turn.pendingToolCount > 0) {
      turn.pendingToolCount = Math.max(0, turn.pendingToolCount - 1);
      if (turn.pendingToolCount === 0) turn.lastPlannerToolNames = [];
    }

    if (st.type === 'CHECKPOINT' && st.hasTokenFields) {
      turn.compactionCount += 1;
      turn.compactionInputTokens += st.inputTokens;
      turn.compactionCacheTokens += st.cacheReadTokens;
      turn.compactionOutputTokens += st.outputTokens;
      continue;
    }

    if (st.type !== 'PLANNER_RESPONSE' || st.status !== 'DONE' || !st.hasTokenFields) {
      continue;
    }

    const totalContext = st.inputTokens + st.cacheReadTokens;
    const cacheHitRatio = totalContext > 0 ? st.cacheReadTokens / totalContext : 0;
    totalOutputTokens += st.outputTokens;
    totalUncachedInput += st.inputTokens;
    totalCacheRead += st.cacheReadTokens;
    if (totalContext > peakContext) peakContext = totalContext;

    // Determine step duration without ever including user idle time.
    let durationMs = null;
    let timingKind = 'none';
    let matchedStopTs = null;

    const next = steps[i + 1];
    if (st.toolCount > 0 && next && next.type === 'GENERIC' && Number.isFinite(st.createdAtMs) && Number.isFinite(next.createdAtMs)) {
      const gap = next.createdAtMs - st.createdAtMs;
      if (gap >= 1000) {
        durationMs = gap;
        timingKind = 'step-1s';
      }
    }

    // If no tool step followed (or <1s integer gap), check if a PreInvocation->Stop hook span captures this step.
    if (durationMs === null && st.toolCount === 0) {
      const matched = matchStopSpan(st, spans);
      if (matched) {
        durationMs = matched.durationMs;
        timingKind = 'hook-ms';
        matchedStopTs = matched.stopTs;
        if (matched.modelName) turn.modelName = matched.modelName;
        if (Number.isFinite(matched.stopTs)) {
          turn.maxStepEndMs = turn.maxStepEndMs === null ? matched.stopTs : Math.max(turn.maxStepEndMs, matched.stopTs);
        }
      }
    }

    let tokPerSec = null;
    if (durationMs !== null && durationMs > 0 && st.outputTokens > 0) {
      tokPerSec = st.outputTokens / (durationMs / 1000);
      timedOutputTokens += st.outputTokens;
      timedDurationMs += durationMs;
      turn.timedOutputTokens += st.outputTokens;
      turn.timedDurationMs += durationMs;
    }

    const stepRecord = {
      stepIndex: st.stepIndex,
      createdAt: st.createdAt,
      createdAtMs: st.createdAtMs,
      completedAtMs: matchedStopTs ?? st.createdAtMs,
      inputTokens: st.inputTokens,
      cacheReadTokens: st.cacheReadTokens,
      totalContext,
      cacheHitRatio,
      outputTokens: st.outputTokens,
      toolCount: st.toolCount,
      durationMs,
      tokPerSec,
      timingKind,
    };
    plannerSteps.push(stepRecord);
    turn.steps.push(stepRecord);
    turn.plannerSteps += 1;
    turn.uncachedInputTokens += st.inputTokens;
    turn.cacheReadTokens += st.cacheReadTokens;
    turn.outputTokens += st.outputTokens;
    if (turn.firstContext === null) turn.firstContext = totalContext;
    turn.lastContext = totalContext;
    if (totalContext > turn.peakContext) turn.peakContext = totalContext;
  }

  const latest = plannerSteps.length ? plannerSteps[plannerSteps.length - 1] : null;
  const latestTimed = [...plannerSteps].reverse().find((s) => s.tokPerSec !== null) || null;
  const avgTokPerSec = timedDurationMs > 0 ? timedOutputTokens / (timedDurationMs / 1000) : null;

  // Detect active in-flight generation from an unmatched PreInvocation hook.
  let activeRequest = null;
  if (openPre && Number.isFinite(openPre.ts)) {
    const lastStep = steps.length ? steps[steps.length - 1] : null;
    const latestStepSec = lastStep && Number.isFinite(lastStep.createdAtMs)
      ? lastStep.createdAtMs
      : 0;
    // Count retry errors and find last non-error progress step since openPre.
    let retryErrorCount = 0;
    let lastHealthyStepMs = 0;
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const s = steps[i];
      if (!Number.isFinite(s.createdAtMs)) continue;
      if (s.createdAtMs < openPre.ts - 2000) break;
      if (s.type === 'ERROR_MESSAGE') {
        retryErrorCount += 1;
      } else if (s.createdAtMs > lastHealthyStepMs) {
        lastHealthyStepMs = s.createdAtMs;
      }
    }

    const hasLaterFinalReply = Boolean(
      latest &&
      latest.toolCount === 0 &&
      Number.isFinite(latest.createdAtMs) &&
      latest.createdAtMs > openPre.ts + 5000
    );
    const preTerm = checkOpenPreTerminated(openPre, steps, execState);
    const quietSinceMs = Math.max(openPre.ts, lastHealthyStepMs);
    const lastActivityMs = Math.max(openPre.ts, latestStepSec);
    const ageMs = nowMs - openPre.ts;
    const idleMs = nowMs - lastActivityMs;
    const abandonedAfterFinal = hasLaterFinalReply && (nowMs - latest.createdAtMs > 15_000);
    if (!preTerm.terminated && ageMs >= 0 && idleMs < MAX_ACTIVE_IDLE_MS && !abandonedAfterFinal) {
      const activeTurn = rawTurns.length ? rawTurns[rawTurns.length - 1] : null;
      const waitingKind = activeTurn && activeTurn.pendingToolCount > 0 ? 'tool' : 'model';
      const waitingTarget = waitingKind === 'tool'
        ? (activeTurn.lastPlannerToolNames || []).slice(0, 2).join(', ')
        : (openPre.modelName || latestModel || '');
      activeRequest = {
        startedAtMs: openPre.ts,
        elapsedMs: ageMs,
        quietSinceMs,
        quietMs: Math.max(0, nowMs - quietSinceMs),
        lastActivityMs,
        expiresAtMs: lastActivityMs + MAX_ACTIVE_IDLE_MS,
        stallThresholdMs: DEFAULT_STALL_THRESHOLD_MS,
        retryErrorCount,
        waitingKind,
        waitingTarget,
        modelName: openPre.modelName || latestModel,
      };
    }
  }

  // Ensure an initial turn container exists if an error happened before any transcript step flushed.
  if (
    rawTurns.length === 0 &&
    ((execState?.dbErrors?.length || 0) > 0 || hookStopIssues.length > 0 || Boolean(execState?.execFallbackError))
  ) {
    ensureTurn(0, '', NaN, '当前轮次请求', true);
  }

  const diag = buildSessionDiagnostics({
    rawTurns,
    steps,
    dbErrors: execState?.dbErrors || [],
    execFallbackError: execState?.execFallbackError || null,
    hookStopIssues,
    openPre,
    execState,
    isSessionActive: Boolean(activeRequest),
  });

  if (activeRequest) {
    if (diag.inFlightRetryCount > activeRequest.retryErrorCount) {
      activeRequest.retryErrorCount = diag.inFlightRetryCount;
    }
    if (diag.activeRetryIssue) {
      activeRequest.retryBadge = diag.activeRetryIssue.badge;
      activeRequest.retryTitle = diag.activeRetryIssue.title;
    }
  }

function buildWaitingState({ steps, execState, hasActiveRequest, nowMs = Date.now() }) {
  if (hasActiveRequest || !execState || typeof execState !== 'object') return null;

  let lastRestartMs = 0;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i];
    if (s.type === 'SYSTEM_MESSAGE' && typeof s.content === 'string' && /stopped due to server restart/i.test(s.content)) {
      if (Number.isFinite(s.createdAtMs)) lastRestartMs = s.createdAtMs;
      break;
    }
  }
  const serverFloor = Number.isFinite(execState.serverStartMs) && execState.serverStartMs > 0
    ? execState.serverStartMs - 5000
    : 0;
  const validSinceMs = Math.max(serverFloor, lastRestartMs);

  const runningSet = new Set(Array.isArray(execState.runningStepIds) ? execState.runningStepIds : []);
  const subMetaById = new Map();
  const subBySpawnStep = new Map();
  for (const sub of Array.isArray(execState.subagents) ? execState.subagents : []) {
    if (!sub?.id) continue;
    subMetaById.set(sub.id, sub);
    if (Number.isFinite(sub.spawnStepIndex)) {
      const list = subBySpawnStep.get(sub.spawnStepIndex) || [];
      list.push(sub);
      subBySpawnStep.set(sub.spawnStepIndex, list);
    }
  }
  const stepMsByIndex = new Map();
  for (const st of steps) {
    if (Number.isFinite(st.stepIndex) && Number.isFinite(st.createdAtMs)) {
      stepMsByIndex.set(st.stepIndex, st.createdAtMs);
    }
  }

  const finishedTaskIds = new Set();
  for (const s of steps) {
    if (s.type === 'SYSTEM_MESSAGE' && typeof s.content === 'string') {
      const m = s.content.match(/Task id "[^"]*?\/(task-\d+)"\s+(?:finished|was canceled|stopped)/i);
      if (m) finishedTaskIds.add(m[1]);
    }
  }

  const items = [];
  const recentPlannerTools = [];
  const pendingSubs = new Map();
  const settledSubIds = new Set();
  let lastSwarmToolMs = 0;
  let sawSwarmWaitInTurn = false;

  for (const st of steps) {
    const stepMs = Number.isFinite(st.createdAtMs) ? st.createdAtMs : 0;
    if (st.type === 'USER_INPUT') {
      recentPlannerTools.length = 0;
      sawSwarmWaitInTurn = false;
      continue;
    }

    if (st.type === 'PLANNER_RESPONSE' && st.toolCount > 0) {
      for (const tc of st.toolCalls) {
        const name = String(tc?.name || '').trim();
        recentPlannerTools.push({ name, args: tc?.args || {}, stepIndex: st.stepIndex });
        if (recentPlannerTools.length > 16) recentPlannerTools.shift();

        if (stepMs >= validSinceMs) {
          if (name === 'invoke_subagent') {
            // Antigravity stamps spawnStepIndex on the post-planner tool-result GENERIC step(s) (or same batch).
            for (let k = st.stepIndex; k <= st.stepIndex + st.toolCalls.length; k += 1) {
              for (const sub of subBySpawnStep.get(k) || []) {
                if (sub.isSwarmMember) continue;
                settledSubIds.delete(sub.id);
                pendingSubs.set(sub.id, {
                  id: sub.id,
                  role: sub.role || unquoteArg(tc?.args?.Role || tc?.args?.typeName || '') || '子代理',
                  sinceMs: stepMs,
                });
              }
            }
          } else if (name === 'send_message') {
            const recip = unquoteArg(tc?.args?.Recipient || tc?.args?.recipient || '');
            const sub = recip ? subMetaById.get(recip) : null;
            if (sub && !sub.isSwarmMember) {
              settledSubIds.delete(sub.id);
              pendingSubs.set(sub.id, {
                id: sub.id,
                role: sub.role || '子代理',
                sinceMs: stepMs,
              });
            }
          } else if (name === 'swarm_wait' || name === 'swarm') {
            lastSwarmToolMs = Math.max(lastSwarmToolMs, stepMs);
            if (name === 'swarm_wait') sawSwarmWaitInTurn = true;
          }
        }
      }
      continue;
    }

    if (st.type === 'SYSTEM_MESSAGE' && typeof st.content === 'string') {
      if (/stopped due to server restart/i.test(st.content)) {
        pendingSubs.clear();
        settledSubIds.clear();
        sawSwarmWaitInTurn = false;
      } else {
        const senderMatch = st.content.match(/sender=([0-9a-f-]{8,})\b/i);
        if (senderMatch) {
          pendingSubs.delete(senderMatch[1]);
          settledSubIds.add(senderMatch[1]);
        }
        const boardWake = st.content.match(/sender=swarm/i);
        if (boardWake) sawSwarmWaitInTurn = false;
      }
      continue;
    }

    if (st.type === 'GENERIC' && runningSet.has(st.stepIndex)) {
      if (stepMs > 0 && stepMs < validSinceMs) continue;
      const content = String(st.content || '');
      const idMatch = content.match(/task id:\s*[^\s/]+\/(task-\d+)/i);
      const taskId = idMatch ? idMatch[1] : `task-${st.stepIndex}`;
      if (finishedTaskIds.has(taskId)) continue;
      const descLine = (content.match(/Task Description:\s*([^\r\n]+)/) || [])[1]?.trim() || '';

      let matchedTc = null;
      if (/^Timer:\s*/i.test(descLine) || /^Cron:\s*/i.test(descLine)) {
        matchedTc = [...recentPlannerTools].reverse().find((x) => x.name === 'schedule') || null;
      } else {
        matchedTc = [...recentPlannerTools].reverse().find((x) => {
          if (x.name !== 'run_command' && x.name !== 'run_workflow') return false;
          const cmdText = unquoteArg(x.args?.CommandLine || x.args?.Description || '');
          return cmdText && descLine && (descLine.startsWith(cmdText.slice(0, 24)) || cmdText.startsWith(descLine.slice(0, 24)));
        }) || [...recentPlannerTools].reverse().find((x) => x.name === 'run_command' || x.name === 'run_workflow') || null;
      }

      const isDaemon = String(matchedTc?.args?.IsDaemon || matchedTc?.args?.isDaemon || '').toLowerCase() === 'true';
      if (isDaemon) continue;

      let kind = 'command';
      let label = '';
      if (/^Timer:\s*([^,]+),\s*Prompt:\s*(.+)/i.test(descLine)) {
        kind = 'timer';
        const tm = descLine.match(/^Timer:\s*([^,]+),\s*Prompt:\s*(.+)/i);
        const promptHint = tm[2].trim();
        label = `定时 ${tm[1].trim()}${promptHint ? ` · ${promptHint.slice(0, 36)}` : ''}`;
      } else if (/^Cron:\s*/i.test(descLine)) {
        kind = 'timer';
        label = `定时 ${descLine.slice(0, 42)}`;
      } else if (matchedTc?.name === 'run_workflow') {
        kind = 'workflow';
        label = unquoteArg(matchedTc.args?.Description || '') || descLine.slice(0, 44) || taskId;
      } else {
        label = unquoteArg(matchedTc?.args?.toolSummary || matchedTc?.args?.Description || '') || descLine.slice(0, 44) || taskId;
      }
      if (label.length > 52) label = `${label.slice(0, 52)}…`;

      items.push({
        kind,
        id: taskId,
        label,
        sinceMs: stepMs || nowMs,
      });
    }
  }

  for (const sub of Array.isArray(execState.subagents) ? execState.subagents : []) {
    if (!sub?.id || sub.state !== 'SUBAGENT_STATE_ALIVE' || !sub.isRunning || sub.isSwarmMember) continue;
    if (settledSubIds.has(sub.id) || pendingSubs.has(sub.id)) continue;
    const spawnMs = Number.isFinite(sub.spawnStepIndex) ? (stepMsByIndex.get(sub.spawnStepIndex) ?? nowMs) : nowMs;
    if (spawnMs >= validSinceMs) {
      pendingSubs.set(sub.id, {
        id: sub.id,
        role: sub.role || sub.typeName || '子代理',
        sinceMs: spawnMs,
      });
    }
  }

  for (const sub of pendingSubs.values()) {
    const meta = subMetaById.get(sub.id);
    if (meta && meta.state === 'SUBAGENT_STATE_ALIVE' && meta.isRunning) {
      items.push({
        kind: 'subagent',
        id: sub.id.slice(0, 8),
        label: `子代理: ${sub.role}`,
        sinceMs: sub.sinceMs || nowMs,
      });
    }
  }

  const swarmWorkers = Array.isArray(execState.activeSwarmWorkers) ? execState.activeSwarmWorkers : [];
  if (swarmWorkers.length > 0 && (sawSwarmWaitInTurn || lastSwarmToolMs >= validSinceMs)) {
    const names = swarmWorkers.map((w) => w.name || w.role).filter(Boolean).slice(0, 3).join(', ');
    const earliestWorkerMs = Math.min(
      ...swarmWorkers.map((w) => (Number.isFinite(w.sinceMs) ? w.sinceMs : (lastSwarmToolMs || nowMs))),
    );
    items.push({
      kind: 'swarm',
      id: 'swarm',
      label: `Swarm (${swarmWorkers.length}个成员${names ? `: ${names}` : ''})`,
      sinceMs: earliestWorkerMs,
    });
  }

  if (!items.length) return null;
  const sinceMs = Math.min(...items.map((x) => x.sinceMs));
  return {
    count: items.length,
    sinceMs,
    primaryKind: items[0].kind,
    items,
  };
}

  const nonEmptyTurns = [];
  for (let i = 0; i < rawTurns.length; i++) {
    const t = rawTurns[i];
    const isLastRaw = i === rawTurns.length - 1;
    const isActive = Boolean(activeRequest && isLastRaw);
    const hasIssues = Array.isArray(t.issues) && t.issues.length > 0;
    if (t.plannerSteps === 0 && t.compactionCount === 0 && !hasIssues && !isActive) continue;
    nonEmptyTurns.push({ t, isActive, isLastRaw });
  }

  let totalQuotaUnits = 0;
  let totalTurnDurationMs = 0;
  let totalSessionNetTokens = 0;
  let totalSessionAllTokens = 0;

  const builtTurns = nonEmptyTurns.map(({ t, isActive, isLastRaw }, idx) => {
    const turnNum = idx + 1;
    const turnsAgo = nonEmptyTurns.length - 1 - idx;
    const startAtMs = t.startAtMs;
    const endAtMs = isActive ? nowMs : t.maxStepEndMs;
    let durationMs = null;
    if (startAtMs !== null && endAtMs !== null && endAtMs >= startAtMs) {
      durationMs = Math.max(endAtMs - startAtMs, t.timedDurationMs || 0);
    } else if (t.timedDurationMs > 0) {
      durationMs = t.timedDurationMs;
    }
    if (!isActive && Number.isFinite(durationMs) && durationMs > 0) {
      totalTurnDurationMs += durationMs;
    } else if (isActive && activeRequest && Number.isFinite(durationMs) && durationMs > 0) {
      totalTurnDurationMs += durationMs;
    }

    const turnInputTotal = t.uncachedInputTokens + t.cacheReadTokens;
    const cacheHitRatio = turnInputTotal > 0 ? t.cacheReadTokens / turnInputTotal : 0;
    const netTokens = t.uncachedInputTokens + t.outputTokens;
    const compactionTokens = t.compactionInputTokens + t.compactionCacheTokens + t.compactionOutputTokens;
    const totalCallTokens = t.uncachedInputTokens + t.cacheReadTokens + t.outputTokens + compactionTokens;

    const quotaUnits = computeQuotaUnits({
      uncachedInputTokens: t.uncachedInputTokens + t.compactionInputTokens,
      cacheReadTokens: t.cacheReadTokens + t.compactionCacheTokens,
      outputTokens: t.outputTokens + t.compactionOutputTokens,
    });
    totalQuotaUnits += quotaUnits;
    totalSessionNetTokens += netTokens + t.compactionInputTokens + t.compactionOutputTokens;
    totalSessionAllTokens += totalCallTokens;

    const turnModel = (isActive && activeRequest?.modelName)
      ? activeRequest.modelName
      : (t.modelName || findTurnModel(preEvents, startAtMs, endAtMs));

    let endedReason = null;
    if (!isActive && isLastRaw && execState && typeof execState === 'object') {
      const turnMaxStep = Number.isFinite(t.maxStepIndex) ? t.maxStepIndex : t.startStepIndex;
      const tailIdx = Number.isFinite(execState.tailStepIdx) ? execState.tailStepIdx : null;
      const execMax = Number.isFinite(execState.lastExecMaxStep) ? execState.lastExecMaxStep : null;
      const stepCanceled = execState.tailStepStatus === 6 && tailIdx !== null && tailIdx >= t.startStepIndex;
      const execCanceled = (
        execState.lastExecStatus === 2 &&
        execState.tailStepStatus !== 2 &&
        execMax !== null &&
        execMax >= turnMaxStep &&
        (tailIdx === null || tailIdx <= execMax)
      );
      if (stepCanceled || execCanceled) endedReason = 'user_canceled';
    }
    const turnIssues = (t.issues || []).map((iss) => {
      iss.turnNum = turnNum;
      return iss;
    });
    if (!endedReason && !isActive) {
      if (turnIssues.some((x) => x.isTerminal && !x.resolved)) {
        endedReason = 'error_halted';
      } else if (turnIssues.some((x) => x.isTerminal && x.resolved)) {
        endedReason = 'error_recovered';
      }
    }

    return {
      turnNum,
      turnsAgo,
      prompt: t.prompt,
      isUserTurn: t.isUserTurn,
      isActive,
      endedReason,
      modelName: turnModel,
      startAtMs,
      endAtMs: isActive ? null : endAtMs,
      durationMs,
      plannerSteps: t.plannerSteps,
      compactionCount: t.compactionCount,
      compactionTokens,
      compactionOutputTokens: t.compactionOutputTokens,
      toolCallCount: t.toolCallCount,
      uncachedInputTokens: t.uncachedInputTokens,
      cacheReadTokens: t.cacheReadTokens,
      outputTokens: t.outputTokens,
      netTokens,
      totalCallTokens,
      cacheHitRatio,
      firstContext: t.firstContext,
      lastContext: t.lastContext,
      peakContext: t.peakContext,
      contextDelta: (t.firstContext !== null && t.lastContext !== null) ? (t.lastContext - t.firstContext) : null,
      avgTokPerSec: t.timedDurationMs > 0 ? t.timedOutputTokens / (t.timedDurationMs / 1000) : null,
      quotaUnits,
      quotaSharePct: 0,
      tools: finalizeToolList(t.toolsMap),
      issues: turnIssues.slice().reverse(),
      steps: t.steps.slice().reverse(),
    };
  });

  for (const t of builtTurns) {
    t.quotaSharePct = totalQuotaUnits > 0 ? (t.quotaUnits / totalQuotaUnits) * 100 : 0;
  }

  const latestTurnObj = builtTurns.length ? builtTurns[builtTurns.length - 1] : null;
  const activeTurnKeys = latestTurnObj?.isActive
    ? latestTurnObj.tools.map((x) => x.key)
    : [];
  const activeKeySet = new Set(activeTurnKeys);
  const usedSessionTools = finalizeToolList(sessionToolsMap).map((x) => ({
    ...x,
    inActiveTurn: activeKeySet.has(x.key),
  }));

  const modelGuess = inferContextLimit(latestModel, peakContext);
  const waitingState = buildWaitingState({ steps, execState, hasActiveRequest: Boolean(activeRequest), nowMs });

  return {
    modelName: latestModel || '',
    inferredLimit: modelGuess.limit,
    inferredFrom: modelGuess.inferredFrom,
    activeRequest,
    waitingState,
    diagnostics: {
      haltedIssue: diag.haltedIssue,
      activeRetryIssue: diag.activeRetryIssue,
      notableIssues: diag.notableIssues,
      counts: diag.counts,
    },
    latest: latest
      ? {
          ...latest,
          estimatedNextContext: latest.totalContext + latest.outputTokens,
        }
      : null,
    latestTimed,
    summary: {
      plannerSteps: plannerSteps.length,
      totalSteps: steps.length,
      turnCount: builtTurns.length,
      peakContext,
      totalOutputTokens,
      totalUncachedInput,
      totalCacheRead,
      totalNetTokens: totalSessionNetTokens,
      totalAllTokens: totalSessionAllTokens,
      totalQuotaUnits,
      totalTurnDurationMs,
      avgTokPerSec,
      timedSteps: plannerSteps.filter((s) => s.tokPerSec !== null).length,
    },
    sessionTools: {
      used: usedSessionTools,
      activeKeys: activeTurnKeys,
      latestTurnKeys: latestTurnObj ? latestTurnObj.tools.map((x) => x.key) : [],
    },
    recentSteps: plannerSteps.slice(-25).reverse(),
    turns: builtTurns.slice().reverse(),
  };
}
