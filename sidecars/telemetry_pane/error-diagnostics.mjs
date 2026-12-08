/**
 * 文件用途：Context & Speed 插件异常诊断解码、归因分类与聚合模块（纯函数无外部依赖，可独立单测）。
 * 适用时机：由 main.mjs 读取会话 SQLite 错误步骤时调用解码，并由 telemetry-core.mjs 汇总会话与轮次异常。
 * 执行环境：Node.js ESM（Sidecar 进程内只读解析，不修改任何持久化业务数据，完全幂等）。
 * 执行后影响：向前端 /api/telemetry 提供结构化中文错误根因、HTTP/gRPC 状态码、解决建议与可复制调试详情。
 */

const MAX_DEBUG_CHARS = 4096;
const MAX_SUMMARY_CHARS = 600;

/**
 * 读取单个 Protobuf Varint 整数。
 * 职责：安全解码最多 10 字节无符号变长整数；遇到截断或越界返回 NaN，绝不抛异常。
 */
function readVarint(buf, offset) {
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
 * 浅层解析 Protobuf 二进制缓冲区的顶层字段映射。
 * 职责：支持 varint(0) 与 length-delimited(2)，跳过 64-bit(1)/32-bit(5)；同字段重复出现时保留末次值。
 */
export function parseProtoFields(bytes, maxBytes = Infinity) {
  const out = {};
  if (!bytes || !bytes.length) return out;
  const buf = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  const limit = Math.min(buf.length, maxBytes);
  let pos = 0;
  while (pos < limit) {
    const [tag, o1] = readVarint(buf, pos);
    if (!Number.isFinite(tag) || tag <= 0 || o1 <= pos) break;
    const fieldNum = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 0) {
      const [val, o2] = readVarint(buf, o1);
      if (!Number.isFinite(val)) break;
      out[fieldNum] = val;
      pos = o2;
    } else if (wireType === 2) {
      const [len, o2] = readVarint(buf, o1);
      if (!Number.isFinite(len) || len < 0 || o2 + len > buf.length) break;
      out[fieldNum] = buf.subarray(o2, o2 + len);
      pos = o2 + len;
    } else if (wireType === 1) {
      if (o1 + 8 > buf.length) break;
      pos = o1 + 8;
    } else if (wireType === 5) {
      if (o1 + 4 > buf.length) break;
      pos = o1 + 4;
    } else {
      break;
    }
  }
  return out;
}

function bytesToUtf8(val) {
  if (!(val instanceof Uint8Array) || val.length === 0) return '';
  try {
    return Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('utf-8').trim();
  } catch {
    return '';
  }
}

/**
 * 解析 google.protobuf.Timestamp 子消息为毫秒级时间戳。
 */
export function decodeProtoTimestampMs(tsBytes) {
  if (!(tsBytes instanceof Uint8Array) || !tsBytes.length) return null;
  const fields = parseProtoFields(tsBytes);
  const sec = typeof fields[1] === 'number' ? fields[1] : NaN;
  const nanos = typeof fields[2] === 'number' ? fields[2] : 0;
  if (!Number.isFinite(sec) || sec <= 0) return null;
  return sec * 1000 + Math.round(nanos / 1e6);
}

/**
 * 解码 SQLite steps 表中 step_type = 17 (CORTEX_STEP_TYPE_ERROR_MESSAGE) 的单行记录。
 * 职责：提取报错步骤号、精确毫秒时间、是否终止运行(isTerminal)、HTTP 状态码、简明摘要与完整调试信息。
 * 依赖：传入只读查询得到的 { idx, metadata, step_payload }。
 * 返回：解码成功返回结构化对象，无有效错误文本时返回 null。
 */
export function decodeErrorStepRow(row) {
  if (!row || !row.step_payload) return null;
  const stepIndex = Number.isFinite(row.idx) ? row.idx : null;

  let tsMs = null;
  if (row.metadata) {
    const meta = parseProtoFields(row.metadata);
    if (meta[1] instanceof Uint8Array) tsMs = decodeProtoTimestampMs(meta[1]);
  }

  const top = parseProtoFields(row.step_payload);
  if (tsMs === null && top[5] instanceof Uint8Array) {
    const metaFallback = parseProtoFields(top[5]);
    if (metaFallback[1] instanceof Uint8Array) tsMs = decodeProtoTimestampMs(metaFallback[1]);
  }

  const f24 = top[24] instanceof Uint8Array ? parseProtoFields(top[24]) : {};
  const errDet = f24[3] instanceof Uint8Array ? parseProtoFields(f24[3]) : f24;

  const bannerTitle = bytesToUtf8(errDet[1]);
  const rawSummary = bytesToUtf8(errDet[2]) || bytesToUtf8(errDet[9]) || bannerTitle;
  const rawTrace = bytesToUtf8(errDet[3]);
  const rawBody = bytesToUtf8(errDet[5]);
  const rawCode = typeof errDet[7] === 'number' ? errDet[7] : null;

  if (!rawSummary && !rawTrace && !rawBody) return null;

  const attemptMatch = rawSummary.match(/^API error \(attempt (\d+)\):\s*([\s\S]*)$/i);
  const attemptNum = attemptMatch ? Number(attemptMatch[1]) : null;
  const cleanSummary = (attemptMatch ? attemptMatch[2] : rawSummary).trim().slice(0, MAX_SUMMARY_CHARS);

  // f24[5] === 1 marks a user-visible terminal error step; background auto-retries omit f24[5].
  const isTerminal = f24[5] === 1 || (Boolean(bannerTitle) && attemptNum === null);

  let httpCode = (Number.isFinite(rawCode) && rawCode >= 100 && rawCode < 600) ? rawCode : null;
  if (!httpCode) {
    const codeInText = (rawSummary + '\n' + rawTrace).match(/(?:\bcode\s+|HTTP\s+)(4\d\d|5\d\d)\b/i);
    if (codeInText) httpCode = Number(codeInText[1]);
  }

  let debugDetail = rawTrace;
  if (rawBody && !debugDetail.includes(rawBody)) {
    debugDetail = debugDetail ? `${debugDetail}\n\n${rawBody}` : rawBody;
  }
  if (debugDetail.length > MAX_DEBUG_CHARS) {
    debugDetail = `${debugDetail.slice(0, MAX_DEBUG_CHARS)}\n…(调试详情已截断)`;
  }

  const traceMatch = debugDetail.match(/TraceID:\s*(0x[0-9a-fA-F]+|[0-9a-fA-F-]{8,})/i);
  const traceId = traceMatch ? traceMatch[1] : '';

  return {
    stepIndex,
    tsMs,
    isTerminal,
    attemptNum,
    httpCode,
    bannerTitle,
    summary: cleanSummary || bannerTitle,
    rawSummary: rawSummary.slice(0, MAX_SUMMARY_CHARS),
    debugDetail,
    traceId,
  };
}

/**
 * 从 executor_metadata.data 完整二进制中提取兜底执行错误文本（field 12）。
 * 仅在 lastExecStatus === 1 且 steps 表未命中对应错误行时调用，避免常规轮询大字段开销。
 */
export function decodeExecErrorPayload(bytes) {
  if (!bytes || !bytes.length) return '';
  const fields = parseProtoFields(bytes);
  if (fields[1] !== 1) return '';
  return bytesToUtf8(fields[12]).slice(0, MAX_SUMMARY_CHARS);
}

function extractNetworkSubReason(text) {
  if (/TLS handshake timeout/i.test(text)) return 'TLS 握手超时';
  if (/forcibly closed|wsasend|ECONNRESET|connection reset/i.test(text)) return '连接被远端重置';
  if (/ClientConn\.Close|client connection force closed/i.test(text)) return 'HTTP/2 连接关闭';
  if (/ECONNREFUSED/i.test(text)) return '连接被拒绝';
  if (/:\s*EOF\b|\bEOF$/m.test(text)) return '流连接意外断开 EOF';
  if (/ETIMEDOUT/i.test(text)) return '连接超时';
  return '网络异常';
}

/**
 * 将底层原始错误归类为用户可直接理解与排查的中文诊断说明。
 * 职责：覆盖地区受限(400)、配额限流(429)、算力满载(503)、流超时、代理断流、上下文超限、空输出、认证失效、MCP 与工具报错。
 */
export function classifyIssue({
  kind = 'agent',
  isTerminal = true,
  httpCode = null,
  summary = '',
  bannerTitle = '',
  debugDetail = '',
  terminationReason = '',
  toolName = '',
} = {}) {
  const combined = `${bannerTitle}\n${summary}\n${debugDetail}`;

  if (kind === 'restart' || /stopped due to server restart/i.test(combined)) {
    return {
      category: 'server_restart',
      severity: 'warn',
      badge: '服务重启',
      title: 'Antigravity 本地后台服务发生重启',
      hint: '重启前的后台命令与子代理已停止，如需恢复工作请直接发送消息唤醒。',
    };
  }

  if (kind === 'mcp' || /MCP tool call to server/i.test(combined)) {
    const srvMatch = combined.match(/server\s+"([^"]+)"/i);
    const srv = srvMatch ? srvMatch[1] : (toolName.includes(':') ? toolName.split(':')[0] : toolName);
    const isTimeout = /timed out|deadline exceeded/i.test(combined);
    return {
      category: 'mcp_error',
      severity: 'warn',
      badge: isTimeout ? 'MCP 超时' : 'MCP 异常',
      title: `MCP 服务调用${isTimeout ? '超时' : '失败'}${srv ? ` (${srv})` : ''}`,
      hint: isTimeout
        ? 'MCP 工具响应超过时限（如大目录全文扫描耗时过长），建议限定检索路径或检查 MCP 进程状态。'
        : '请检查对应 MCP 服务配置、存活状态与权限设置。',
    };
  }

  if (kind === 'tool') {
    return {
      category: 'tool_error',
      severity: 'info',
      badge: '工具报错',
      title: `工具执行返回错误${toolName ? ` (${toolName})` : ''}`,
      hint: '单步工具调用失败（如文件不存在或目标片段不匹配），Agent 通常会自动修正重试。',
    };
  }

  // 1. User location / region unsupported (HTTP 400 FAILED_PRECONDITION)
  if (/User location is not supported/i.test(combined) || (/FAILED_PRECONDITION/i.test(combined) && /location|region|country/i.test(combined))) {
    return {
      category: 'location_unsupported',
      severity: isTerminal ? 'critical' : 'warn',
      badge: `地区限制 · ${httpCode || 400}`,
      title: '代理节点 / 出口地区不支持该 API',
      hint: '当前网络出口 IP 所在地区不受支持（常见于香港节点、TUN 漏配或 Google 域名直连），请切换至美/日/新等支持地区节点后点 Retry。',
    };
  }

  // 2. Quota / Rate limit (HTTP 429 RESOURCE_EXHAUSTED)
  if (httpCode === 429 || /RESOURCE_EXHAUSTED|quota reached|rate limit|Too Many Requests/i.test(combined)) {
    const resetMatch = combined.match(/Resets in\s+([0-9hms.\s]+?)(?:[.\n]|$)/i);
    const resetNote = resetMatch ? `（${resetMatch[1].trim()} 后重置）` : '';
    return {
      category: 'quota_exhausted',
      severity: isTerminal ? 'critical' : 'warn',
      badge: '配额限流 · 429',
      title: `模型配额或并发速率达上限${resetNote}`,
      hint: '当前模型触发配额上限或瞬时限流，可临时切换至 Flash 或其他模型档位继续工作，或等待配额恢复。',
    };
  }

  // 3. Backend capacity / unavailable (HTTP 502/503/504 UNAVAILABLE)
  if (
    httpCode === 503 || httpCode === 502 || httpCode === 504 ||
    /\bUNAVAILABLE\b|No capacity available|high traffic|service is currently unavailable|overloaded/i.test(combined)
  ) {
    const mdlMatch = combined.match(/for model\s+([a-zA-Z0-9._-]+)/i);
    const mdlNote = mdlMatch ? ` (${mdlMatch[1]})` : '';
    return {
      category: 'server_overloaded',
      severity: isTerminal ? 'critical' : 'warn',
      badge: `算力拥塞 · ${httpCode || 503}`,
      title: `云端模型算力满载 / 服务暂不可用${mdlNote}`,
      hint: '当前模型服务器实例容量不足，稍等片刻点击 Retry 重试，或临时切换至其他模型档位。',
    };
  }

  // 4. Authentication / Permission (HTTP 401/403)
  if (httpCode === 401 || httpCode === 403 || /\bUNAUTHENTICATED\b|\bPERMISSION_DENIED\b/i.test(combined)) {
    return {
      category: 'auth_error',
      severity: isTerminal ? 'critical' : 'warn',
      badge: `认证异常 · ${httpCode || 'Auth'}`,
      title: '账号登录凭证失效或访问权限受限',
      hint: '可按 Ctrl+Shift+P 运行 Antigravity: Reset onboarding 重新登录以刷新账号状态。',
    };
  }

  // 5. Context overflow / token budget
  if (
    terminationReason === 'MAX_TOKEN_BUDGET_EXCEEDED' ||
    /hitting truncation|context length|prompt is too long|maximum context|token budget exceeded/i.test(combined) ||
    (/INVALID_ARGUMENT/i.test(combined) && /token|context|length/i.test(combined))
  ) {
    return {
      category: 'context_overflow',
      severity: isTerminal ? 'critical' : 'warn',
      badge: '上下文超限',
      title: '会话上下文或单步输入超出上限',
      hint: '历史消息或大文件输出超出模型窗口限制，请在输入框执行 /compact 压缩上下文或新开会话。',
    };
  }

  // 6. Stream idle timeout / deadline exceeded
  if (/stream idle timeout|context deadline exceeded|\bDEADLINE_EXCEEDED\b/i.test(combined)) {
    const durMatch = combined.match(/timeout\s*\(([^)]+)\)/i);
    const durNote = durMatch ? ` (${durMatch[1]})` : '';
    return {
      category: 'stream_timeout',
      severity: isTerminal ? 'critical' : 'warn',
      badge: '响应超时',
      title: `模型流式响应空闲超时${durNote}`,
      hint: '深度思考或大上下文生成耗时过长未返回数据，可点击 Retry 重试，或用 /compact 精简上下文。',
    };
  }

  // 7. Proxy / Network / TLS / EOF disconnect
  if (/TLS handshake timeout|forcibly closed|wsasend|ClientConn\.Close|client connection force closed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|:\s*EOF\b|\bEOF$|network issue|stream reading error/im.test(combined)) {
    const sub = extractNetworkSubReason(combined);
    return {
      category: 'network_disconnect',
      severity: isTerminal ? 'critical' : 'warn',
      badge: '网络断流',
      title: `代理或网络连接中断 (${sub})`,
      hint: '流式请求被本地代理/TUN 或网络波动切断（常见于节点自动切换或空闲超时），请检查代理稳定性后点击 Retry。',
    };
  }

  // 8. Empty / invalid model output
  if (/Model produced invalid output|cannot both be empty|model output error/i.test(combined)) {
    return {
      category: 'invalid_model_output',
      severity: isTerminal ? 'critical' : 'warn',
      badge: '空输出异常',
      title: '模型返回空响应（无文本且无工具调用）',
      hint: '偶发模型生成结果为空，直接点击 Retry 重试即可恢复。',
    };
  }

  // 9. Max invocations loop cap
  if (terminationReason === 'MAX_INVOCATIONS' || terminationReason === 'MAX_FORCED_INVOCATIONS') {
    return {
      category: 'max_invocations',
      severity: 'warn',
      badge: '步数上限',
      title: '达到单轮最大连续调用步数上限',
      hint: 'Agent 单轮连续工具调用次数达到安全上限而暂停，发送“继续”即可接着执行。',
    };
  }

  // 10. Custom hook termination
  if (terminationReason === 'TERMINAL_CUSTOM_HOOK') {
    return {
      category: 'custom_hook_block',
      severity: 'warn',
      badge: 'Hook 拦截',
      title: '运行被自定义生命周期 Hook 终止',
      hint: '请检查当前启用的 hooks.json 拦截规则与输出原因。',
    };
  }

  return {
    category: 'agent_error',
    severity: isTerminal ? 'critical' : 'warn',
    badge: httpCode ? `异常 · ${httpCode}` : '运行中断',
    title: 'Agent 执行异常中断',
    hint: '可展开下方“调试详情”或点击“复制诊断”查看完整错误堆栈，尝试 Retry、临时切换模型或新开会话。',
  };
}

function normalizeSummaryForMerge(summary) {
  return String(summary || '')
    .replace(/^execution error:\s*generating and executing:\s*/i, '')
    .replace(/^agent executor error:\s*generating and executing:\s*/i, '')
    .replace(/^API error \(attempt \d+\):\s*/i, '')
    .replace(/:\d{2,5}->/g, ':PORT->')
    .trim();
}

/**
 * 聚合来自 SQLite steps(step_type=17)、Stop Hook、executor_metadata 兜底及 transcript.jsonl 的全部会话异常。
 * 职责：
 *   1. 去重同一 step/时间窗口的 SQLite 错误与 Stop Hook 事件（保留 SQLite 完整 HTTP/TraceID 并补齐 Hook modelName）；
 *   2. 将异常按 stepIndex / 时间戳归入对应对话轮次（若会话尚无轮次则自动挂载到首个轮次）；
 *   3. 判定每条异常是否已被后续成功的模型响应或新用户消息恢复（resolved）；
 *   4. 合并同一轮内连续重复的同类报错（如自动重试 7 次 EOF 或连点 4 次 Retry 报 400），避免刷屏。
 */
export function buildSessionDiagnostics({
  rawTurns = [],
  steps = [],
  dbErrors = [],
  execFallbackError = null,
  hookStopIssues = [],
  openPre = null,
  execState = null,
  isSessionActive = false,
} = {}) {
  const rawList = [];

  // 1. Ingest rich SQLite step_type=17 error records first.
  for (const de of dbErrors || []) {
    if (!de) continue;
    rawList.push({
      source: 'db_step',
      kind: de.isTerminal ? 'agent' : 'retry',
      isTerminal: Boolean(de.isTerminal),
      attemptNum: de.attemptNum ?? null,
      stepIndex: Number.isFinite(de.stepIndex) ? de.stepIndex : null,
      tsMs: Number.isFinite(de.tsMs) ? de.tsMs : null,
      httpCode: de.httpCode ?? null,
      bannerTitle: de.bannerTitle || '',
      summary: de.summary || '',
      debugDetail: de.debugDetail || '',
      traceId: de.traceId || '',
      terminationReason: de.isTerminal ? 'ERROR' : '',
      modelName: '',
      toolName: '',
    });
  }

  // 2. Merge or append Stop hook abnormal terminations (enriching modelName on matching DB step).
  for (const hs of hookStopIssues || []) {
    if (!hs) continue;
    const match = rawList.find((item) => {
      if (item.source !== 'db_step' || !item.isTerminal) return false;
      if (hs.stepIndex !== null && item.stepIndex !== null && hs.stepIndex === item.stepIndex) return true;
      if (Number.isFinite(hs.tsMs) && Number.isFinite(item.tsMs) && Math.abs(hs.tsMs - item.tsMs) <= 8000) return true;
      return false;
    });
    if (match) {
      if (hs.modelName && !match.modelName) match.modelName = hs.modelName;
      if (hs.error && !match.summary) match.summary = hs.error;
      if (!Number.isFinite(match.tsMs) && Number.isFinite(hs.tsMs)) match.tsMs = hs.tsMs;
      continue;
    }
    rawList.push({
      source: 'hook_stop',
      kind: 'agent',
      isTerminal: true,
      attemptNum: null,
      stepIndex: Number.isFinite(hs.stepIndex) ? hs.stepIndex : null,
      tsMs: Number.isFinite(hs.tsMs) ? hs.tsMs : null,
      httpCode: null,
      bannerTitle: '',
      summary: hs.error || (hs.terminationReason === 'ERROR' ? 'Agent terminated due to error（未捕获详细堆栈）' : `运行终止: ${hs.terminationReason}`),
      debugDetail: hs.error || '',
      traceId: '',
      terminationReason: hs.terminationReason || 'ERROR',
      modelName: hs.modelName || '',
      toolName: '',
    });
  }

  // 3. Fallback to executor_metadata.f12 if last execution errored without step_type=17 or hook record.
  if (execFallbackError && execFallbackError.text) {
    const maxStep = Number.isFinite(execFallbackError.maxStep) ? execFallbackError.maxStep : null;
    const alreadyCovered = rawList.some((item) => (
      item.isTerminal && (maxStep === null || (item.stepIndex !== null && item.stepIndex >= maxStep))
    ));
    if (!alreadyCovered) {
      rawList.push({
        source: 'db_exec',
        kind: 'agent',
        isTerminal: true,
        attemptNum: null,
        stepIndex: maxStep,
        tsMs: Number.isFinite(execFallbackError.tsMs) ? execFallbackError.tsMs : null,
        httpCode: null,
        bannerTitle: 'Agent execution terminated due to error.',
        summary: execFallbackError.text,
        debugDetail: execFallbackError.text,
        traceId: '',
        terminationReason: 'ERROR',
        modelName: '',
        toolName: '',
      });
    }
  }

  // 4. Scan transcript steps for MCP/tool errors and server restarts.
  let lastToolNames = [];
  for (const st of steps || []) {
    if (st.type === 'PLANNER_RESPONSE' && Array.isArray(st.toolCalls) && st.toolCalls.length > 0) {
      lastToolNames = st.toolCalls.map((tc) => {
        const nm = String(tc?.name || '').trim();
        if (nm === 'call_mcp_tool') {
          const srv = String(tc?.args?.ServerName || tc?.args?.serverName || '').replace(/^"|"$/g, '');
          const tl = String(tc?.args?.ToolName || tc?.args?.toolName || '').replace(/^"|"$/g, '');
          return srv && tl ? `${srv}:${tl}` : (srv || nm);
        }
        return nm;
      }).filter(Boolean);
      continue;
    }

    if (st.type === 'SYSTEM_MESSAGE' && typeof st.content === 'string' && /stopped due to server restart/i.test(st.content)) {
      rawList.push({
        source: 'transcript',
        kind: 'restart',
        isTerminal: false,
        attemptNum: null,
        stepIndex: st.stepIndex,
        tsMs: Number.isFinite(st.createdAtMs) ? st.createdAtMs : null,
        httpCode: null,
        bannerTitle: '',
        summary: '本地语言服务发生重启，此前运行中的子代理与后台任务已停止。',
        debugDetail: '',
        traceId: '',
        terminationReason: '',
        modelName: '',
        toolName: '',
      });
      continue;
    }

    if (st.status === 'ERROR') {
      const errText = st.error || (typeof st.content === 'string' ? st.content : '') || '步骤执行失败';
      const cleanErr = errText.replace(/^[\s\S]*?Encountered error in step execution:\s*/i, '').trim();
      const guessedTool = lastToolNames[0] || '';
      const isMcp = /MCP tool call/i.test(cleanErr) || guessedTool.includes(':') || guessedTool.startsWith('mcp_');
      rawList.push({
        source: 'transcript',
        kind: isMcp ? 'mcp' : 'tool',
        isTerminal: false,
        attemptNum: null,
        stepIndex: st.stepIndex,
        tsMs: Number.isFinite(st.createdAtMs) ? st.createdAtMs : null,
        httpCode: null,
        bannerTitle: '',
        summary: cleanErr.slice(0, MAX_SUMMARY_CHARS),
        debugDetail: errText !== cleanErr ? errText.slice(0, MAX_DEBUG_CHARS) : '',
        traceId: '',
        terminationReason: '',
        modelName: '',
        toolName: guessedTool,
      });
    }
  }

  // Sort chronologically by stepIndex then tsMs.
  rawList.sort((a, b) => {
    const sa = Number.isFinite(a.stepIndex) ? a.stepIndex : Infinity;
    const sb = Number.isFinite(b.stepIndex) ? b.stepIndex : Infinity;
    if (sa !== sb) return sa - sb;
    return (a.tsMs || 0) - (b.tsMs || 0);
  });

  // Precompute recovery checkpoints (completed PLANNER_RESPONSE or newer USER_INPUT).
  const recoveryPoints = (steps || [])
    .filter((s) => (s.type === 'PLANNER_RESPONSE' && s.status === 'DONE') || s.type === 'USER_INPUT')
    .map((s) => ({
      type: s.type,
      stepIndex: s.stepIndex,
      tsMs: Number.isFinite(s.createdAtMs) ? s.createdAtMs : null,
    }));

  const isIssueResolved = (item) => {
    for (const rp of recoveryPoints) {
      if (item.stepIndex !== null && Number.isFinite(rp.stepIndex)) {
        if (rp.stepIndex > item.stepIndex) return true;
      } else if (Number.isFinite(item.tsMs) && Number.isFinite(rp.tsMs)) {
        if (rp.tsMs > item.tsMs + 1500) return true;
      }
    }
    return false;
  };

  // Locate target rawTurn for an issue.
  const findTargetTurn = (item) => {
    if (!rawTurns.length) return null;
    if (item.stepIndex !== null) {
      for (let i = rawTurns.length - 1; i >= 0; i -= 1) {
        if (Number.isFinite(rawTurns[i].startStepIndex) && rawTurns[i].startStepIndex <= item.stepIndex) {
          return rawTurns[i];
        }
      }
    }
    if (Number.isFinite(item.tsMs)) {
      for (let i = rawTurns.length - 1; i >= 0; i -= 1) {
        if (Number.isFinite(rawTurns[i].startAtMs) && rawTurns[i].startAtMs - 2000 <= item.tsMs) {
          return rawTurns[i];
        }
      }
    }
    return rawTurns[rawTurns.length - 1];
  };

  const enrichedList = rawList.map((item, idx) => {
    const cls = classifyIssue(item);
    const resolved = isIssueResolved(item);
    const normKey = normalizeSummaryForMerge(item.summary);
    const turn = findTargetTurn(item);
    return {
      id: `iss-${item.stepIndex ?? 't'}-${item.tsMs ?? idx}-${idx}`,
      ...item,
      ...cls,
      resolved,
      normKey,
      turnRawIndex: turn ? turn.rawIndex : null,
    };
  });

  // Group consecutive identical issues within the same turn to prevent duplicate spam.
  const groupedAll = [];
  for (const item of enrichedList) {
    const prev = groupedAll.length ? groupedAll[groupedAll.length - 1] : null;
    const canMerge = Boolean(
      prev &&
      prev.turnRawIndex === item.turnRawIndex &&
      prev.kind === item.kind &&
      prev.category === item.category &&
      prev.isTerminal === item.isTerminal &&
      prev.normKey === item.normKey
    );
    if (canMerge) {
      prev.count += 1;
      prev.resolved = item.resolved;
      if (Number.isFinite(item.attemptNum)) {
        prev.maxAttempt = Math.max(prev.maxAttempt || 0, item.attemptNum);
      }
      if (item.stepIndex !== null) prev.stepIndex = item.stepIndex;
      if (Number.isFinite(item.tsMs)) prev.tsMs = item.tsMs;
      if (item.debugDetail) prev.debugDetail = item.debugDetail;
      if (item.traceId) prev.traceId = item.traceId;
      if (item.modelName) prev.modelName = item.modelName;
      if (item.httpCode) prev.httpCode = item.httpCode;
      prev.summary = normalizeSummaryForMerge(item.summary) || prev.summary;
    } else {
      groupedAll.push({
        id: item.id,
        normKey: item.normKey,
        kind: item.kind,
        category: item.category,
        severity: item.severity,
        isTerminal: item.isTerminal,
        resolved: item.resolved,
        count: 1,
        maxAttempt: item.attemptNum || null,
        firstStepIndex: item.stepIndex,
        stepIndex: item.stepIndex,
        firstTsMs: item.tsMs,
        tsMs: item.tsMs,
        turnRawIndex: item.turnRawIndex,
        turnNum: null,
        modelName: item.modelName || '',
        toolName: item.toolName || '',
        httpCode: item.httpCode,
        traceId: item.traceId || '',
        badge: item.badge,
        title: item.title,
        hint: item.hint,
        summary: normalizeSummaryForMerge(item.summary) || item.summary,
        bannerTitle: item.bannerTitle || '',
        debugDetail: item.debugDetail || '',
      });
    }
  }

  // Attach grouped issues onto rawTurns and update turn maxStepEndMs so failed-turn timestamps stay accurate.
  const byRawTurn = new Map();
  for (const g of groupedAll) {
    if (g.turnRawIndex === null) continue;
    let arr = byRawTurn.get(g.turnRawIndex);
    if (!arr) {
      arr = [];
      byRawTurn.set(g.turnRawIndex, arr);
    }
    arr.push(g);
  }
  for (const t of rawTurns) {
    t.issues = byRawTurn.get(t.rawIndex) || [];
    for (const iss of t.issues) {
      if (Number.isFinite(iss.stepIndex)) {
        t.maxStepIndex = t.maxStepIndex === null ? iss.stepIndex : Math.max(t.maxStepIndex, iss.stepIndex);
      }
      if (Number.isFinite(iss.tsMs)) {
        t.maxStepEndMs = t.maxStepEndMs === null ? iss.tsMs : Math.max(t.maxStepEndMs, iss.tsMs);
      }
      if (!t.modelName && iss.modelName) {
        t.modelName = iss.modelName;
      }
    }
  }

  // Compute in-flight retry status during openPre.
  let inFlightRetryCount = 0;
  let activeRetryIssue = null;
  if (isSessionActive && openPre && Number.isFinite(openPre.ts)) {
    const minStep = Number.isFinite(openPre.initialNumSteps) ? openPre.initialNumSteps : Infinity;
    for (const raw of enrichedList) {
      if (raw.kind !== 'retry') continue;
      const afterPreByTs = Number.isFinite(raw.tsMs) && raw.tsMs >= openPre.ts - 2000;
      const afterPreByStep = raw.stepIndex !== null && raw.stepIndex >= minStep;
      if (afterPreByTs || afterPreByStep) {
        inFlightRetryCount += 1;
      }
    }
    const matchingGroups = groupedAll.filter((g) => (
      g.kind === 'retry' && (
        (Number.isFinite(g.tsMs) && g.tsMs >= openPre.ts - 2000) ||
        (g.stepIndex !== null && g.stepIndex >= minStep)
      )
    ));
    if (matchingGroups.length > 0) {
      activeRetryIssue = matchingGroups[matchingGroups.length - 1];
    }
  }

  // Determine if the conversation is currently halted at an unresolved terminal error.
  let haltedIssue = null;
  if (!isSessionActive) {
    const terminalGroups = groupedAll.filter((g) => g.isTerminal);
    const lastTerm = terminalGroups.length ? terminalGroups[terminalGroups.length - 1] : null;
    if (lastTerm && !lastTerm.resolved) {
      const canceledLater = Boolean(
        execState?.lastExecStatus === 2 &&
        Number.isFinite(execState?.lastExecMaxStep) &&
        lastTerm.stepIndex !== null &&
        execState.lastExecMaxStep > lastTerm.stepIndex
      );
      if (!canceledLater) {
        haltedIssue = lastTerm;
      }
    }
  }

  const counts = {
    halted: haltedIssue ? 1 : 0,
    terminalTotal: enrichedList.filter((x) => x.isTerminal).length,
    apiRetryTotal: enrichedList.filter((x) => x.kind === 'retry').length,
    mcpErrorTotal: enrichedList.filter((x) => x.kind === 'mcp').length,
    toolErrorTotal: enrichedList.filter((x) => x.kind === 'tool').length,
    restartTotal: enrichedList.filter((x) => x.kind === 'restart').length,
  };

  // Notable session-level issues exclude routine info-level tool self-heals so top banner stays high-signal.
  const notableIssues = groupedAll
    .filter((g) => g.severity !== 'info')
    .slice(-20)
    .reverse();

  return {
    allGrouped: groupedAll,
    haltedIssue,
    activeRetryIssue,
    inFlightRetryCount,
    notableIssues,
    counts,
  };
}
