import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, normalize } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PROCESS_TTL_MS = 4000;
const PROCESS_TIMEOUT_MS = 2500;

const textCache = new Map();
let cachedProcSnapshot = { at: 0, error: '', processes: [], sidecarProcCount: 0, hostCount: 0, hostStartMs: 0 };
let inFlightProcQuery = null;

function readCachedFile(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    const key = `${Math.round(st.mtimeMs)}:${st.size}`;
    const hit = textCache.get(filePath);
    if (hit && hit.key === key) return hit.raw;
    const raw = readFileSync(filePath, 'utf-8');
    const rec = { key, raw, mtimeMs: st.mtimeMs };
    textCache.set(filePath, rec);
    if (textCache.size > 128) {
      const oldest = textCache.keys().next().value;
      if (oldest) textCache.delete(oldest);
    }
    return raw;
  } catch {
    return null;
  }
}

function readJsonCached(filePath) {
  const raw = readCachedFile(filePath);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function safeReaddirWithTypes(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function resolveRuntimeRoots() {
  let appDataRoot = join(homedir(), '.gemini', 'antigravity');
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        appDataRoot = dirname(d);
        break;
      }
    }
  }
  const geminiRoot = dirname(appDataRoot);
  const configRoot = join(geminiRoot, 'config');
  return { geminiRoot, appDataRoot, configRoot };
}

export function parseSkillFrontmatter(mdText) {
  const text = String(mdText || '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return { name: '', description: '' };
  const lines = m[1].split(/\r?\n/);
  const result = { name: '', description: '' };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if (key !== 'name' && key !== 'description') continue;

    if (val === '>-' || val === '>' || val === '|-' || val === '|') {
      const parts = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (!lines[j].trim()) continue;
        if (!/^\s+/.test(lines[j])) break;
        parts.push(lines[j].trim());
        i = j;
      }
      val = parts.join(' ');
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result[key] = val.trim();
  }
  return result;
}

function extractMcpMatchTokens(serverCfg) {
  const tokens = [];
  const cmd = String(serverCfg?.command || '').trim();
  const args = Array.isArray(serverCfg?.args) ? serverCfg.args : [];
  if (cmd) {
    const cleanCmd = cmd.replace(/\\/g, '/').toLowerCase();
    const base = basename(cleanCmd).replace(/\.exe$/i, '');
    const isGenericRunner = /^(node|node\.exe|python|python3|pwsh|powershell|cmd|npx|uv|uvx|npx\.cmd)$/i.test(basename(cleanCmd));
    if (!isGenericRunner && base.length >= 2) {
      tokens.push(base);
    }
  }
  for (const rawArg of args) {
    const a = String(rawArg || '').trim();
    if (!a || a.startsWith('-')) continue;
    const cleanArg = a.replace(/\\/g, '/').toLowerCase();
    if (cleanArg.includes('/') || cleanArg.includes('.')) {
      tokens.push(cleanArg);
      const b = basename(cleanArg);
      if (b.length >= 3) tokens.push(b);
    }
  }
  return [...new Set(tokens)];
}

export function matchMcpServerProcess(serverCfg, procs) {
  const tokens = extractMcpMatchTokens(serverCfg);
  if (!tokens.length) return [];
  const matches = [];
  for (const p of procs || []) {
    if (!p || !p.underAgy) continue;
    const lowCmd = String(p.cmd || '').replace(/\\/g, '/').toLowerCase();
    const lowName = String(p.name || '').toLowerCase();
    if (lowCmd.includes('register_loader.js') || lowName === 'powershell.exe' || lowName === 'conhost.exe') {
      continue;
    }
    const hit = tokens.some((tok) => lowCmd.includes(tok) || lowName.includes(tok));
    if (hit) matches.push(p);
  }
  return matches;
}

async function queryAntigravityProcesses(force = false) {
  const now = Date.now();
  if (!force && cachedProcSnapshot.at > 0 && now - cachedProcSnapshot.at < PROCESS_TTL_MS) {
    return cachedProcSnapshot;
  }
  if (inFlightProcQuery) return inFlightProcQuery;
  if (process.platform !== 'win32') {
    cachedProcSnapshot = { at: now, error: '', processes: [], sidecarProcCount: 0, hostCount: 0, hostStartMs: 0 };
    return cachedProcSnapshot;
  }

  const psScript = `
$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,CreationDate
$byPid = @{}
foreach ($p in $all) { $byPid[[int]$p.ProcessId] = $p }
$hostProcs = @($all | Where-Object { $_.Name -like 'language_server*' })
$hosts = @($hostProcs | ForEach-Object { [int]$_.ProcessId })
$hostStartMs = 0
foreach ($hp in $hostProcs) {
  if ($hp.CreationDate) {
    try {
      $ms = ([DateTimeOffset]$hp.CreationDate).ToUnixTimeMilliseconds()
      if ($ms -gt $hostStartMs) { $hostStartMs = $ms }
    } catch {}
  }
}
$out = @(foreach ($p in $all) {
  $pidInt = [int]$p.ProcessId
  if ($pidInt -eq $PID) { continue }
  $name = [string]$p.Name
  if ($name -eq 'conhost.exe') { continue }
  $cur = $pidInt
  $underAgy = $false
  for ($depth = 0; $depth -lt 10; $depth++) {
    if ($hosts -contains $cur) { $underAgy = $true; break }
    $node = $byPid[$cur]
    if (-not $node -or [int]$node.ParentProcessId -le 0 -or [int]$node.ParentProcessId -eq $cur) { break }
    $cur = [int]$node.ParentProcessId
  }
  if (-not $underAgy) { continue }
  $cmd = [string]$p.CommandLine
  if ($cmd.Length -gt 240) { $cmd = $cmd.Substring(0, 240) }
  [pscustomobject]@{
    pid = $pidInt
    ppid = [int]$p.ParentProcessId
    name = $name
    underAgy = $true
    cmd = $cmd
  }
})
@{ hostCount = $hosts.Count; hostStartMs = $hostStartMs; items = $out } | ConvertTo-Json -Compress -Depth 3
`.trim();

  inFlightProcQuery = (async () => {
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { windowsHide: true, timeout: PROCESS_TIMEOUT_MS, maxBuffer: 512 * 1024 },
      );
      const parsed = JSON.parse(String(stdout || '{}').trim() || '{}');
      const items = Array.isArray(parsed.items)
        ? parsed.items
        : (parsed.items ? [parsed.items] : []);
      const sidecarProcCount = items.filter((p) => String(p.cmd || '').includes('register_loader.js')).length;
      cachedProcSnapshot = {
        at: Date.now(),
        error: '',
        processes: items,
        sidecarProcCount,
        hostCount: Number(parsed.hostCount) || 0,
        hostStartMs: Number(parsed.hostStartMs) || 0,
      };
    } catch (err) {
      cachedProcSnapshot = {
        ...cachedProcSnapshot,
        at: Date.now(),
        error: err?.message || 'process probe failed',
      };
    } finally {
      inFlightProcQuery = null;
    }
    return cachedProcSnapshot;
  })();

  return inFlightProcQuery;
}

export function getLanguageServerStartMs() {
  return cachedProcSnapshot.hostStartMs || 0;
}

export async function ensureLanguageServerStartMs() {
  if (cachedProcSnapshot.at > 0) return cachedProcSnapshot.hostStartMs || 0;
  const snap = await queryAntigravityProcesses(false);
  return snap?.hostStartMs || 0;
}

function readPluginManifest(pluginDir) {
  const candidates = [
    join(pluginDir, 'plugin.json'),
    join(pluginDir, '.antigravity-plugin', 'plugin.json'),
    join(pluginDir, '.gemini-plugin', 'plugin.json'),
  ];
  for (const p of candidates) {
    const data = readJsonCached(p);
    if (data) return data;
  }
  return null;
}

function scanSkillsInDir(skillsDir, source, targetMap) {
  for (const entry of safeReaddirWithTypes(skillsDir)) {
    if (!entry.isDirectory()) continue;
    const skillDir = join(skillsDir, entry.name);
    const mdPath = join(skillDir, 'SKILL.md');
    const raw = readCachedFile(mdPath);
    if (!raw) continue;
    const fm = parseSkillFrontmatter(raw);
    const name = fm.name || entry.name;
    const desc = String(fm.description || '').replace(/\s+/g, ' ').trim();
    targetMap.set(name, {
      name,
      dirName: entry.name,
      description: desc.length > 140 ? `${desc.slice(0, 140)}…` : desc,
      source,
      path: mdPath,
    });
  }
}

export async function detectRuntimeEnvironment({ force = false, currentSidecarId = 'context-telemetry/telemetry_pane' } = {}) {
  const { appDataRoot, configRoot } = resolveRuntimeRoots();
  const procSnap = await queryAntigravityProcesses(force);
  const configJson = readJsonCached(join(configRoot, 'config.json')) || {};
  const pluginOverrides = configJson.plugins && typeof configJson.plugins === 'object' ? configJson.plugins : {};
  const registeredSidecars = configJson.sidecars && typeof configJson.sidecars === 'object' ? configJson.sidecars : {};

  // 1. Discover plugins & their enabled state + sidecars + plugin skills + plugin MCP configs
  const plugins = [];
  const pluginMcpSources = [];
  const skillsMap = new Map();
  const enabledSidecarIds = new Set();

  const pluginRoots = [
    { dir: join(appDataRoot, 'builtin', 'plugins'), builtin: true },
    { dir: join(configRoot, 'plugins'), builtin: false },
  ];

  // Built-in skills first (lowest precedence; global/plugin/workspace overwrite cleanly).
  scanSkillsInDir(join(appDataRoot, 'builtin', 'skills'), 'builtin', skillsMap);

  for (const root of pluginRoots) {
    for (const entry of safeReaddirWithTypes(root.dir)) {
      if (!entry.isDirectory()) continue;
      const pDir = join(root.dir, entry.name);
      const manifest = readPluginManifest(pDir);
      if (!manifest) continue;
      const override = pluginOverrides[entry.name];
      const enabled = typeof override?.enabled === 'boolean'
        ? override.enabled
        : !(manifest.disabled === true);

      const sidecars = [];
      for (const sc of safeReaddirWithTypes(join(pDir, 'sidecars'))) {
        if (!sc.isDirectory()) continue;
        const scJson = readJsonCached(join(pDir, 'sidecars', sc.name, 'sidecar.json'));
        if (!scJson) continue;
        const scId = `${entry.name}/${sc.name}`;
        if (enabled && Object.prototype.hasOwnProperty.call(registeredSidecars, scId)) {
          enabledSidecarIds.add(scId);
        }
        const isSelf = scId === currentSidecarId;
        const logExists = existsSync(join(appDataRoot, 'sidecar_data', entry.name, sc.name, 'logs', 'sidecar.log'));
        sidecars.push({
          id: scId,
          displayName: scJson.display_name || sc.name,
          alive: enabled && isSelf,
          logExists,
          enabled,
          self: isSelf,
        });
      }

      if (enabled) {
        const pluginMcp = readJsonCached(join(pDir, 'mcp_config.json'));
        if (pluginMcp) {
          pluginMcpSources.push({ source: `plugin:${entry.name}`, data: pluginMcp });
        }
        scanSkillsInDir(join(pDir, 'skills'), `plugin:${entry.name}`, skillsMap);
      }

      plugins.push({
        name: entry.name,
        displayName: manifest.displayName || manifest.name || entry.name,
        version: manifest.version || '',
        builtin: root.builtin,
        enabled,
        hasHooks: existsSync(join(pDir, 'hooks.json')),
        sidecars,
      });
    }
  }

  for (const pl of plugins) {
    for (const sc of pl.sidecars) {
      if (!sc.self && sc.enabled && sc.logExists && procSnap.sidecarProcCount >= Math.max(1, enabledSidecarIds.size)) {
        sc.alive = true;
      }
      delete sc.logExists;
      delete sc.enabled;
    }
  }

  // Global custom skills overwrite lower priority by name.
  scanSkillsInDir(join(configRoot, 'skills'), 'global', skillsMap);

  // 2. Discover MCP mounted schemas under antigravity/mcp/<serverName>/
  const mountedMcpDir = join(appDataRoot, 'mcp');
  const mountedMap = new Map();
  for (const entry of safeReaddirWithTypes(mountedMcpDir)) {
    if (!entry.isDirectory()) continue;
    const files = safeReaddirWithTypes(join(mountedMcpDir, entry.name)).map((f) => f.name);
    const tools = files
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.replace(/\.json$/i, ''))
      .sort();
    mountedMap.set(entry.name, {
      registered: true,
      tools,
      hasInstructions: files.includes('instructions.md'),
    });
  }

  // 3. Merge configured MCP servers (global mcp_config.json + enabled plugins) & mounted folders
  const mcpServersMap = new Map();
  const ingestMcpConfig = (source, rawCfg) => {
    const servers = rawCfg?.mcpServers && typeof rawCfg.mcpServers === 'object' ? rawCfg.mcpServers : {};
    for (const [name, cfg] of Object.entries(servers)) {
      if (!cfg || typeof cfg !== 'object') continue;
      const transport = (cfg.url || cfg.serverUrl) ? 'http' : 'stdio';
      const mount = mountedMap.get(name);
      const disabled = cfg.disabled === true;
      const matched = (!disabled && transport === 'stdio') ? matchMcpServerProcess(cfg, procSnap.processes) : [];
      const alive = matched.length > 0;
      const registered = Boolean(mount?.registered);

      let status = 'stopped';
      if (disabled) status = 'disabled';
      else if (transport === 'http') status = registered ? 'registered' : 'remote';
      else if (alive) status = 'alive';
      else if (registered) status = 'registered';

      mcpServersMap.set(name, {
        name,
        source,
        transport,
        disabled,
        configured: true,
        registered,
        alive,
        pids: matched.map((m) => m.pid),
        tools: mount?.tools || [],
        status,
        commandLabel: transport === 'stdio' ? basename(String(cfg.command || '')) : 'remote-http',
      });
    }
  };

  ingestMcpConfig('global', readJsonCached(join(configRoot, 'mcp_config.json')));
  for (const pMcp of pluginMcpSources) {
    ingestMcpConfig(pMcp.source, pMcp.data);
  }
  for (const [name, mount] of mountedMap.entries()) {
    if (mcpServersMap.has(name)) continue;
    mcpServersMap.set(name, {
      name,
      source: 'managed',
      transport: 'managed',
      disabled: false,
      configured: false,
      registered: true,
      alive: false,
      pids: [],
      tools: mount.tools,
      status: 'registered',
      commandLabel: '',
    });
  }

  return {
    checkedAt: Date.now(),
    hostCount: procSnap.hostCount,
    sidecarProcCount: procSnap.sidecarProcCount,
    procError: procSnap.error || '',
    mcpServers: [...mcpServersMap.values()].sort((a, b) => Number(b.alive) - Number(a.alive) || Number(b.registered) - Number(a.registered) || a.name.localeCompare(b.name)),
    plugins: plugins.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name)),
    skills: [...skillsMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export function mergeSessionTelemetry(runtimeSnapshot, telemetry) {
  const usedList = Array.isArray(telemetry?.sessionTools?.used) ? telemetry.sessionTools.used : [];
  const activeKeySet = new Set(Array.isArray(telemetry?.sessionTools?.activeKeys) ? telemetry.sessionTools.activeKeys : []);
  const latestKeySet = new Set(Array.isArray(telemetry?.sessionTools?.latestTurnKeys) ? telemetry.sessionTools.latestTurnKeys : []);
  const isTurnActive = Boolean(telemetry?.activeRequest);

  const usedSkillMap = new Map();
  const usedMcpServerMap = new Map();
  const usedBuiltins = [];
  const usedSubagents = [];

  for (const item of usedList) {
    const entry = {
      ...item,
      inActiveTurn: isTurnActive && activeKeySet.has(item.key),
      inLatestTurn: latestKeySet.has(item.key),
    };
    if (item.kind === 'skill') {
      usedSkillMap.set(item.label, entry);
    } else if (item.kind === 'mcp') {
      const srv = item.server || 'unknown';
      const cur = usedMcpServerMap.get(srv) || { count: 0, inActiveTurn: false, tools: [] };
      cur.count += item.count;
      if (entry.inActiveTurn) cur.inActiveTurn = true;
      cur.tools.push({ label: item.label, count: item.count });
      usedMcpServerMap.set(srv, cur);
    } else if (item.kind === 'subagent') {
      usedSubagents.push(entry);
    } else {
      usedBuiltins.push(entry);
    }
  }

  const mcpServers = (runtimeSnapshot.mcpServers || []).map((srv) => {
    const usage = usedMcpServerMap.get(srv.name);
    return {
      ...srv,
      usedInSession: Boolean(usage),
      inActiveTurn: Boolean(usage?.inActiveTurn),
      callCount: usage?.count || 0,
      calledTools: usage?.tools || [],
    };
  });

  // Include any MCP server called in session transcripts that isn't configured locally anymore.
  for (const [srvName, usage] of usedMcpServerMap.entries()) {
    if (!mcpServers.some((s) => s.name === srvName)) {
      mcpServers.push({
        name: srvName,
        source: 'session',
        transport: 'unknown',
        disabled: false,
        configured: false,
        registered: false,
        alive: false,
        pids: [],
        tools: usage.tools.map((t) => t.label),
        status: 'session-only',
        usedInSession: true,
        inActiveTurn: usage.inActiveTurn,
        callCount: usage.count,
        calledTools: usage.tools,
      });
    }
  }

  const normWin = (p) => String(p || '').replace(/\//g, '\\').toLowerCase();
  const consumedSkills = new Set();
  const findSkillUsage = (sk) => {
    const skNorm = normWin(sk.path);
    for (const [k, usage] of usedSkillMap.entries()) {
      const pathMatch = skNorm && (usage.details || []).some((d) => normWin(d) === skNorm);
      if (pathMatch || k === sk.name || k === sk.dirName) {
        consumedSkills.add(k);
        return usage;
      }
    }
    return null;
  };

  const skills = (runtimeSnapshot.skills || []).map((sk) => {
    const usage = findSkillUsage(sk);
    return {
      ...sk,
      usedInSession: Boolean(usage),
      inActiveTurn: Boolean(usage?.inActiveTurn),
      inLatestTurn: Boolean(usage?.inLatestTurn),
      callCount: usage?.count || 0,
    };
  });
  for (const [skName, usage] of usedSkillMap.entries()) {
    if (consumedSkills.has(skName)) continue;
    skills.push({
      name: skName,
      dirName: skName,
      description: '',
      source: 'session',
      path: usage.details?.[0] || '',
      usedInSession: true,
      inActiveTurn: usage.inActiveTurn,
      inLatestTurn: usage.inLatestTurn,
      callCount: usage.count,
    });
  }

  skills.sort((a, b) =>
    Number(b.inActiveTurn) - Number(a.inActiveTurn) ||
    Number(b.usedInSession) - Number(a.usedInSession) ||
    b.callCount - a.callCount ||
    a.name.localeCompare(b.name)
  );

  return {
    ...runtimeSnapshot,
    isTurnActive,
    mcpServers,
    skills,
    usedSubagents,
    usedBuiltins,
    counts: {
      aliveMcp: mcpServers.filter((m) => m.alive || m.registered).length,
      totalMcp: mcpServers.length,
      usedSkills: skills.filter((s) => s.usedInSession).length,
      totalSkills: skills.length,
      enabledPlugins: (runtimeSnapshot.plugins || []).filter((p) => p.enabled).length,
      usedToolTypes: usedBuiltins.length + usedSubagents.length,
    },
  };
}
