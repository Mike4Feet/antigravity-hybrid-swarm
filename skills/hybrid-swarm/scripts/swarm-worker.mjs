#!/usr/bin/env node
/**
 * swarm-worker.mjs (v0.2.2)
 *
 * Zero-dependency dual-backend runner with two-layer (`agents` + `tasks`) routing
 * bridging Antigravity Swarm to:
 *   1. OpenAI Codex CLI (`backend: "codex"` -> `codex exec` / `codex exec resume`)
 *   2. Antigravity CLI  (`backend: "agy"`   -> `agy --input-format stream-json --output-format stream-json --settings <tmp>`)
 *
 * Key guarantees:
 * - Supports direct `apiKey` and `baseUrl` in `profiles.json` (instant apply,
 *   no App restart) while keeping env vars (`SWARM_AGY_API_KEY`, etc.) and CLI
 *   flags higher priority: CLI flag > env var > profiles.json.
 * - API keys are passed strictly via child process memory (`env`) and masked in
 *   every log, `profiles`, `doctor`, and `result.json` output.
 * - Never touches global `~/.gemini/antigravity-cli/settings.json` or desktop
 *   App OAuth sessions; fails fast if an `agy` API key is missing.
 * - Stdin prompt delivery with immediate EOF close + UTF-8 BOM stripping.
 * - Built-in 0-token Idle Watchdog (`--idle-timeout <sec>`), killing hung
 *   child process trees cleanly with exit code 124.
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PROFILES_PATH = path.join(SKILL_ROOT, 'profiles.json');
const DEFAULT_SCHEMA_PATH = path.join(SKILL_ROOT, 'schemas', 'worker-report.schema.json');

const BOOLEAN_FLAGS = new Set([
  'structured',
  'ephemeral',
  'disable-mcp',
  'dangerously-bypass',
  'subagents',
  'no-subagents',
  'json-result',
  'dry-run',
  'purge-runs',
  'public-only',
  'help',
]);

const SWARM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TASK_OVERRIDABLE_KEYS = [
  'model',
  'effort',
  'sandbox',
  'approvalPolicy',
  'trust',
  'skipGitRepoCheck',
  'subagents',
  'disableMcp',
  'dangerouslyBypass',
  'dangerouslySkipPermissions',
  'toolPermission',
  'allowNonWorkspaceAccess',
  'idleTimeoutSec',
  'apiKey',
  'baseUrl',
  'apiKeyEnvs',
  'baseUrlEnvs',
  'customModelName',
  'registerCustomModel',
  'toolFormatterType',
  'maxTokens',
  'modelFeatures',
];

function stripBom(str) {
  return typeof str === 'string' ? str.replace(/^\uFEFF/, '') : str;
}

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function maskSecret(val) {
  if (!val || typeof val !== 'string') return '(unset)';
  const s = val.trim();
  if (s.length === 0) return '(unset)';
  if (s.length <= 8) return '***';
  return `***${s.slice(-4)}`;
}

function loadProfiles(profilesPath) {
  const resolved = path.resolve(profilesPath || DEFAULT_PROFILES_PATH);
  if (!fs.existsSync(resolved)) {
    const examplePath = path.join(path.dirname(resolved), 'profiles.example.json');
    const hint = fs.existsSync(examplePath)
      ? ` Copy "${examplePath}" to "${resolved}" and fill in your models / API settings.`
      : '';
    throw new Error(`Profiles file not found: ${resolved}.${hint}`);
  }
  const raw = stripBom(fs.readFileSync(resolved, 'utf8'));
  const config = JSON.parse(raw);
  if (!config.agents || typeof config.agents !== 'object') {
    throw new Error(`Invalid profiles.json (${resolved}): missing top-level "agents" object.`);
  }
  if (!config.tasks || typeof config.tasks !== 'object') {
    throw new Error(`Invalid profiles.json (${resolved}): missing top-level "tasks" object.`);
  }
  return { path: resolved, config };
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
    } else if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i++;
    } else {
      throw new Error(`Flag --${key} requires a value.`);
    }
  }
  return { positional, flags };
}

function makeRunId(label) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
  const rand = crypto.randomBytes(3).toString('hex');
  const safe = String(label || 'worker').replace(/[^a-zA-Z0-9_-]/g, '');
  return `${stamp}-${safe}-${rand}`;
}

async function readPrompt(flags) {
  if (flags['prompt-file']) {
    const p = path.resolve(expandHome(flags['prompt-file']));
    return stripBom(fs.readFileSync(p, 'utf8'));
  }
  if (typeof flags.prompt === 'string' && flags.prompt.length > 0) {
    return stripBom(flags.prompt);
  }
  if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
    }
    const text = stripBom(Buffer.concat(chunks).toString('utf8'));
    if (text.trim().length > 0) return text;
  }
  throw new Error('No prompt provided. Use --prompt-file <path>, --prompt <text>, or pipe stdin.');
}

function truncate(str, maxLen) {
  if (!str) return '';
  return str.length > maxLen ? str.slice(0, maxLen - 3) + '...' : str;
}

function resolveEnvFirst(names) {
  for (const name of names || []) {
    if (!name) continue;
    const val = process.env[name];
    if (typeof val === 'string' && val.trim().length > 0) {
      return { name, value: val.trim() };
    }
  }
  return null;
}

function resolveAgyApiKey(flags, cfg) {
  if (flags['api-key-env']) {
    const val = process.env[flags['api-key-env']];
    if (typeof val === 'string' && val.trim().length > 0) {
      return { value: val.trim(), source: `env:${flags['api-key-env']}` };
    }
    return null;
  }
  const envNames = cfg.apiKeyEnvs || ['SWARM_AGY_API_KEY', 'GEMINI_API_KEY'];
  // Dedicated SWARM_* env vars override profiles.json; generic GEMINI_API_KEY is a fallback only if profiles.json is blank.
  const dedicatedEnvs = envNames.filter((n) => n.startsWith('SWARM_'));
  const fallbackEnvs = envNames.filter((n) => !n.startsWith('SWARM_'));

  const fromDedicated = resolveEnvFirst(dedicatedEnvs);
  if (fromDedicated) {
    return { value: fromDedicated.value, source: `env:${fromDedicated.name}` };
  }
  if (typeof cfg.apiKey === 'string' && cfg.apiKey.trim().length > 0) {
    return { value: cfg.apiKey.trim(), source: 'profiles.json' };
  }
  const fromFallback = resolveEnvFirst(fallbackEnvs);
  if (fromFallback) {
    return { value: fromFallback.value, source: `env:${fromFallback.name}` };
  }
  return null;
}

function resolveAgyBaseUrl(flags, cfg) {
  let raw = '';
  let source = 'default';
  if (typeof flags['base-url'] === 'string' && flags['base-url'].trim().length > 0) {
    raw = flags['base-url'].trim();
    source = 'cli:--base-url';
  } else if (flags['base-url-env']) {
    const v = process.env[flags['base-url-env']];
    if (typeof v === 'string' && v.trim().length > 0) {
      raw = v.trim();
      source = `env:${flags['base-url-env']}`;
    }
  } else {
    const envNames = cfg.baseUrlEnvs || ['SWARM_AGY_BASE_URL', 'GOOGLE_GEMINI_BASE_URL'];
    const dedicatedEnvs = envNames.filter((n) => n.startsWith('SWARM_'));
    const fallbackEnvs = envNames.filter((n) => !n.startsWith('SWARM_'));

    const fromDedicated = resolveEnvFirst(dedicatedEnvs);
    if (fromDedicated) {
      raw = fromDedicated.value;
      source = `env:${fromDedicated.name}`;
    } else if (typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim().length > 0) {
      raw = cfg.baseUrl.trim();
      source = 'profiles.json';
    } else {
      const fromFallback = resolveEnvFirst(fallbackEnvs);
      if (fromFallback) {
        raw = fromFallback.value;
        source = `env:${fromFallback.name}`;
      }
    }
  }

  let normalized = raw.replace(/\/+$/, '');
  let strippedV1Beta = false;
  if (/\/v1beta$/i.test(normalized)) {
    normalized = normalized.replace(/\/v1beta$/i, '');
    strippedV1Beta = true;
  }
  return { value: normalized, source, strippedV1Beta };
}

function mergeAgentAndTask(agentCfg, taskCfg) {
  const merged = { ...agentCfg };
  if (taskCfg && typeof taskCfg === 'object') {
    for (const k of TASK_OVERRIDABLE_KEYS) {
      if (taskCfg[k] !== undefined) {
        merged[k] = taskCfg[k];
      }
    }
  }
  return merged;
}

function resolveExecutionTarget({ flags, profilesConfig, prevRun }) {
  const aliases = profilesConfig.roleAliases || {};
  let requestedTask = null;

  if (flags.task) {
    requestedTask = flags.task;
  } else if (flags.role) {
    requestedTask = aliases[flags.role] || flags.role;
  } else if (prevRun?.task) {
    requestedTask = prevRun.task;
  } else if (prevRun?.role) {
    requestedTask = aliases[prevRun.role] || prevRun.role;
  } else if (!flags.agent && !prevRun?.agent) {
    requestedTask = 'implement';
  }

  let taskCfg = null;
  if (requestedTask) {
    taskCfg = profilesConfig.tasks?.[requestedTask];
    if (!taskCfg) {
      const validTasks = Object.keys(profilesConfig.tasks || {}).join(', ');
      const validAliases = Object.keys(aliases).join(', ');
      throw new Error(
        `Unknown task/role "${flags.task || flags.role || requestedTask}". Available tasks: [${validTasks}]${validAliases ? `; aliases: [${validAliases}]` : ''}.`
      );
    }
  }

  const agentName = flags.agent || taskCfg?.agent || prevRun?.agent;
  if (!agentName) {
    throw new Error('Could not resolve target agent. Specify --task <task> or --agent <agent>.');
  }
  const agentCfg = profilesConfig.agents?.[agentName];
  if (!agentCfg) {
    const validAgents = Object.keys(profilesConfig.agents || {}).join(', ');
    throw new Error(`Unknown agent "${agentName}". Available agents: [${validAgents}].`);
  }

  const effectiveCfg = mergeAgentAndTask(agentCfg, taskCfg);
  const backend = flags.backend || effectiveCfg.backend;

  if (backend === 'antigravity') {
    throw new Error(
      `Task "${requestedTask || '(direct)'}" routes to agent "${agentName}" (backend=antigravity, model="${effectiveCfg.model}"). This task runs natively inside Antigravity Swarm—do not invoke swarm-worker.mjs for it.`
    );
  }
  if (prevRun?.backend && prevRun.backend !== backend) {
    throw new Error(
      `Cannot resume run "${prevRun.run_id}" (backend=${prevRun.backend}) using backend "${backend}" (task=${requestedTask || '(direct)'}).`
    );
  }

  return {
    taskName: requestedTask,
    taskCfg,
    agentName,
    agentCfg,
    effectiveCfg,
    backend,
  };
}

function collectGitEvidence(cwd) {
  const runGit = (args) => {
    const res = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (res.error || res.status !== 0) return null;
    return (res.stdout || '').trim();
  };

  const inside = runGit(['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') {
    return { is_git_repo: false };
  }

  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']) || '';
  const head = runGit(['rev-parse', '--short', 'HEAD']) || '';
  const statusShort = runGit(['status', '--short']) || '';
  const diffStat = runGit(['diff', '--stat', 'HEAD']) ?? runGit(['diff', '--stat']) ?? '';

  return {
    is_git_repo: true,
    branch,
    head,
    status_short: statusShort,
    diff_stat: diffStat,
  };
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function formatDurationCompact(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return m > 0 ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`;
}

function writeRunningMarker(runDir, payload) {
  try {
    fs.writeFileSync(path.join(runDir, '_running.json'), JSON.stringify(payload, null, 2), 'utf8');
  } catch {
    // non-fatal
  }
}

function removeRunningMarker(runDir) {
  try {
    const p = path.join(runDir, '_running.json');
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {
    // non-fatal
  }
}

function formatLocalTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    '-',
    pad(date.getMonth() + 1),
    '-',
    pad(date.getDate()),
    ' ',
    pad(date.getHours()),
    ':',
    pad(date.getMinutes()),
    ':',
    pad(date.getSeconds()),
  ].join('');
}

function summarizeCommandPreview(cmd) {
  if (!cmd) return '';
  const encMatch = cmd.match(/-EncodedCommand\s+([A-Za-z0-9+/=]+)/i);
  if (encMatch) {
    try {
      const decoded = Buffer.from(encMatch[1], 'base64')
        .toString('utf16le')
        .replace(/^\uFEFF/, '')
        .replace(/\r?\n+/g, '; ')
        .replace(/\s+/g, ' ')
        .trim();
      if (decoded.length > 0) {
        return `pwsh: ${truncate(decoded, 110)}`;
      }
    } catch {
      // fall through to raw preview
    }
  }
  return truncate(cmd.replace(/\s+/g, ' ').trim(), 120);
}

function extractReasoningHeadline(text) {
  if (!text || typeof text !== 'string') return null;
  const boldMatches = [...text.matchAll(/\*\*([^*]+)\*\*/g)]
    .map((m) => m[1].trim())
    .filter(Boolean);
  if (boldMatches.length > 0) {
    return truncate(boldMatches[boldMatches.length - 1], 100);
  }
  const firstLine = text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  return firstLine ? truncate(firstLine, 100) : null;
}

function formatProgressLineForLog(ev, backend) {
  if (!ev || typeof ev !== 'object') return null;
  if (backend === 'agy') {
    if (ev.event === 'init') {
      return `[init] session=${ev.conversation_id || '(pending)'} model=${ev.init?.model || '-'}`;
    }
    if (ev.event === 'step_update' && ev.step_update) {
      const su = ev.step_update;
      const stepTag = su.step_index !== undefined ? `[#${su.step_index}] ` : '';
      if (su.step_type === 'tool') {
        const name = su.tool_name || su.tool_info?.name || 'tool';
        const cmdArg = su.tool_info?.parameters?.CommandLine;
        const detail = cmdArg ? ` ${summarizeCommandPreview(cmdArg)}` : '';
        const err = su.tool_info?.error?.message ? ` err=${truncate(su.tool_info.error.message, 80)}` : '';
        if (su.state === 'ACTIVE') return `${stepTag}[tool:start] ${name}${detail}`;
        if (su.state === 'DONE') {
          const dur = su.duration_seconds !== undefined ? ` ${su.duration_seconds.toFixed(1)}s` : '';
          return `${stepTag}[tool:done${dur}] ${name}${detail}${err}`;
        }
      }
      if (su.step_type === 'agent_response' && su.state === 'DONE' && su.text_delta) {
        return `${stepTag}[msg] ${truncate(su.text_delta.replace(/\s+/g, ' '), 120)}`;
      }
    }
    if (ev.event === 'result' && ev.result) {
      return `[result] status=${ev.result.status} turns=${ev.result.num_turns ?? 0}`;
    }
    return null;
  }

  // Codex JSONL
  if (ev.type === 'thread.started' && ev.thread_id) {
    return `[init] session=${ev.thread_id}`;
  }
  if (ev.type === 'turn.failed') {
    return `[error] turn failed: ${truncate(ev.error?.message || JSON.stringify(ev.error || ev), 120)}`;
  }
  if (ev.type === 'error') {
    return `[error] ${truncate(ev.message || JSON.stringify(ev), 120)}`;
  }
  if (ev.item) {
    const it = ev.item;
    const m = it.id ? String(it.id).match(/(\d+)$/) : null;
    const stepTag = m ? `[#${m[1]}] ` : '';
    if (ev.type === 'item.completed' && it.type === 'reasoning' && it.text) {
      const headline = extractReasoningHeadline(it.text);
      return headline ? `${stepTag}[focus] ${headline}` : null;
    }
    if (ev.type === 'item.started' && it.type === 'command_execution' && it.command) {
      return `${stepTag}[cmd:start] ${summarizeCommandPreview(it.command)}`;
    }
    if (ev.type === 'item.completed' && it.type === 'command_execution' && it.command) {
      const code = it.exit_code !== undefined ? ` exit=${it.exit_code}` : '';
      return `${stepTag}[cmd:done${code}] ${summarizeCommandPreview(it.command)}`;
    }
    if (ev.type === 'item.completed' && it.type === 'file_change') {
      const changes = Array.isArray(it.changes)
        ? it.changes.map((c) => `${c.kind || 'edit'}:${c.path}`).join(', ')
        : it.path || 'files updated';
      return `${stepTag}[file] ${truncate(changes, 140)}`;
    }
    if (ev.type === 'item.started' && it.type === 'mcp_tool_call') {
      return `${stepTag}[mcp:start] ${it.server || ''}/${it.tool || it.name || ''}`;
    }
    if (ev.type === 'item.completed' && it.type === 'mcp_tool_call') {
      return `${stepTag}[mcp:done] ${it.server || ''}/${it.tool || it.name || ''}`;
    }
    if (ev.type === 'item.completed' && it.type === 'agent_message' && it.text) {
      const phase = it.phase ? `:${it.phase}` : '';
      return `${stepTag}[msg${phase}] ${truncate(it.text.replace(/\s+/g, ' '), 120)}`;
    }
  }
  if (ev.type === 'turn.completed' && ev.usage) {
    const u = ev.usage;
    return `[done] in=${u.input_tokens ?? 0} cached=${u.cached_input_tokens ?? 0} out=${u.output_tokens ?? 0}`;
  }
  return null;
}

function readActiveProgress(eventsPath, progressPath, backend, tailCount = 5) {
  let recentLines = [];
  let lastActivityMs = null;

  if (progressPath && fs.existsSync(progressPath)) {
    try {
      const pstat = fs.statSync(progressPath);
      lastActivityMs = pstat.mtimeMs;
      const raw = stripBom(fs.readFileSync(progressPath, 'utf8'));
      const all = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      recentLines = all.slice(-tailCount);
    } catch {
      recentLines = [];
    }
  }

  if (!fs.existsSync(eventsPath)) {
    return {
      lastActivityMs,
      stepLabel: '-',
      focus: null,
      summary: recentLines[recentLines.length - 1] || '(no events yet)',
      recentLines,
    };
  }
  try {
    const stat = fs.statSync(eventsPath);
    if (!lastActivityMs || stat.mtimeMs > lastActivityMs) {
      lastActivityMs = stat.mtimeMs;
    }
    const size = stat.size;
    const readSize = Math.min(size, 65536);
    const fd = fs.openSync(eventsPath, 'r');
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, Math.max(0, size - readSize));
    fs.closeSync(fd);
    const lines = buf
      .toString('utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    let lastStep = null;
    let lastFocus = null;
    let lastSummary = null;
    const fallbackRecent = [];

    for (let i = lines.length - 1; i >= 0; i--) {
      let ev;
      try {
        ev = JSON.parse(lines[i]);
      } catch {
        continue;
      }

      if (recentLines.length === 0 && fallbackRecent.length < tailCount) {
        const pl = formatProgressLineForLog(ev, backend);
        if (pl) fallbackRecent.push(pl);
      }

      if (backend === 'agy') {
        if (lastStep === null && ev.step_update?.step_index !== undefined) {
          lastStep = `#${ev.step_update.step_index}`;
        }
        if (!lastFocus && ev.step_update?.step_type === 'tool') {
          const tname = ev.step_update.tool_name || ev.step_update.tool_info?.name;
          const cmdArg = ev.step_update.tool_info?.parameters?.CommandLine;
          if (tname) {
            lastFocus = cmdArg ? `${tname}: ${summarizeCommandPreview(cmdArg)}` : tname;
          }
        }
        if (!lastSummary) {
          const formatted = formatAgyEvent(ev);
          if (formatted) lastSummary = formatted;
        }
      } else {
        // Codex JSONL
        if (lastStep === null && ev.item?.id) {
          const m = String(ev.item.id).match(/(\d+)$/);
          lastStep = m ? `#${m[1]}` : String(ev.item.id);
        }
        if (!lastFocus && ev.item?.type === 'reasoning' && ev.item.text) {
          lastFocus = extractReasoningHeadline(ev.item.text);
        }
        if (!lastSummary) {
          if (ev.item?.type === 'command_execution' && ev.item.command) {
            const state = ev.type === 'item.started' ? 'start' : `done exit=${ev.item.exit_code ?? '?'}`;
            lastSummary = `[codex][cmd:${state}] ${summarizeCommandPreview(ev.item.command)}`;
          } else {
            const formatted = formatCodexEvent(ev);
            if (formatted) lastSummary = formatted;
          }
        }
      }

      if (
        lastStep !== null &&
        lastFocus &&
        lastSummary &&
        (recentLines.length > 0 || fallbackRecent.length >= tailCount)
      ) {
        break;
      }
    }

    if (recentLines.length === 0 && fallbackRecent.length > 0) {
      const mtimeTag = formatLocalTimestamp(new Date(stat.mtimeMs));
      recentLines = fallbackRecent.reverse().map((l) => `[~${mtimeTag}] ${l}`);
    }

    return {
      lastActivityMs,
      stepLabel: lastStep || '-',
      focus: lastFocus,
      summary: lastSummary || recentLines[recentLines.length - 1] || '(waiting for first formatted event)',
      recentLines,
    };
  } catch {
    return {
      lastActivityMs,
      stepLabel: '-',
      focus: null,
      summary: recentLines[recentLines.length - 1] || '(unreadable events.jsonl)',
      recentLines,
    };
  }
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

function resolveRunDir(runStoreDir, runId) {
  return path.join(expandHome(runStoreDir), runId);
}

function getLedgerStoreDir(profilesConfig) {
  return expandHome(profilesConfig.ledgerStoreDir || '~/.gemini/hybrid-swarm/ledgers');
}

function validateSwarmId(swarmId) {
  if (!swarmId) return null;
  const s = String(swarmId).trim();
  if (!SWARM_ID_RE.test(s) || s.includes('..')) {
    throw new Error(
      `Invalid --swarm-id "${swarmId}". Must start with alphanumeric, contain only [a-zA-Z0-9._-], no "..", max 80 chars.`
    );
  }
  return s;
}

function recordLedgerEntry({ profilesConfig, swarmId, runId, backend, taskName, agentName, model, sessionId, cwd, status }) {
  if (!swarmId || !sessionId) return null;
  const ledgerDir = path.join(getLedgerStoreDir(profilesConfig), swarmId);
  fs.mkdirSync(ledgerDir, { recursive: true });
  const entryPath = path.join(ledgerDir, `${runId}.json`);
  const payload = {
    swarm_id: swarmId,
    run_id: runId,
    backend,
    task: taskName || null,
    agent: agentName || null,
    model: model || null,
    session_id: sessionId,
    cwd,
    status: status || 'active',
    updated_at: new Date().toISOString(),
  };
  fs.writeFileSync(entryPath, JSON.stringify(payload, null, 2), 'utf8');
  return entryPath;
}

function readLedgerEntries(ledgerDir) {
  if (!fs.existsSync(ledgerDir)) return [];
  const entries = [];
  for (const f of fs.readdirSync(ledgerDir)) {
    if (!f.endsWith('.json') || f.startsWith('_')) continue;
    try {
      const data = JSON.parse(stripBom(fs.readFileSync(path.join(ledgerDir, f), 'utf8')));
      if (data && data.session_id) entries.push(data);
    } catch {
      // ignore malformed file
    }
  }
  return entries;
}

function loadPreviousRun(runStoreDir, runId) {
  const resultPath = path.join(resolveRunDir(runStoreDir, runId), 'result.json');
  if (!fs.existsSync(resultPath)) {
    throw new Error(`Previous run not found: ${resultPath}`);
  }
  return JSON.parse(stripBom(fs.readFileSync(resultPath, 'utf8')));
}

function formatCodexEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;

  if (ev.type === 'thread.started' && ev.thread_id) {
    return `[codex] session=${ev.thread_id}`;
  }
  if (ev.type === 'turn.failed') {
    const msg = ev.error?.message || JSON.stringify(ev.error || ev);
    return `[codex][error] turn failed: ${msg}`;
  }
  if (ev.type === 'error') {
    const msg = ev.message || JSON.stringify(ev);
    return `[codex][error] ${msg}`;
  }
  if (ev.type === 'item.started' && ev.item) {
    const it = ev.item;
    if (it.type === 'command_execution' && it.command) {
      return `[codex][cmd:start] ${truncate(it.command, 140)}`;
    }
    if (it.type === 'mcp_tool_call') {
      return `[codex][mcp:start] ${it.server || ''}/${it.tool || it.name || ''}`;
    }
    return null;
  }
  if (ev.type === 'item.completed' && ev.item) {
    const it = ev.item;
    if (it.type === 'command_execution') {
      const code = it.exit_code !== undefined ? ` exit=${it.exit_code}` : '';
      return `[codex][cmd:done${code}] ${truncate(it.command || '', 120)}`;
    }
    if (it.type === 'file_change') {
      const changes = Array.isArray(it.changes)
        ? it.changes.map((c) => `${c.kind || 'edit'}:${c.path}`).join(', ')
        : it.path || 'files updated';
      return `[codex][file] ${truncate(changes, 160)}`;
    }
    if (it.type === 'mcp_tool_call') {
      return `[codex][mcp:done] ${it.server || ''}/${it.tool || it.name || ''}`;
    }
    if (it.type === 'agent_message' && it.text) {
      const phase = it.phase ? `:${it.phase}` : '';
      return `[codex][msg${phase}] ${truncate(it.text.replace(/\s+/g, ' '), 160)}`;
    }
    return null;
  }
  if (ev.type === 'turn.completed' && ev.usage) {
    const u = ev.usage;
    return `[codex] turn completed (in=${u.input_tokens ?? 0}, cached=${u.cached_input_tokens ?? 0}, out=${u.output_tokens ?? 0}, reasoning=${u.reasoning_output_tokens ?? 0})`;
  }
  return null;
}

function formatAgyEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;

  if (ev.event === 'init') {
    const model = ev.init?.model ? ` model=${ev.init.model}` : '';
    const perm = ev.init?.permission_mode ? ` perm=${ev.init.permission_mode}` : '';
    return `[agy] session=${ev.conversation_id || '(pending)'}${model}${perm}`;
  }
  if (ev.event === 'step_update' && ev.step_update) {
    const su = ev.step_update;
    if (su.step_type === 'tool') {
      const name = su.tool_name || su.tool_info?.name || 'tool';
      const err = su.tool_info?.error?.message ? ` err=${truncate(su.tool_info.error.message, 100)}` : '';
      if (su.state === 'ACTIVE') {
        return `[agy][tool:start] ${name}`;
      }
      if (su.state === 'DONE') {
        const dur = su.duration_seconds !== undefined ? ` ${su.duration_seconds.toFixed(2)}s` : '';
        return `[agy][tool:done${dur}] ${name}${err}`;
      }
    }
    if (su.step_type === 'agent_response' && su.state === 'DONE' && su.text_delta) {
      return `[agy][msg] ${truncate(su.text_delta.replace(/\s+/g, ' '), 160)}`;
    }
    return null;
  }
  if (ev.event === 'result' && ev.result) {
    const r = ev.result;
    const u = r.usage || {};
    const err = r.error ? ` error=${truncate(r.error, 140)}` : '';
    return `[agy] result status=${r.status} turns=${r.num_turns ?? 0} (in=${u.input_tokens ?? 0}, cached=${u.cache_read_tokens ?? 0}, out=${u.output_tokens ?? 0}, thinking=${u.thinking_tokens ?? 0})${err}`;
  }
  return null;
}

function resolveIdleTimeoutSec(flags, effectiveCfg, profilesConfig) {
  if (flags['idle-timeout'] !== undefined) {
    const n = Number(flags['idle-timeout']);
    if (!Number.isFinite(n) || n < 0) {
      throw new Error(`Invalid --idle-timeout value: ${flags['idle-timeout']}`);
    }
    return n;
  }
  if (effectiveCfg.idleTimeoutSec !== undefined) return Number(effectiveCfg.idleTimeoutSec);
  if (profilesConfig.defaultIdleTimeoutSec !== undefined) return Number(profilesConfig.defaultIdleTimeoutSec);
  return 600;
}

async function runWithWatchdog({
  binary,
  args,
  cwd,
  env,
  stdinPayload,
  idleTimeoutSec,
  eventsPath,
  progressPath,
  stderrPath,
  onJsonLine,
  onSpawn,
  rawTag,
}) {
  const eventsStream = fs.createWriteStream(eventsPath, { encoding: 'utf8' });
  const progressStream = progressPath ? fs.createWriteStream(progressPath, { encoding: 'utf8' }) : null;
  const stderrStream = fs.createWriteStream(stderrPath, { encoding: 'utf8' });

  const child = spawn(binary, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });

  if (typeof onSpawn === 'function') {
    onSpawn(child.pid);
  }

  child.stdin.end(stdinPayload, 'utf8');

  let lastActivityMs = Date.now();
  let idleTimedOut = false;

  let watchdog = null;
  if (idleTimeoutSec > 0) {
    const checkIntervalMs = Math.min(5000, Math.max(500, Math.floor((idleTimeoutSec * 1000) / 4)));
    watchdog = setInterval(() => {
      const idleMs = Date.now() - lastActivityMs;
      if (idleMs >= idleTimeoutSec * 1000 && !idleTimedOut) {
        idleTimedOut = true;
        console.log(
          `[swarm-worker][watchdog] IDLE TIMEOUT after ${idleTimeoutSec}s with no output; terminating ${binary} (pid=${child.pid})...`
        );
        killProcessTree(child);
      }
    }, checkIntervalMs);
    watchdog.unref();
  }

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const rlDone = new Promise((resolve) => rl.once('close', resolve));
  rl.on('line', (line) => {
    lastActivityMs = Date.now();
    eventsStream.write(line + '\n');
    if (!line.trim()) return;
    try {
      const ev = JSON.parse(line);
      if (progressStream) {
        const pl = formatProgressLineForLog(ev, rawTag);
        if (pl) {
          progressStream.write(`[${formatLocalTimestamp()}] ${pl}\n`);
        }
      }
      onJsonLine(ev);
    } catch {
      console.log(`[${rawTag}][raw] ${truncate(line, 200)}`);
    }
  });

  let stderrTail = '';
  child.stderr.on('data', (chunk) => {
    lastActivityMs = Date.now();
    const s = chunk.toString('utf8');
    stderrStream.write(s);
    stderrTail = (stderrTail + s).slice(-4000);
  });

  const exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
  await rlDone;

  if (watchdog) clearInterval(watchdog);
  await new Promise((r) => eventsStream.end(r));
  if (progressStream) await new Promise((r) => progressStream.end(r));
  await new Promise((r) => stderrStream.end(r));

  return { exitCode, idleTimedOut, stderrTail };
}

async function executeCodexBackend({
  mode,
  flags,
  swarmId,
  taskName,
  agentName,
  effectiveCfg,
  profilesConfig,
  prevRun,
  sessionId,
  cwd,
  promptText,
  schemaPath,
  runId,
  runDir,
  eventsPath,
  progressPath,
  stderrPath,
  lastMessagePath,
  idleTimeoutSec,
  startedAtIso,
}) {
  const model = flags.model || effectiveCfg.model;
  const effort = flags.effort || effectiveCfg.effort || 'high';
  const sandbox = flags.sandbox || effectiveCfg.sandbox || 'workspace-write';
  const approvalPolicy = effectiveCfg.approvalPolicy || 'never';
  const dangerouslyBypass = Boolean(flags['dangerously-bypass'] || effectiveCfg.dangerouslyBypass);
  const disableMcp = Boolean(flags['disable-mcp'] || effectiveCfg.disableMcp);
  const codexBin = profilesConfig.binaries?.codex || 'codex';

  const args = ['exec'];
  if (mode === 'resume') {
    args.push('resume', sessionId);
  }
  if (model) args.push('-m', model);
  if (effort) args.push('--effort', effort);

  if (mode === 'run') {
    args.push('-C', cwd);
    if (dangerouslyBypass) {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else if (sandbox) {
      args.push('-s', sandbox);
    }
    const useSubagents = flags.subagents
      ? true
      : flags['no-subagents']
        ? false
        : effectiveCfg.subagents;
    if (useSubagents === false) {
      args.push('--no-subagents');
    } else if (useSubagents === true) {
      args.push('--subagents');
    }
  } else if (dangerouslyBypass) {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  }

  if (approvalPolicy) {
    args.push('-c', `approval_policy="${approvalPolicy}"`);
  }
  if (disableMcp) {
    args.push('-c', 'mcp_servers={}');
  }
  if (effectiveCfg.skipGitRepoCheck !== false) {
    args.push('--skip-git-repo-check');
  }
  if (effectiveCfg.trust !== false) {
    args.push('--trust');
  }
  if (flags.ephemeral) {
    args.push('--ephemeral');
  }
  if (schemaPath) {
    args.push('--output-schema', schemaPath);
  }
  args.push('--json', '-o', lastMessagePath, '-');

  console.log(
    `[swarm-worker] start run_id=${runId} task=${taskName || '(direct)'} agent=${agentName} backend=codex mode=${mode} model=${model} effort=${effort} sandbox=${mode === 'run' ? (dangerouslyBypass ? 'danger-full-access' : sandbox) : 'inherited'} idle_timeout=${idleTimeoutSec}s cwd=${cwd}`
  );
  if (prevRun) {
    console.log(`[swarm-worker] resuming parent_run=${prevRun.run_id} session=${sessionId}`);
  }

  let capturedSessionId = sessionId;
  let usage = null;
  let lastAgentMessage = '';
  let turnError = null;

  const runningMeta = {
    run_id: runId,
    swarm_id: swarmId || null,
    task: taskName || null,
    agent: agentName,
    backend: 'codex',
    model,
    effort,
    cwd,
    wrapper_pid: process.pid,
    child_pid: null,
    session_id: capturedSessionId || null,
    started_at: startedAtIso,
    events_path: eventsPath,
    progress_path: progressPath,
  };
  writeRunningMarker(runDir, runningMeta);

  const { exitCode, idleTimedOut, stderrTail } = await runWithWatchdog({
    binary: codexBin,
    args,
    cwd,
    env: process.env,
    stdinPayload: promptText,
    idleTimeoutSec,
    eventsPath,
    progressPath,
    stderrPath,
    rawTag: 'codex',
    onSpawn: (pid) => {
      runningMeta.child_pid = pid;
      writeRunningMarker(runDir, runningMeta);
    },
    onJsonLine: (ev) => {
      if (ev.type === 'thread.started' && ev.thread_id) {
        capturedSessionId = ev.thread_id;
        runningMeta.session_id = capturedSessionId;
        writeRunningMarker(runDir, runningMeta);
        // Record immediately so even a crashed or watchdog-killed run is tracked for cleanup.
        recordLedgerEntry({
          profilesConfig,
          swarmId,
          runId,
          backend: 'codex',
          taskName,
          agentName,
          model,
          sessionId: capturedSessionId,
          cwd,
          status: 'running',
        });
      }
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item.text) {
        lastAgentMessage = ev.item.text;
      }
      if (ev.type === 'turn.completed' && ev.usage) {
        usage = ev.usage;
      }
      if (ev.type === 'turn.failed') {
        turnError = ev.error?.message || JSON.stringify(ev.error || ev);
      }
      if (ev.type === 'error' && !turnError) {
        turnError = ev.message || JSON.stringify(ev);
      }
      const line = formatCodexEvent(ev);
      if (line) console.log(line);
    },
  });

  if (fs.existsSync(lastMessagePath)) {
    const fileMsg = fs.readFileSync(lastMessagePath, 'utf8').trim();
    if (fileMsg.length > 0) lastAgentMessage = fileMsg;
  } else if (lastAgentMessage) {
    fs.writeFileSync(lastMessagePath, lastAgentMessage, 'utf8');
  }

  let structuredReport = null;
  if (schemaPath && lastAgentMessage) {
    try {
      structuredReport = JSON.parse(lastAgentMessage);
    } catch {
      structuredReport = null;
    }
  }

  const effectiveExitCode = idleTimedOut ? 124 : exitCode;
  const error = idleTimedOut
    ? `Idle watchdog timeout: no stdout/stderr activity for ${idleTimeoutSec}s`
    : turnError || (exitCode !== 0 ? stderrTail.trim() || `codex exited with code ${exitCode}` : null);

  return {
    backend: 'codex',
    model,
    effort,
    sandbox: mode === 'run' ? (dangerouslyBypass ? 'danger-full-access' : sandbox) : 'inherited',
    session_id: capturedSessionId,
    exit_code: effectiveExitCode,
    ok: !idleTimedOut && exitCode === 0 && !turnError,
    usage,
    error,
    last_message: lastAgentMessage,
    structured_report: structuredReport,
    extraPaths: {},
  };
}

async function executeAgyBackend({
  mode,
  flags,
  swarmId,
  taskName,
  agentName,
  effectiveCfg,
  profilesConfig,
  prevRun,
  sessionId,
  cwd,
  promptText,
  schemaPath,
  runId,
  runDir,
  eventsPath,
  progressPath,
  stderrPath,
  lastMessagePath,
  idleTimeoutSec,
  startedAtIso,
}) {
  const agyBin = profilesConfig.binaries?.agy || 'agy';
  const modelProvider = flags['model-provider'] || effectiveCfg.modelProvider || 'gemini';
  const model = flags.model || effectiveCfg.model;
  const effort = flags.effort !== undefined ? flags.effort : effectiveCfg.effort || '';

  const resolvedKey = resolveAgyApiKey(flags, effectiveCfg);
  if (modelProvider === 'gemini' && !resolvedKey) {
    const envList = (effectiveCfg.apiKeyEnvs || ['SWARM_AGY_API_KEY', 'GEMINI_API_KEY']).join(', ');
    throw new Error(
      `Missing API key for agent "${agentName}" (agy backend). Fill "agents.${agentName}.apiKey" in profiles.json OR set one of [${envList}]. Refusing to fall back to desktop App Google account.`
    );
  }

  const resolvedBaseUrl = resolveAgyBaseUrl(flags, effectiveCfg);
  const baseUrl = resolvedBaseUrl.value;
  if (resolvedBaseUrl.strippedV1Beta) {
    console.log(
      `[swarm-worker] normalized baseUrl -> ${baseUrl} (stripped trailing /v1beta because agy appends /v1beta/models/... automatically)`
    );
  }

  // Ephemeral per-run settings file (NEVER contains apiKey, NEVER touches global ~/.gemini/antigravity-cli/settings.json).
  const settingsObj = {
    modelProvider,
    toolPermission: effectiveCfg.toolPermission || 'always-proceed',
    allowNonWorkspaceAccess: effectiveCfg.allowNonWorkspaceAccess !== false,
  };

  const registerCustomModel = effectiveCfg.registerCustomModel !== false;
  if (modelProvider === 'gemini' && model && registerCustomModel) {
    const modelOverriddenByFlag = Boolean(flags.model && flags.model !== effectiveCfg.model);
    const customModelName =
      flags['custom-model-name'] ||
      (!modelOverriddenByFlag && effectiveCfg.customModelName) ||
      (model.startsWith('gemini-api://') ? model : `gemini-api://${model}`);
    const customDef = {
      modelName: customModelName,
      label: model,
    };
    if (effectiveCfg.toolFormatterType) customDef.toolFormatterType = effectiveCfg.toolFormatterType;
    if (effectiveCfg.maxTokens) customDef.maxTokens = effectiveCfg.maxTokens;
    if (effectiveCfg.modelFeatures) customDef.modelFeatures = effectiveCfg.modelFeatures;
    settingsObj.customModelsConfig = {
      customModels: {
        [model]: customDef,
      },
    };
  }

  const agySettingsPath = path.join(runDir, 'agy-settings.json');
  fs.writeFileSync(agySettingsPath, JSON.stringify(settingsObj, null, 2), 'utf8');

  const childEnv = { ...process.env };
  if (resolvedKey) {
    childEnv.GEMINI_API_KEY = resolvedKey.value;
  }
  if (baseUrl) {
    childEnv.GOOGLE_GEMINI_BASE_URL = baseUrl;
  }

  const args = ['--settings', agySettingsPath];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (mode === 'resume') {
    args.push('--conversation', sessionId);
  }
  if (effectiveCfg.dangerouslySkipPermissions !== false || flags['dangerously-bypass']) {
    args.push('--dangerously-skip-permissions');
  }
  if (schemaPath) {
    args.push('--json-schema', schemaPath);
  }
  args.push('--input-format', 'stream-json', '--output-format', 'stream-json');

  const endpointDisplay = baseUrl || '(default Gemini Developer API)';
  console.log(
    `[swarm-worker] start run_id=${runId} task=${taskName || '(direct)'} agent=${agentName} backend=agy mode=${mode} model=${model || '(default)'} endpoint=${endpointDisplay} key=${maskSecret(resolvedKey?.value)} (${resolvedKey?.source || 'none'}) idle_timeout=${idleTimeoutSec}s cwd=${cwd}`
  );
  if (prevRun) {
    console.log(`[swarm-worker] resuming parent_run=${prevRun.run_id} session=${sessionId}`);
  }

  const stdinPayload = JSON.stringify({ event: 'user', message: { content: promptText } }) + '\n';

  let capturedSessionId = sessionId;
  let usage = null;
  let lastAgentMessage = '';
  let structuredReport = null;
  let resultStatus = null;
  let turnError = null;

  const runningMeta = {
    run_id: runId,
    swarm_id: swarmId || null,
    task: taskName || null,
    agent: agentName,
    backend: 'agy',
    model,
    effort: effort || null,
    cwd,
    wrapper_pid: process.pid,
    child_pid: null,
    session_id: capturedSessionId || null,
    started_at: startedAtIso,
    events_path: eventsPath,
    progress_path: progressPath,
  };
  writeRunningMarker(runDir, runningMeta);

  const { exitCode, idleTimedOut, stderrTail } = await runWithWatchdog({
    binary: agyBin,
    args,
    cwd,
    env: childEnv,
    stdinPayload,
    idleTimeoutSec,
    eventsPath,
    progressPath,
    stderrPath,
    rawTag: 'agy',
    onSpawn: (pid) => {
      runningMeta.child_pid = pid;
      writeRunningMarker(runDir, runningMeta);
    },
    onJsonLine: (ev) => {
      if (ev.event === 'init' && ev.conversation_id) {
        capturedSessionId = ev.conversation_id;
        runningMeta.session_id = capturedSessionId;
        writeRunningMarker(runDir, runningMeta);
        // Record immediately so even a crashed or watchdog-killed run is tracked for cleanup.
        recordLedgerEntry({
          profilesConfig,
          swarmId,
          runId,
          backend: 'agy',
          taskName,
          agentName,
          model,
          sessionId: capturedSessionId,
          cwd,
          status: 'running',
        });
      }
      if (ev.event === 'result' && ev.result) {
        const r = ev.result;
        if (r.conversation_id) capturedSessionId = r.conversation_id;
        resultStatus = r.status || null;
        if (typeof r.response === 'string') lastAgentMessage = r.response.trim();
        if (r.structured_output !== undefined) structuredReport = r.structured_output;
        if (r.usage) usage = r.usage;
        if (r.error) turnError = r.error;
      }
      const line = formatAgyEvent(ev);
      if (line) console.log(line);
    },
  });

  if (lastAgentMessage) {
    fs.writeFileSync(lastMessagePath, lastAgentMessage, 'utf8');
  }

  if (schemaPath && !structuredReport && lastAgentMessage) {
    try {
      structuredReport = JSON.parse(lastAgentMessage);
    } catch {
      structuredReport = null;
    }
  }

  const missingTerminalResult = !idleTimedOut && exitCode === 0 && resultStatus === null;
  const statusFailed = resultStatus !== null && resultStatus !== 'SUCCESS';
  const effectiveExitCode = idleTimedOut ? 124 : exitCode === 0 && (statusFailed || missingTerminalResult) ? 1 : exitCode;
  const ok = !idleTimedOut && exitCode === 0 && resultStatus === 'SUCCESS' && !turnError;
  const error = idleTimedOut
    ? `Idle watchdog timeout: no stdout/stderr activity for ${idleTimeoutSec}s`
    : turnError ||
      (statusFailed ? `agy finished with status=${resultStatus}` : null) ||
      (missingTerminalResult ? 'agy exited 0 without emitting a terminal result event' : null) ||
      (exitCode !== 0 ? stderrTail.trim() || `agy exited with code ${exitCode}` : null);

  return {
    backend: 'agy',
    model,
    effort: effort || null,
    sandbox: effectiveCfg.dangerouslySkipPermissions !== false ? 'dangerously-skip-permissions' : 'policy',
    endpoint: endpointDisplay,
    session_id: capturedSessionId,
    exit_code: effectiveExitCode,
    ok,
    usage,
    error,
    last_message: lastAgentMessage,
    structured_report: structuredReport,
    extraPaths: {
      agy_settings: agySettingsPath,
    },
  };
}

async function executeWorker({ mode, flags, profilesConfig }) {
  const runStoreDir = expandHome(profilesConfig.runStoreDir || '~/.gemini/hybrid-swarm/runs');
  fs.mkdirSync(runStoreDir, { recursive: true });

  let prevRun = null;
  let sessionId = flags.session || null;
  if (mode === 'resume') {
    if (flags.run) {
      prevRun = loadPreviousRun(runStoreDir, flags.run);
      if (!sessionId) sessionId = prevRun.session_id;
    }
    if (!sessionId) {
      throw new Error('resume requires --run <run_id> or --session <session_id>.');
    }
  }

  const { taskName, agentName, effectiveCfg, backend } = resolveExecutionTarget({
    flags,
    profilesConfig,
    prevRun,
  });

  const cwd = path.resolve(expandHome(flags.cwd || prevRun?.cwd || process.cwd()));
  if (!fs.existsSync(cwd)) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }

  const promptText = await readPrompt(flags);
  const schemaPath = flags.schema
    ? path.resolve(expandHome(flags.schema))
    : flags.structured
      ? DEFAULT_SCHEMA_PATH
      : null;

  if (schemaPath && !fs.existsSync(schemaPath)) {
    throw new Error(`Output schema file not found: ${schemaPath}`);
  }

  const swarmId = validateSwarmId(flags['swarm-id'] || prevRun?.swarm_id || null);
  const idleTimeoutSec = resolveIdleTimeoutSec(flags, effectiveCfg, profilesConfig);
  const runId = makeRunId(taskName || agentName);
  const runDir = resolveRunDir(runStoreDir, runId);
  fs.mkdirSync(runDir, { recursive: true });

  const promptFilePath = path.join(runDir, 'prompt.txt');
  const eventsPath = path.join(runDir, 'events.jsonl');
  const progressPath = path.join(runDir, 'progress.log');
  const stderrPath = path.join(runDir, 'stderr.log');
  const lastMessagePath = path.join(runDir, 'last_message.txt');
  const resultPath = path.join(runDir, 'result.json');

  fs.writeFileSync(promptFilePath, promptText, 'utf8');

  const startedAt = new Date();
  const commonCtx = {
    mode,
    flags,
    swarmId,
    taskName,
    agentName,
    effectiveCfg,
    profilesConfig,
    prevRun,
    sessionId,
    cwd,
    promptText,
    schemaPath,
    runId,
    runDir,
    eventsPath,
    progressPath,
    stderrPath,
    lastMessagePath,
    idleTimeoutSec,
    startedAtIso: startedAt.toISOString(),
  };

  let outcome;
  try {
    if (backend === 'codex') {
      outcome = await executeCodexBackend(commonCtx);
    } else if (backend === 'agy') {
      outcome = await executeAgyBackend(commonCtx);
    } else {
      throw new Error(`Unsupported backend "${backend}". Expected "codex" or "agy".`);
    }
  } finally {
    removeRunningMarker(runDir);
  }

  const finishedAt = new Date();
  const git = collectGitEvidence(cwd);

  const ledgerEntryPath = recordLedgerEntry({
    profilesConfig,
    swarmId,
    runId,
    backend: outcome.backend,
    taskName,
    agentName,
    model: outcome.model,
    sessionId: outcome.session_id,
    cwd,
    status: outcome.ok ? 'done' : 'failed',
  });

  const result = {
    run_id: runId,
    parent_run_id: prevRun?.run_id || null,
    swarm_id: swarmId,
    task: taskName,
    agent: agentName,
    backend: outcome.backend,
    mode,
    tag: flags.tag || prevRun?.tag || null,
    model: outcome.model,
    effort: outcome.effort,
    sandbox: outcome.sandbox,
    endpoint: outcome.endpoint || null,
    idle_timeout_sec: idleTimeoutSec,
    cwd,
    session_id: outcome.session_id,
    exit_code: outcome.exit_code,
    ok: outcome.ok,
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    duration_ms: finishedAt.getTime() - startedAt.getTime(),
    usage: outcome.usage,
    error: outcome.error,
    last_message: outcome.last_message,
    structured_report: outcome.structured_report,
    git,
    paths: {
      run_dir: runDir,
      prompt: promptFilePath,
      events: eventsPath,
      progress: progressPath,
      stderr: stderrPath,
      last_message: lastMessagePath,
      result: resultPath,
      ledger_entry: ledgerEntryPath,
      ...outcome.extraPaths,
    },
  };

  fs.writeFileSync(resultPath, JSON.stringify(result, null, 2), 'utf8');

  if (flags['json-result']) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log('');
    console.log('=== SWARM WORKER RESULT ===');
    console.log(`run_id:      ${result.run_id}`);
    if (result.swarm_id) {
      console.log(`swarm_id:    ${result.swarm_id}`);
    }
    console.log(`session_id:  ${result.session_id || '(none)'}`);
    console.log(`task/agent:  ${result.task || '(direct)'} -> ${result.agent} [backend=${result.backend}, model=${result.model}${result.effort ? `, effort=${result.effort}` : ''}]`);
    console.log(`sandbox:     ${result.sandbox}`);
    if (result.endpoint) {
      console.log(`endpoint:    ${result.endpoint}`);
    }
    console.log(`ok:          ${result.ok} (exit_code=${result.exit_code}, duration=${(result.duration_ms / 1000).toFixed(1)}s)`);
    console.log(`cwd:         ${result.cwd}`);
    console.log(`result_file: ${resultPath}`);
    if (git.is_git_repo) {
      console.log(`git_branch:  ${git.branch} @ ${git.head}`);
      console.log('--- git status --short ---');
      console.log(git.status_short || '(clean)');
      if (git.diff_stat) {
        console.log('--- git diff --stat ---');
        console.log(git.diff_stat);
      }
    }
    if (result.error) {
      console.log('--- error ---');
      console.log(result.error);
    }
    console.log('--- last_message ---');
    console.log(result.last_message || '(empty)');
    console.log('===========================');
  }

  process.exit(result.ok ? 0 : result.exit_code || 1);
}

function cmdProfiles(profilesPath, profilesConfig) {
  console.log(`Profiles file:    ${profilesPath}`);
  console.log(`Run store dir:    ${expandHome(profilesConfig.runStoreDir || '~/.gemini/hybrid-swarm/runs')}`);
  console.log(`Default idle sec: ${profilesConfig.defaultIdleTimeoutSec ?? 600}`);
  console.log('');
  console.log('Agents (Model Pool):');
  for (const [name, cfg] of Object.entries(profilesConfig.agents || {})) {
    console.log(`- ${name} [backend=${cfg.backend}]:`);
    console.log(`    model:          ${cfg.model}`);
    if (cfg.effort) console.log(`    effort:         ${cfg.effort}`);
    if (cfg.backend === 'agy') {
      const k = resolveAgyApiKey({}, cfg);
      const u = resolveAgyBaseUrl({}, cfg);
      console.log(`    modelProvider:  ${cfg.modelProvider || 'gemini'}`);
      console.log(`    apiKey:         ${k ? `${maskSecret(k.value)} (${k.source})` : '(unset)'}`);
      console.log(`    baseUrl:        ${u.value ? `${u.value} (${u.source})` : '(default Gemini API)'}`);
      console.log(`    idleTimeoutSec: ${cfg.idleTimeoutSec ?? profilesConfig.defaultIdleTimeoutSec ?? 600}`);
    } else if (cfg.backend === 'codex') {
      console.log(`    sandbox:        ${cfg.sandbox}`);
      console.log(`    approvalPolicy: ${cfg.approvalPolicy}`);
      console.log(`    subagents:      ${cfg.subagents}`);
      console.log(`    idleTimeoutSec: ${cfg.idleTimeoutSec ?? profilesConfig.defaultIdleTimeoutSec ?? 600}`);
    }
    if (cfg.description) console.log(`    description:    ${cfg.description}`);
  }
}

function formatAgentCliDisplay(backend) {
  if (backend === 'antigravity') return 'Antigravity (Native)';
  if (backend === 'codex') return 'Codex CLI';
  if (backend === 'agy') return 'Antigravity CLI (`agy`)';
  return backend || 'Unknown';
}

function escapeMdCell(str) {
  return String(str ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n+/g, ' ')
    .trim();
}

function renderRoutingTableMarkdown(profilesConfig) {
  const rows = [
    '| Phase | Task (`--task`) | Profile | Agent (CLI) | LLM (Model) | Sandbox / Cadence | Responsibility |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  ];

  const phaseTitles = {
    design: 'Design',
    dev: 'Dev',
    verify: 'Verify',
    review: 'Review',
    ops: 'Ops',
  };

  for (const [taskName, tcfg] of Object.entries(profilesConfig.tasks || {})) {
    const acfg = profilesConfig.agents?.[tcfg.agent] || {};
    const merged = mergeAgentAndTask(acfg, tcfg);
    const phase = phaseTitles[tcfg.phase] || tcfg.phase || 'Other';
    const agentCli = formatAgentCliDisplay(merged.backend);
    const model = merged.model || '?';
    const effort = merged.effort ? ` (\`${merged.effort}\`)` : '';
    const llmDisplay = `\`${model}\`${effort}`;

    let modeDisplay = 'Native';
    if (merged.backend === 'antigravity') {
      modeDisplay = tcfg.intervalSec ? `Every \`${tcfg.intervalSec}s\`` : 'Native';
    } else if (merged.backend === 'codex') {
      const sb = merged.sandbox || 'workspace-write';
      modeDisplay = `\`${sb}\``;
    } else if (merged.backend === 'agy') {
      modeDisplay = 'Headless (`stream-json`)';
    }

    rows.push(
      `| **${escapeMdCell(phase)}** | \`${escapeMdCell(taskName)}\` | \`${escapeMdCell(tcfg.agent)}\` | ${agentCli} | ${llmDisplay} | ${modeDisplay} | ${escapeMdCell(tcfg.description || '')} |`
    );
  }

  return rows.join('\n');
}

function cmdSyncSkill(flags) {
  const skillPath = path.join(SKILL_ROOT, 'SKILL.md');
  const localRoutingPath = path.join(SKILL_ROOT, 'ROUTING.local.md');
  const exampleProfilesPath = path.join(SKILL_ROOT, 'profiles.example.json');
  const liveProfilesPath = path.resolve(flags.profiles || DEFAULT_PROFILES_PATH);

  // 1. Update local git-ignored ROUTING.local.md from private profiles.json (unless --public-only)
  if (!flags['public-only']) {
    if (!fs.existsSync(liveProfilesPath)) {
      throw new Error(`Live profiles file not found: ${liveProfilesPath}. Run with --public-only or create profiles.json first.`);
    }
    const { config: liveCfg } = loadProfiles(liveProfilesPath);
    const liveTable = renderRoutingTableMarkdown(liveCfg);
    const localDoc = [
      '# Local Hybrid Swarm Routing Table (Auto-Generated)',
      '',
      '> Auto-generated from your local `profiles.json` by `node swarm-worker.mjs sync-skill`.',
      '> This file is git-ignored and intentionally contains **no API keys or endpoints**.',
      '',
      liveTable,
      '',
    ].join('\n');
    fs.writeFileSync(localRoutingPath, localDoc, 'utf8');
    console.log(`[sync-skill] Updated local routing table: ${localRoutingPath}`);
  }

  // 2. Refresh public example table inside SKILL.md from profiles.example.json
  if (fs.existsSync(exampleProfilesPath) && fs.existsSync(skillPath)) {
    const { config: exCfg } = loadProfiles(exampleProfilesPath);
    const exTable = renderRoutingTableMarkdown(exCfg);
    const beginMarker = '<!-- BEGIN:ROUTING_TABLE -->';
    const endMarker = '<!-- END:ROUTING_TABLE -->';
    const skillRaw = stripBom(fs.readFileSync(skillPath, 'utf8'));
    const bIdx = skillRaw.indexOf(beginMarker);
    const eIdx = skillRaw.indexOf(endMarker);
    if (bIdx === -1 || eIdx === -1 || eIdx < bIdx) {
      throw new Error(`SKILL.md is missing ${beginMarker} ... ${endMarker} markers.`);
    }
    const updatedSkill =
      skillRaw.slice(0, bIdx + beginMarker.length) +
      '\n' +
      exTable +
      '\n' +
      skillRaw.slice(eIdx);
    fs.writeFileSync(skillPath, updatedSkill, 'utf8');
    console.log(`[sync-skill] Updated public routing table in: ${skillPath}`);
  }
}

function cmdTasks(profilesPath, profilesConfig) {
  console.log(`Profiles file: ${profilesPath}`);
  console.log('');
  const phases = new Map();
  for (const [taskName, tcfg] of Object.entries(profilesConfig.tasks || {})) {
    const phase = tcfg.phase || 'other';
    if (!phases.has(phase)) phases.set(phase, []);
    phases.get(phase).push([taskName, tcfg]);
  }
  for (const [phase, items] of phases.entries()) {
    console.log(`[phase: ${phase}]`);
    for (const [taskName, tcfg] of items) {
      const acfg = profilesConfig.agents?.[tcfg.agent];
      const merged = mergeAgentAndTask(acfg || {}, tcfg);
      const agentCli = formatAgentCliDisplay(merged.backend);
      const llm = merged.model || '?';
      const effort = merged.effort ? ` effort=${merged.effort}` : '';
      const extra = [];
      if (merged.backend === 'codex' && merged.sandbox) extra.push(`sandbox=${merged.sandbox}`);
      if (tcfg.intervalSec) extra.push(`interval=${tcfg.intervalSec}s`);
      const extraStr = extra.length ? ` (${extra.join(', ')})` : '';
      console.log(`  - ${taskName.padEnd(18)} | profile=${tcfg.agent.padEnd(10)} | agent=${agentCli.padEnd(23)} | llm=${llm}${effort}${extraStr}`);
      if (tcfg.description) console.log(`      ${tcfg.description}`);
    }
  }
  const aliases = profilesConfig.roleAliases || {};
  if (Object.keys(aliases).length > 0) {
    console.log('');
    console.log('Legacy --role aliases:');
    for (const [alias, target] of Object.entries(aliases)) {
      console.log(`  - --role ${alias.padEnd(10)} -> --task ${target}`);
    }
  }
}

function cmdActive(flags, profilesConfig) {
  const runStoreDir = expandHome(profilesConfig.runStoreDir || '~/.gemini/hybrid-swarm/runs');
  const filterSwarm = flags['swarm-id'] ? validateSwarmId(flags['swarm-id']) : null;
  const tailCount = flags.tail !== undefined ? Math.max(1, Math.min(50, Number(flags.tail) || 5)) : 5;

  if (!fs.existsSync(runStoreDir)) {
    console.log(`[${formatLocalTimestamp()}] (no active external CLI workers running)`);
    return;
  }

  const nowDate = new Date();
  const now = nowDate.getTime();
  const checkedAt = formatLocalTimestamp(nowDate);
  const activeItems = [];
  const dirs = fs
    .readdirSync(runStoreDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();

  for (const dirName of dirs) {
    const markerPath = path.join(runStoreDir, dirName, '_running.json');
    if (!fs.existsSync(markerPath)) continue;
    let meta;
    try {
      meta = JSON.parse(stripBom(fs.readFileSync(markerPath, 'utf8')));
    } catch {
      continue;
    }
    if (filterSwarm && meta.swarm_id !== filterSwarm) continue;

    const wrapperAlive = isPidAlive(meta.wrapper_pid);
    const childAlive = meta.child_pid ? isPidAlive(meta.child_pid) : false;
    const alive = wrapperAlive || childAlive;
    const elapsedMs = meta.started_at ? now - new Date(meta.started_at).getTime() : 0;
    const evInfo = readActiveProgress(
      meta.events_path || path.join(runStoreDir, dirName, 'events.jsonl'),
      meta.progress_path || path.join(runStoreDir, dirName, 'progress.log'),
      meta.backend,
      tailCount
    );
    const idleMs = evInfo.lastActivityMs ? now - evInfo.lastActivityMs : elapsedMs;

    activeItems.push({
      checked_at: checkedAt,
      alive,
      status: alive ? 'RUNNING' : 'STALE_DEAD_PID',
      run_id: meta.run_id || dirName,
      swarm_id: meta.swarm_id || null,
      task: meta.task || '-',
      agent: meta.agent || '-',
      backend: meta.backend || '-',
      model: meta.model || '-',
      wrapper_pid: meta.wrapper_pid,
      child_pid: meta.child_pid,
      session_id: meta.session_id || null,
      elapsed_sec: Math.max(0, Math.floor(elapsedMs / 1000)),
      idle_sec: Math.max(0, Math.floor(idleMs / 1000)),
      step: evInfo.stepLabel,
      focus: evInfo.focus,
      last_event: evInfo.summary,
      recent_events: evInfo.recentLines,
    });
  }

  if (flags['json-result']) {
    console.log(JSON.stringify(activeItems, null, 2));
    return;
  }

  if (activeItems.length === 0) {
    console.log(
      filterSwarm
        ? `[${checkedAt}] (no active external CLI workers running for swarm_id=${filterSwarm})`
        : `[${checkedAt}] (no active external CLI workers running)`
    );
    return;
  }

  for (const item of activeItems) {
    const swarmStr = item.swarm_id ? ` swarm=${item.swarm_id}` : '';
    const focusStr = item.focus ? ` | focus="${item.focus}"` : '';
    console.log(
      `[${checkedAt}] [${item.status}] ${item.run_id}${swarmStr} | task=${item.task} [${item.backend}:${item.model}] | elapsed=${formatDurationCompact(item.elapsed_sec * 1000)} | step=${item.step} | last_activity=${formatDurationCompact(item.idle_sec * 1000)}_ago${focusStr}`
    );
    if (item.recent_events && item.recent_events.length > 0) {
      console.log(`    recent_events (${item.recent_events.length}):`);
      for (const rl of item.recent_events) {
        console.log(`      ${rl}`);
      }
    } else {
      console.log(`    last_event: ${item.last_event}`);
    }
  }
}

function cmdLedgers(flags, profilesConfig) {
  const ledgerRoot = getLedgerStoreDir(profilesConfig);
  if (!fs.existsSync(ledgerRoot)) {
    console.log('(no swarm ledgers recorded yet)');
    return;
  }

  const targetSwarm = flags['swarm-id'] ? validateSwarmId(flags['swarm-id']) : null;
  const swarmDirs = targetSwarm
    ? fs.existsSync(path.join(ledgerRoot, targetSwarm))
      ? [targetSwarm]
      : []
    : fs
        .readdirSync(ledgerRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();

  if (swarmDirs.length === 0) {
    console.log(targetSwarm ? `(ledger "${targetSwarm}" not found)` : '(no swarm ledgers recorded yet)');
    return;
  }

  for (const sid of swarmDirs) {
    const dir = path.join(ledgerRoot, sid);
    const cleanedPath = path.join(dir, '_cleaned.json');
    const cleanedInfo = fs.existsSync(cleanedPath)
      ? JSON.parse(stripBom(fs.readFileSync(cleanedPath, 'utf8')))
      : null;
    const entries = readLedgerEntries(dir);
    const uniq = new Map();
    for (const e of entries) {
      uniq.set(`${e.backend}:${e.session_id}`, e);
    }
    const statusLabel = cleanedInfo ? `CLEANED at ${cleanedInfo.cleaned_at}` : 'ACTIVE';
    console.log(`- swarm_id=${sid} [${statusLabel}] (${uniq.size} unique CLI sessions, ${entries.length} runs)`);
    for (const e of uniq.values()) {
      console.log(`    [${e.backend}] session=${e.session_id} task=${e.task || '-'} agent=${e.agent || '-'} run=${e.run_id}`);
    }
  }
}

function cmdCleanup(flags, profilesConfig) {
  const runStoreDir = expandHome(profilesConfig.runStoreDir || '~/.gemini/hybrid-swarm/runs');
  const ledgerRoot = getLedgerStoreDir(profilesConfig);
  const dryRun = Boolean(flags['dry-run']);
  const purgeRuns = Boolean(flags['purge-runs']);

  const swarmId = flags['swarm-id'] ? validateSwarmId(flags['swarm-id']) : null;
  const runId = flags.run || null;

  if (!swarmId && !runId) {
    throw new Error('cleanup requires --swarm-id <SWARM_ID> or --run <run_id>. Refusing broad cleanup.');
  }
  if (swarmId && runId) {
    throw new Error('Specify either --swarm-id or --run for cleanup, not both.');
  }

  let entries = [];
  let ledgerDir = null;

  if (swarmId) {
    ledgerDir = path.join(ledgerRoot, swarmId);
    if (!fs.existsSync(ledgerDir)) {
      throw new Error(`Swarm ledger not found: ${ledgerDir}`);
    }
    entries = readLedgerEntries(ledgerDir);
  } else if (runId) {
    const r = loadPreviousRun(runStoreDir, runId);
    if (r.session_id) {
      entries = [
        {
          swarm_id: r.swarm_id || null,
          run_id: r.run_id,
          backend: r.backend || 'codex',
          task: r.task || r.role || null,
          agent: r.agent || null,
          session_id: r.session_id,
        },
      ];
    }
  }

  // Deduplicate by (backend, session_id) so multi-turn resumed threads are deleted once.
  const uniqueSessions = new Map();
  const runIdsToPurge = new Set();
  for (const e of entries) {
    if (e.run_id) runIdsToPurge.add(e.run_id);
    if (!e.session_id) continue;
    const key = `${e.backend}:${e.session_id}`;
    if (!uniqueSessions.has(key)) {
      uniqueSessions.set(key, e);
    }
  }

  if (uniqueSessions.size === 0) {
    console.log(`[cleanup] No external CLI sessions recorded for ${swarmId ? `swarm_id=${swarmId}` : `run_id=${runId}`}.`);
    return;
  }

  const codexBin = profilesConfig.binaries?.codex || 'codex';
  const agyBin = profilesConfig.binaries?.agy || 'agy';

  console.log(
    `[cleanup] target=${swarmId ? `swarm_id=${swarmId}` : `run_id=${runId}`} sessions=${uniqueSessions.size} dry_run=${dryRun} purge_runs=${purgeRuns}`
  );

  const summary = [];
  let failures = 0;

  for (const e of uniqueSessions.values()) {
    if (!UUID_RE.test(e.session_id)) {
      console.log(`  - SKIP [${e.backend}] invalid non-UUID session_id="${e.session_id}"`);
      failures++;
      summary.push({ backend: e.backend, session_id: e.session_id, outcome: 'skipped_invalid_uuid' });
      continue;
    }

    if (dryRun) {
      console.log(`  - WOULD DELETE [${e.backend}] session=${e.session_id} (task=${e.task || '-'}, run=${e.run_id})`);
      summary.push({ backend: e.backend, session_id: e.session_id, outcome: 'dry_run' });
      continue;
    }

    let res;
    if (e.backend === 'codex') {
      res = spawnSync(codexBin, ['delete', '--force', e.session_id], {
        encoding: 'utf8',
        windowsHide: true,
      });
    } else if (e.backend === 'agy') {
      res = spawnSync(agyBin, ['conversations', 'clean', '--yes', e.session_id], {
        encoding: 'utf8',
        windowsHide: true,
      });
    } else {
      console.log(`  - SKIP unsupported backend="${e.backend}" session=${e.session_id}`);
      failures++;
      summary.push({ backend: e.backend, session_id: e.session_id, outcome: 'unsupported_backend' });
      continue;
    }

    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const notFound = /not found|no matching|does not exist|no conversation/i.test(combined);
    if (!res.error && res.status === 0) {
      console.log(`  - DELETED [${e.backend}] session=${e.session_id} (task=${e.task || '-'})`);
      summary.push({ backend: e.backend, session_id: e.session_id, outcome: 'deleted' });
    } else if (notFound) {
      console.log(`  - ALREADY_GONE [${e.backend}] session=${e.session_id}`);
      summary.push({ backend: e.backend, session_id: e.session_id, outcome: 'already_gone' });
    } else {
      failures++;
      console.log(`  - FAILED [${e.backend}] session=${e.session_id}: ${truncate(combined || res.error?.message || `exit=${res.status}`, 200)}`);
      summary.push({ backend: e.backend, session_id: e.session_id, outcome: 'failed', detail: combined });
    }
  }

  if (!dryRun && ledgerDir) {
    if (purgeRuns && failures === 0) {
      for (const rid of runIdsToPurge) {
        const rd = resolveRunDir(runStoreDir, rid);
        if (fs.existsSync(rd)) fs.rmSync(rd, { recursive: true, force: true });
      }
      fs.rmSync(ledgerDir, { recursive: true, force: true });
      console.log(`[cleanup] Purged ${runIdsToPurge.size} run log dir(s) and ledger "${swarmId}".`);
    } else {
      fs.writeFileSync(
        path.join(ledgerDir, '_cleaned.json'),
        JSON.stringify({ swarm_id: swarmId, cleaned_at: new Date().toISOString(), failures, summary }, null, 2),
        'utf8'
      );
    }
  } else if (!dryRun && purgeRuns && runId && failures === 0) {
    const rd = resolveRunDir(runStoreDir, runId);
    if (fs.existsSync(rd)) fs.rmSync(rd, { recursive: true, force: true });
    console.log(`[cleanup] Purged run log dir "${runId}".`);
  }

  if (failures > 0) {
    process.exit(1);
  }
}

function cmdStatus(flags, profilesConfig) {
  const runStoreDir = expandHome(profilesConfig.runStoreDir || '~/.gemini/hybrid-swarm/runs');
  if (!flags.run) throw new Error('status requires --run <run_id>');
  const data = loadPreviousRun(runStoreDir, flags.run);
  console.log(JSON.stringify(data, null, 2));
}

function cmdList(flags, profilesConfig) {
  const runStoreDir = expandHome(profilesConfig.runStoreDir || '~/.gemini/hybrid-swarm/runs');
  const limit = Number(flags.limit || 10);
  if (!fs.existsSync(runStoreDir)) {
    console.log('(no runs recorded yet)');
    return;
  }
  const dirs = fs
    .readdirSync(runStoreDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse()
    .slice(0, limit);

  if (dirs.length === 0) {
    console.log('(no runs recorded yet)');
    return;
  }
  for (const id of dirs) {
    const rp = path.join(runStoreDir, id, 'result.json');
    if (!fs.existsSync(rp)) continue;
    try {
      const r = JSON.parse(stripBom(fs.readFileSync(rp, 'utf8')));
      console.log(
        `${r.run_id} | ok=${r.ok} | task=${r.task || r.role || '-'} | agent=${r.agent || '-'} [${r.backend || 'codex'}] | model=${r.model} | session=${r.session_id || '-'} | ${(r.duration_ms / 1000).toFixed(1)}s`
      );
    } catch {
      console.log(`${id} | (unreadable result.json)`);
    }
  }
}

function cmdDoctor(profilesPath, profilesConfig) {
  const codexBin = profilesConfig.binaries?.codex || 'codex';
  const agyBin = profilesConfig.binaries?.agy || 'agy';

  const codexVer = spawnSync(codexBin, ['--version'], { encoding: 'utf8', windowsHide: true });
  const okCodex = !codexVer.error && codexVer.status === 0;

  const agyVer = spawnSync(agyBin, ['--version'], { encoding: 'utf8', windowsHide: true });
  const okAgy = !agyVer.error && agyVer.status === 0;

  console.log(`codex_binary:   ${codexBin} (${okCodex ? codexVer.stdout.trim() : 'MISSING: ' + (codexVer.error?.message || codexVer.stderr)})`);
  console.log(`agy_binary:     ${agyBin} (${okAgy ? 'agy ' + agyVer.stdout.trim() : 'MISSING: ' + (agyVer.error?.message || agyVer.stderr)})`);
  console.log(`node_version:   ${process.version}`);
  console.log(`profiles_file:  ${profilesPath}`);

  const runStoreDir = expandHome(profilesConfig.runStoreDir || '~/.gemini/hybrid-swarm/runs');
  fs.mkdirSync(runStoreDir, { recursive: true });
  console.log(`run_store_dir:  ${runStoreDir} (writable)`);

  const cachePath = path.join(os.homedir(), '.codex', 'models_cache.json');
  let cachedSlugs = null;
  if (fs.existsSync(cachePath)) {
    try {
      const cache = JSON.parse(stripBom(fs.readFileSync(cachePath, 'utf8')));
      cachedSlugs = new Set((cache.models || []).map((m) => m.slug));
    } catch {
      cachedSlugs = null;
    }
  }

  let healthy = okCodex && okAgy;
  console.log('');
  console.log('agents:');
  for (const [name, cfg] of Object.entries(profilesConfig.agents || {})) {
    if (cfg.backend === 'antigravity') {
      console.log(`  - ${name} [antigravity]: model=${cfg.model} -> OK (native)`);
    } else if (cfg.backend === 'codex') {
      const found = cachedSlugs ? cachedSlugs.has(cfg.model) : null;
      const status =
        found === true
          ? 'OK (in models_cache)'
          : found === false
            ? 'WARNING (not in ~/.codex/models_cache.json)'
            : 'unchecked';
      if (found === false) healthy = false;
      console.log(`  - ${name} [codex]: model=${cfg.model} effort=${cfg.effort} -> ${status}`);
    } else if (cfg.backend === 'agy') {
      const k = resolveAgyApiKey({}, cfg);
      const u = resolveAgyBaseUrl({}, cfg);
      const keyStatus = k
        ? `OK (${maskSecret(k.value)} via ${k.source})`
        : `ACTION_REQUIRED (fill agents.${name}.apiKey in profiles.json or set SWARM_AGY_API_KEY)`;
      const urlStatus = u.value
        ? `${u.value} (via ${u.source})`
        : 'default Gemini API (fill agents.' + name + '.baseUrl in profiles.json if using 3rd-party proxy)';
      if (!k) healthy = false;
      console.log(`  - ${name} [agy]: model=${cfg.model} key=${keyStatus} endpoint=${urlStatus}`);
    } else {
      healthy = false;
      console.log(`  - ${name}: INVALID backend "${cfg.backend}"`);
    }
  }

  console.log('');
  console.log('tasks validation:');
  let taskErrors = 0;
  for (const [taskName, tcfg] of Object.entries(profilesConfig.tasks || {})) {
    if (!profilesConfig.agents?.[tcfg.agent]) {
      console.log(`  - ERROR: task "${taskName}" references missing agent "${tcfg.agent}"`);
      taskErrors++;
    }
  }
  for (const [alias, target] of Object.entries(profilesConfig.roleAliases || {})) {
    if (!profilesConfig.tasks?.[target]) {
      console.log(`  - ERROR: roleAlias "${alias}" references missing task "${target}"`);
      taskErrors++;
    }
  }
  if (taskErrors === 0) {
    console.log(`  - OK (${Object.keys(profilesConfig.tasks || {}).length} tasks, ${Object.keys(profilesConfig.roleAliases || {}).length} aliases)`);
  } else {
    healthy = false;
  }

  process.exit(healthy ? 0 : 1);
}

function printHelp() {
  console.log(`Usage:
  node swarm-worker.mjs run --task <task> [--swarm-id <id>] [options]
  node swarm-worker.mjs resume --run <run_id> | --session <session_id> [options]
  node swarm-worker.mjs active [--swarm-id <id>] [--tail 5] [--json-result]
  node swarm-worker.mjs cleanup --swarm-id <id> | --run <run_id> [--dry-run] [--purge-runs]
  node swarm-worker.mjs ledgers [--swarm-id <id>]
  node swarm-worker.mjs profiles
  node swarm-worker.mjs tasks
  node swarm-worker.mjs sync-skill [--public-only]
  node swarm-worker.mjs doctor
  node swarm-worker.mjs status --run <run_id>
  node swarm-worker.mjs list [--limit 10]

Common options:
  --task <task_name>                    Task from profiles.json (plan_review, implement, test_regression, fix_test_failure, fix_review_defect)
  --swarm-id <id>                       Swarm ledger ID to group & later cleanup only this task's CLI sessions
  --role <coder|tester|fixer|reviewer>  Legacy alias mapped via roleAliases in profiles.json
  --agent <agent_name>                  Override target agent from profiles.json (astra, sol, agy_tester)
  --backend <codex|agy>                 Override backend
  --cwd <dir>                           Working directory (default: current directory)
  --prompt-file <path>                  UTF-8 prompt file (recommended on Windows)
  --prompt <text>                       Inline prompt string
  --model <slug>                        Override model slug
  --effort <level>                      Override reasoning effort (low|medium|high|xhigh|max)
  --idle-timeout <sec>                  Zero-token idle watchdog timeout in seconds (0=off)
  --structured                          Enforce bundled worker-report.schema.json output
  --schema <path>                       Enforce a custom JSON Schema file for final output
  --tag <label>                         Metadata tag (e.g. coder-1, tester-1, HL-42)
  --json-result                         Print full result.json to stdout

Cleanup options:
  --dry-run                             Preview which sessions would be deleted without deleting
  --purge-runs                          Also remove local run logs & ledger folder after deleting CLI sessions

Codex-only options:
  --sandbox <mode>                      Override sandbox (read-only|workspace-write|danger-full-access)
  --disable-mcp                         Start Codex with mcp_servers={} for faster startup
  --dangerously-bypass                  Pass --dangerously-bypass-approvals-and-sandbox
  --ephemeral                           Do not persist Codex session

Agy-only options:
  --api-key-env <VAR>                   Environment variable holding the third-party API key
  --base-url <URL>                      Override third-party Gemini-compatible base URL
  --base-url-env <VAR>                  Environment variable holding the base URL
  --custom-model-name <name>            Override customModelsConfig modelName (default: gemini-api://<model>)
`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  if (!cmd || cmd === 'help' || flags.help) {
    printHelp();
    return;
  }

  if (cmd === 'sync-skill') {
    cmdSyncSkill(flags);
    return;
  }

  const { path: profilesPath, config: profilesConfig } = loadProfiles(flags.profiles);

  switch (cmd) {
    case 'run':
      await executeWorker({ mode: 'run', flags, profilesConfig });
      break;
    case 'resume':
      await executeWorker({ mode: 'resume', flags, profilesConfig });
      break;
    case 'active':
      cmdActive(flags, profilesConfig);
      break;
    case 'cleanup':
      cmdCleanup(flags, profilesConfig);
      break;
    case 'ledgers':
      cmdLedgers(flags, profilesConfig);
      break;
    case 'profiles':
      cmdProfiles(profilesPath, profilesConfig);
      break;
    case 'tasks':
      cmdTasks(profilesPath, profilesConfig);
      break;
    case 'doctor':
      cmdDoctor(profilesPath, profilesConfig);
      break;
    case 'status':
      cmdStatus(flags, profilesConfig);
      break;
    case 'list':
      cmdList(flags, profilesConfig);
      break;
    default:
      throw new Error(`Unknown command "${cmd}". Run with --help.`);
  }
}

main().catch((err) => {
  console.error(`[swarm-worker] FATAL: ${err.message}`);
  process.exit(1);
});
