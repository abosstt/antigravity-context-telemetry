import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { callLsRpc, parseContextBreakdown, parseProtoSeconds, parseQuotaPayload } from './ls-rpc.mjs';
import { inferContextLimit } from './telemetry-core.mjs';
import {
  applyUpdate,
  checkForUpdates,
  compareSemver,
  extractZipBuffer,
  rollbackUpdate,
  setUpdatePrefs,
  validateDownloadUrl,
} from './updater.mjs';

test('parseQuotaPayload sorts buckets (5h before weekly), clamps fractions, maps tier badge, and omits PII', () => {
  const summary = {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Gemini pool',
          buckets: [
            {
              bucketId: 'gemini-weekly',
              displayName: 'Weekly Limit Remaining',
              window: 'weekly',
              remainingFraction: 0.7184,
              resetTime: '2026-12-01T01:24:12Z',
            },
            {
              bucketId: 'gemini-5h',
              displayName: 'Five Hour Limit Remaining',
              window: '5h',
              remainingFraction: 1.25,
              resetTime: '2026-11-25T06:08:58Z',
            },
          ],
        },
      ],
    },
  };
  const status = {
    userStatus: {
      name: 'Test User',
      email: 'secret@example.com',
      userTier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra' },
    },
  };

  const out = parseQuotaPayload(summary, status);
  assert.equal(out.available, true);
  assert.equal(out.planLabel, 'Google AI Ultra (5x)');
  assert.equal(out.groups.length, 1);
  assert.deepEqual(
    out.groups[0].buckets.map((b) => [b.window, b.label, b.remainingPct]),
    [
      ['5h', '5h 额度', 100],
      ['weekly', '周额度', 71.8],
    ],
  );
  assert.equal(JSON.stringify(out).includes('secret@example.com'), false);
});

test('parseContextBreakdown uses official tokenBreakdown.groups and tracks compactions', () => {
  const genMeta = {
    generatorMetadata: [
      {
        chatModel: {
          usage: { inputTokens: '10000', cacheReadTokens: '190000' },
          chatStartMetadata: { checkpointIndex: -1 },
        },
      },
      {
        chatModel: {
          modelDisplayName: 'Gemini 4 Neon (High)',
          usage: {
            inputTokens: '5000',
            cacheReadTokens: '45000',
            thinkingOutputTokens: '400',
          },
          chatStartMetadata: {
            checkpointIndex: 12,
            contextWindowMetadata: {
              maxContextTokens: 512000,
              tokenBreakdown: {
                totalTokens: 50000,
                groups: [
                  {
                    name: 'System Prompt',
                    type: 'TOKEN_TYPE_SYSTEM_PROMPT',
                    numTokens: 4000,
                    children: [
                      { name: 'identity', numTokens: 100 },
                      { name: 'artifacts', numTokens: 1500 },
                    ],
                  },
                  { name: 'Plugins', type: 'TOKEN_TYPE_PLUGINS', numTokens: 1000 },
                  { name: 'Rules', type: 'TOKEN_TYPE_RULES', numTokens: 3000 },
                  { name: 'Mcp Tools', type: 'TOKEN_TYPE_MCP_TOOLS', numTokens: 2000 },
                  { name: 'Tools', type: 'TOKEN_TYPE_TOOLS', numTokens: 5000 },
                  { name: 'Chat Messages', type: 'TOKEN_TYPE_CHAT_MESSAGES', numTokens: 35000 },
                ],
              },
            },
          },
        },
      },
    ],
  };

  const bd = parseContextBreakdown(genMeta);
  assert.equal(bd.available, true);
  assert.equal(bd.source, 'official');
  assert.equal(bd.maxContextTokens, 512000);
  assert.equal(bd.exactPromptTokens, 50000);
  assert.equal(bd.totalTokens, 50000);
  assert.equal(bd.compactionCount, 1);
  assert.deepEqual(bd.lastCompaction, { beforeTokens: 200000, afterTokens: 50000 });
  assert.equal(bd.modelDisplayName, 'Gemini 4 Neon (High)');
  assert.equal(bd.thinkingOutputTokens, 400);

  const byKey = Object.fromEntries(bd.categories.map((c) => [c.key, c]));
  assert.equal(byKey.system_prompt.tokens, 5000);
  assert.deepEqual(
    byKey.system_prompt.children.map((c) => c.name),
    ['artifacts', 'identity'],
  );
  assert.equal(byKey.skills_rules.tokens, 3000);
  assert.equal(byKey.mcp_tools.tokens, 2000);
  assert.equal(byKey.builtin_tools.tokens, 5000);
  assert.equal(byKey.chat_messages.tokens, 35000);
});

test('parseContextBreakdown falls back to proportional largest-remainder estimate', () => {
  const genMeta = {
    generatorMetadata: [
      {
        chatModel: {
          usage: { inputTokens: '100', cacheReadTokens: '900' },
          promptSections: [
            { title: 'identity', tokenType: 'TOKEN_TYPE_SYSTEM_PROMPT', content: 'System prompt text here.' },
            { title: 'user_rules', tokenType: 'TOKEN_TYPE_RULES', content: '中文规则内容测试。' },
          ],
          tools: [
            { name: 'read_file', description: 'Read a file' },
            { name: 'mcp_run', serverName: 'fastctx', description: 'Run fastctx' },
          ],
          messagePrompts: [{ prompt: 'User asks a question' }],
        },
      },
    ],
  };

  const bd = parseContextBreakdown(genMeta);
  assert.equal(bd.available, true);
  assert.equal(bd.source, 'estimated');
  const sum = bd.categories.reduce((acc, c) => acc + c.tokens, 0);
  assert.equal(sum, 1000);
});

test('callLsRpc rejects non-loopback origins', async () => {
  await assert.rejects(
    () => callLsRpc({ origin: 'https://example.com:443', csrfToken: 'abc' }, 'GetUserStatus'),
    /non-loopback/i,
  );
});

test('parseProtoSeconds and parseContextBreakdown compute accurate watermarks, streaming speed, routing, and cost', () => {
  assert.equal(parseProtoSeconds('3.5s'), 3.5);
  assert.equal(parseProtoSeconds('0s'), null);
  assert.equal(parseProtoSeconds(undefined), null);

  const genMeta = {
    generatorMetadata: [
      {
        stepIndices: [10],
        chatModel: {
          modelDisplayName: 'Gemini 4 Neon (High)',
          timeToFirstToken: '4.0s',
          streamingDuration: '2.0s',
          usage: {
            inputTokens: '10000',
            cacheReadTokens: '210000',
            outputTokens: '200',
          },
          chatStartMetadata: {
            checkpointIndex: -1,
            contextWindowMetadata: {
              maxContextTokens: 512000,
              estimatedTokensUsed: 222000,
            },
          },
        },
      },
      {
        stepIndices: [11],
        chatModel: {
          modelDisplayName: 'Gemini 4 Hydrogen (High)',
          timeToFirstToken: '2.0s',
          streamingDuration: '0.1s',
          usage: {
            inputTokens: '1000',
            cacheReadTokens: '220000',
            outputTokens: '5',
          },
          chatStartMetadata: {
            checkpointIndex: -1,
            contextWindowMetadata: {
              maxContextTokens: 512000,
              estimatedTokensUsed: 230000,
            },
          },
        },
      },
      {
        stepIndices: [12],
        chatModel: {
          modelDisplayName: 'Unknown Custom Model',
          timeToFirstToken: '3.0s',
          streamingDuration: '1.0s',
          usage: {
            inputTokens: '500',
            cacheReadTokens: '230000',
            outputTokens: '300',
          },
          chatStartMetadata: {
            checkpointIndex: -1,
            contextWindowMetadata: {
              maxContextTokens: 512000,
              estimatedTokensUsed: 240000,
            },
          },
        },
      },
    ],
  };

  const bd = parseContextBreakdown(genMeta);
  assert.equal(bd.effectiveContextTokens, 240000);
  assert.equal(bd.exceedsLongContext, true);
  assert.equal(bd.remainingToLimit, 272000);
  assert.equal(bd.modelRouting.isOrchestrator, true);
  assert.equal(bd.modelRouting.primaryModel, 'Gemini 4 Neon (High)');
  assert.equal(bd.modelRouting.executorModel, 'Gemini 4 Hydrogen (High)');
  // Latest valid sample ignores the 5-token short sample and picks step 12 (300/1.0 = 300)
  assert.equal(bd.speedMetrics.latest.stepIndex, 12);
  assert.equal(bd.speedMetrics.latest.decodeTokPerSec, 300);
  assert.equal(Math.round(bd.speedMetrics.sessionAvgDecodeTokPerSec), Math.round(500 / 3));
  assert.equal(bd.speedMetrics.sessionAvgTtftSec, 3);
  assert.equal(bd.sessionCost.available, true);
  assert.equal(bd.sessionCost.pricedCalls, 2);
  assert.equal(bd.sessionCost.unpricedCalls, 1);
  assert.ok(bd.sessionCost.usd > 0);
});

test('inferContextLimit defaults Gemini 4 models to 512k unless peak exceeds 520k', () => {
  assert.deepEqual(inferContextLimit('gemini-4-hydrogen-high', 252500), {
    limit: 512000,
    inferredFrom: 'gemini4-512k',
  });
  assert.deepEqual(inferContextLimit('gemini-4-neon-high', 600000), {
    limit: 1000000,
    inferredFrom: 'gemini4-1m',
  });
});

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildTestZip(entries, { deflate = false } = {}) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const [name, raw] of Object.entries(entries)) {
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const compData = deflate ? deflateRawSync(data) : data;
    const method = deflate ? 8 : 0;
    const crc = crc32(data);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compData.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    localChunks.push(local, compData);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compData.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    centralChunks.push(central);
    offset += local.length + compData.length;
  }

  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localChunks, centralBuf, eocd]);
}

test('context-telemetry updater compareSemver, validateDownloadUrl, and Zip-Slip guard', () => {
  assert.equal(compareSemver('0.8.0', '0.7.0'), 1);
  assert.equal(compareSemver('v0.7.0', '0.7.0'), 0);

  assert.equal(validateDownloadUrl('https://github.com/abosstt/antigravity-context-telemetry/releases/download/v0.8.0/pkg.zip').ok, true);
  assert.equal(validateDownloadUrl('https://github.com/other/repo/releases/download/v1.0.0/pkg.zip').ok, false);
  assert.equal(validateDownloadUrl('http://github.com/abosstt/antigravity-context-telemetry/pkg.zip').ok, false);

  const badZip = buildTestZip({ '../evil.txt': 'x' });
  assert.throws(() => extractZipBuffer(badZip), /Zip-Slip|不安全/);
});

test('context-telemetry updater checkForUpdates supports skip, mute, and manual fallback', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ct-upd-check-'));
  try {
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v0.8.0',
        html_url: 'https://github.com/abosstt/antigravity-context-telemetry/releases/tag/v0.8.0',
        body: 'Release v0.8.0',
        assets: [],
      }),
    });

    const first = await checkForUpdates({ currentVersion: '0.7.0', dataDir, fetchFn: mockFetch });
    assert.equal(first.hasUpdate, true);
    assert.equal(first.showBadge, true);

    const skipped = setUpdatePrefs({ dataDir, currentVersion: '0.7.0', ignoredVersion: '0.8.0' });
    assert.equal(skipped.isVersionIgnored, true);
    assert.equal(skipped.showBadge, false);

    const muted = setUpdatePrefs({ dataDir, currentVersion: '0.7.0', autoCheck: false });
    assert.equal(muted.autoCheck, false);
    const silent = await checkForUpdates({ currentVersion: '0.7.0', dataDir, force: false, silent: true, fetchFn: mockFetch });
    assert.equal(silent.skippedByPref, true);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('context-telemetry updater applyUpdate and rollbackUpdate work cleanly with backups', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ct-upd-apply-'));
  const pluginRoot = join(root, 'plugin');
  const dataDir = join(root, 'data');
  try {
    mkdirSync(join(pluginRoot, 'sidecars', 'telemetry_pane'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'context-telemetry', version: '0.7.0' }), 'utf8');
    writeFileSync(join(pluginRoot, 'sidecars', 'telemetry_pane', 'main.mjs'), '// v0.7.0\n', 'utf8');

    const pkgZip = buildTestZip({
      'antigravity-context-telemetry-main/plugin.json': JSON.stringify({ name: 'context-telemetry', version: '0.8.0' }),
      'antigravity-context-telemetry-main/sidecars/telemetry_pane/main.mjs': '// v0.8.0\n',
    }, { deflate: true });

    const url = 'https://codeload.github.com/abosstt/antigravity-context-telemetry/zip/refs/heads/main';
    const res = await applyUpdate({
      pluginRoot,
      dataDir,
      downloadUrl: url,
      currentVersion: '0.7.0',
      fetchFn: async () => ({
        ok: true,
        status: 200,
        url,
        headers: { get: () => String(pkgZip.length) },
        arrayBuffer: async () => pkgZip.buffer.slice(pkgZip.byteOffset, pkgZip.byteOffset + pkgZip.byteLength),
      }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.toVersion, '0.8.0');
    assert.equal(readFileSync(join(pluginRoot, 'sidecars', 'telemetry_pane', 'main.mjs'), 'utf8'), '// v0.8.0\n');
    assert.equal(existsSync(res.backupDir), true);

    const rb = rollbackUpdate({ pluginRoot, dataDir });
    assert.equal(rb.ok, true);
    assert.equal(rb.restoredVersion, '0.7.0');
    assert.equal(readFileSync(join(pluginRoot, 'sidecars', 'telemetry_pane', 'main.mjs'), 'utf8'), '// v0.7.0\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
