import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ID_RE = /^[0-9a-f-]{8,}$/i;
const MAX_BYTES = 256 * 1024;
const KEEP_LINES = 200;

function readStdin(timeoutMs = 1000) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf-8'));
    };
    const timer = setTimeout(done, timeoutMs);
    process.stdin.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

function trimIfLarge(filePath) {
  try {
    const st = statSync(filePath);
    if (st.size <= MAX_BYTES) return;
    const lines = readFileSync(filePath, 'utf-8').split('\n').filter(Boolean);
    writeFileSync(filePath, lines.slice(-KEEP_LINES).join('\n') + '\n', 'utf-8');
  } catch {
    // Ignore cleanup errors so hooks never fail.
  }
}

let eventName = '';
try {
  const raw = await readStdin();
  if (raw.trim()) {
    const payload = JSON.parse(raw);
    eventName = String(payload.hookEventName || '');
    const conv = String(payload.conversationId || '');
    if (ID_RE.test(conv)) {
      const dir = join(tmpdir(), 'agy-context-telemetry');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${conv}.jsonl`);
      const rawErr = typeof payload.error === 'string' ? payload.error.trim() : '';
      const rec = {
        event: eventName,
        ts: Date.now(),
        modelName: payload.modelName ? String(payload.modelName) : '',
        invocationNum: Number.isFinite(payload.invocationNum) ? payload.invocationNum : null,
        initialNumSteps: Number.isFinite(payload.initialNumSteps) ? payload.initialNumSteps : null,
        executionNum: Number.isFinite(payload.executionNum) ? payload.executionNum : null,
        terminationReason: payload.terminationReason ? String(payload.terminationReason) : '',
        ...(rawErr ? { error: rawErr.slice(0, 2000) } : {}),
      };
      appendFileSync(file, JSON.stringify(rec) + '\n', 'utf-8');
      trimIfLarge(file);
    }
  }
} catch {
  // Never block or break the agent loop.
}

if (eventName === 'Stop') {
  process.stdout.write(JSON.stringify({ decision: 'stop' }));
} else {
  process.stdout.write('{}');
}
