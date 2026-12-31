#!/usr/bin/env node
/**
 * swarm-worker.mjs (v0.3.0)
 *
 * Zero-dependency tri-backend runner with two-layer (`agents` + `tasks`) routing
 * bridging Antigravity Swarm to:
 *   1. OpenAI Codex CLI  (`backend: "codex"`  -> `codex exec` / `codex exec resume`)
 *   2. Antigravity CLI   (`backend: "agy"`    -> `agy --input-format stream-json --output-format stream-json --settings <tmp>`)
 *   3. Claude Code CLI   (`backend: "claude"` -> `claude -p --output-format stream-json --verbose [--resume <id>]`)
 *
 * Key guarantees:
 * - Supports direct `apiKey` / `authToken` / `baseUrl` in `profiles.json`
 *   (instant apply, no App restart) while keeping dedicated env vars
 *   (`SWARM_AGY_*`, `SWARM_CLAUDE_*`) and CLI flags higher priority:
 *   CLI flag > SWARM_* env > profiles.json > generic fallback env.
 * - Credentials are passed strictly via child process memory (`env`) and masked
 *   in every log, `profiles`, `doctor`, and `result.json` output.
 * - Never touches global `~/.gemini/antigravity-cli/settings.json` or desktop
 *   App OAuth sessions; fails fast if an `agy` API key is missing.
 * - Supports Claude Code native subscription login (`claude auth`), Anthropic
 *   API keys, and third-party Anthropic-compatible proxies.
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
  'bare',
  'json-result',
  'dry-run',
  'purge-runs',
  'help',
]);

const SWARM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_AGY_API_KEY_ENVS = ['SWARM_AGY_API_KEY', 'GEMINI_API_KEY'];
const DEFAULT_AGY_BASE_URL_ENVS = ['SWARM_AGY_BASE_URL', 'GOOGLE_GEMINI_BASE_URL'];
const DEFAULT_CLAUDE_API_KEY_ENVS = ['SWARM_CLAUDE_API_KEY', 'ANTHROPIC_API_KEY'];
const DEFAULT_CLAUDE_AUTH_TOKEN_ENVS = ['SWARM_CLAUDE_AUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'];
const DEFAULT_CLAUDE_BASE_URL_ENVS = ['SWARM_CLAUDE_BASE_URL', 'ANTHROPIC_BASE_URL'];
const CLAUDE_READONLY_DISALLOWED_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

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
  'permissionMode',
  'allowedTools',
  'disallowedTools',
  'fallbackModel',
  'maxBudgetUsd',
  'appendSystemPrompt',
  'bare',
  'requireApiKey',
  'allowAccountSwitch',
  'toolPermission',
  'allowNonWorkspaceAccess',
  'idleTimeoutSec',
  'apiKey',
  'authToken',
  'authType',
  'baseUrl',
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
  const envNames =
    Array.isArray(cfg.apiKeyEnvs) && cfg.apiKeyEnvs.length > 0 ? cfg.apiKeyEnvs : DEFAULT_AGY_API_KEY_ENVS;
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
    const envNames =
      Array.isArray(cfg.baseUrlEnvs) && cfg.baseUrlEnvs.length > 0 ? cfg.baseUrlEnvs : DEFAULT_AGY_BASE_URL_ENVS;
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

function resolveClaudeAuth(flags, cfg) {
  const bearerMode = String(cfg.authType || '').toLowerCase() === 'bearer';
  if (flags['api-key-env']) {
    const val = process.env[flags['api-key-env']];
    if (typeof val === 'string' && val.trim().length > 0) {
      return {
        envVar: bearerMode ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY',
        value: val.trim(),
        source: `env:${flags['api-key-env']}`,
      };
    }
    return null;
  }

  const fromSwarmToken = resolveEnvFirst(DEFAULT_CLAUDE_AUTH_TOKEN_ENVS.filter((n) => n.startsWith('SWARM_')));
  if (fromSwarmToken) {
    return { envVar: 'ANTHROPIC_AUTH_TOKEN', value: fromSwarmToken.value, source: `env:${fromSwarmToken.name}` };
  }
  const fromSwarmKey = resolveEnvFirst(DEFAULT_CLAUDE_API_KEY_ENVS.filter((n) => n.startsWith('SWARM_')));
  if (fromSwarmKey) {
    return {
      envVar: bearerMode ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY',
      value: fromSwarmKey.value,
      source: `env:${fromSwarmKey.name}`,
    };
  }

  if (typeof cfg.authToken === 'string' && cfg.authToken.trim().length > 0) {
    return { envVar: 'ANTHROPIC_AUTH_TOKEN', value: cfg.authToken.trim(), source: 'profiles.json:authToken' };
  }
  if (typeof cfg.apiKey === 'string' && cfg.apiKey.trim().length > 0) {
    return {
      envVar: bearerMode ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY',
      value: cfg.apiKey.trim(),
      source: 'profiles.json',
    };
  }

  const fromFallbackToken = resolveEnvFirst(DEFAULT_CLAUDE_AUTH_TOKEN_ENVS.filter((n) => !n.startsWith('SWARM_')));
  if (fromFallbackToken) {
    return { envVar: 'ANTHROPIC_AUTH_TOKEN', value: fromFallbackToken.value, source: `env:${fromFallbackToken.name}` };
  }
  const fromFallbackKey = resolveEnvFirst(DEFAULT_CLAUDE_API_KEY_ENVS.filter((n) => !n.startsWith('SWARM_')));
  if (fromFallbackKey) {
    return { envVar: 'ANTHROPIC_API_KEY', value: fromFallbackKey.value, source: `env:${fromFallbackKey.name}` };
  }
  return null;
}

function resolveClaudeBaseUrl(flags, cfg) {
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
    const fromDedicated = resolveEnvFirst(DEFAULT_CLAUDE_BASE_URL_ENVS.filter((n) => n.startsWith('SWARM_')));
    if (fromDedicated) {
      raw = fromDedicated.value;
      source = `env:${fromDedicated.name}`;
    } else if (typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim().length > 0) {
      raw = cfg.baseUrl.trim();
      source = 'profiles.json';
    } else {
      const fromFallback = resolveEnvFirst(DEFAULT_CLAUDE_BASE_URL_ENVS.filter((n) => !n.startsWith('SWARM_')));
      if (fromFallback) {
        raw = fromFallback.value;
        source = `env:${fromFallback.name}`;
      }
    }
  }

  return { value: raw.replace(/\/+$/, ''), source };
}

function normalizeToolList(val) {
  if (!val) return [];
  if (Array.isArray(val)) {
    return val.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof val === 'string') {
    return val
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}

function resolveAgentConfig(profilesConfig, agentName, trail = []) {
  const rawCfg = profilesConfig.agents?.[agentName];
  if (!rawCfg || typeof rawCfg !== 'object') {
    const validAgents = Object.keys(profilesConfig.agents || {}).join(', ');
    throw new Error(`Unknown agent "${agentName}". Available agents: [${validAgents}].`);
  }
  if (!rawCfg.extends) {
    return { ...rawCfg };
  }
  const parentName = String(rawCfg.extends).trim();
  if (parentName === agentName || trail.includes(parentName)) {
    throw new Error(
      `Circular agent "extends" detected: ${[...trail, agentName, parentName].join(' -> ')}.`
    );
  }
  const parentCfg = resolveAgentConfig(profilesConfig, parentName, [...trail, agentName]);
  const merged = { ...parentCfg, ...rawCfg };
  delete merged.extends;
  return merged;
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
  const agentCfg = resolveAgentConfig(profilesConfig, agentName);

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

function formatClaudeToolDetail(name, input) {
  if (!input || typeof input !== 'object') return '';
  if (typeof input.command === 'string' && input.command.trim()) {
    return summarizeCommandPreview(input.command);
  }
  const pathVal = input.file_path || input.notebook_path || input.path;
  if (typeof pathVal === 'string' && pathVal.trim()) {
    return truncate(pathVal.trim(), 110);
  }
  if (typeof input.pattern === 'string' && input.pattern.trim()) {
    return truncate(input.pattern.trim(), 100);
  }
  if (typeof input.url === 'string' && input.url.trim()) {
    return truncate(input.url.trim(), 100);
  }
  if (typeof input.query === 'string' && input.query.trim()) {
    return truncate(input.query.trim(), 100);
  }
  if (typeof input.description === 'string' && input.description.trim()) {
    return truncate(input.description.trim(), 100);
  }
  return '';
}

function formatProgressLinesForLog(ev, backend) {
  if (!ev || typeof ev !== 'object') return [];
  if (backend === 'agy') {
    if (ev.event === 'init') {
      return [`[init] session=${ev.conversation_id || '(pending)'} model=${ev.init?.model || '-'}`];
    }
    if (ev.event === 'step_update' && ev.step_update) {
      const su = ev.step_update;
      const stepTag = su.step_index !== undefined ? `[#${su.step_index}] ` : '';
      if (su.step_type === 'tool') {
        const name = su.tool_name || su.tool_info?.name || 'tool';
        const cmdArg = su.tool_info?.parameters?.CommandLine;
        const detail = cmdArg ? ` ${summarizeCommandPreview(cmdArg)}` : '';
        const err = su.tool_info?.error?.message ? ` err=${truncate(su.tool_info.error.message, 80)}` : '';
        if (su.state === 'ACTIVE') return [`${stepTag}[tool:start] ${name}${detail}`];
        if (su.state === 'DONE') {
          const dur = su.duration_seconds !== undefined ? ` ${su.duration_seconds.toFixed(1)}s` : '';
          return [`${stepTag}[tool:done${dur}] ${name}${detail}${err}`];
        }
      }
      if (su.step_type === 'agent_response' && su.state === 'DONE' && su.text_delta) {
        return [`${stepTag}[msg] ${truncate(su.text_delta.replace(/\s+/g, ' '), 120)}`];
      }
    }
    if (ev.event === 'result' && ev.result) {
      return [`[result] status=${ev.result.status} turns=${ev.result.num_turns ?? 0}`];
    }
    return [];
  }

  if (backend === 'claude') {
    if (ev.type === 'system' && ev.subtype === 'init') {
      return [
        `[init] session=${ev.session_id || '(pending)'} model=${ev.model || '-'} perm=${ev.permissionMode || '-'}`,
      ];
    }
    if (ev.type === 'system' && ev.subtype === 'api_retry') {
      return [
        `[retry] attempt=${ev.attempt ?? '?'}/${ev.max_retries ?? '?'} status=${ev.error_status ?? '?'}`,
      ];
    }
    if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
      const out = [];
      for (const blk of ev.message.content) {
        if (!blk || typeof blk !== 'object') continue;
        if (blk.type === 'thinking' && blk.thinking) {
          const hl = extractReasoningHeadline(blk.thinking);
          if (hl) out.push(`[focus] ${hl}`);
        } else if (blk.type === 'tool_use') {
          const detail = formatClaudeToolDetail(blk.name, blk.input);
          out.push(`[tool:start] ${blk.name || 'tool'}${detail ? ` ${detail}` : ''}`);
        } else if (blk.type === 'text' && blk.text) {
          out.push(`[msg] ${truncate(blk.text.replace(/\s+/g, ' '), 120)}`);
        }
      }
      return out;
    }
    if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
      const out = [];
      for (const blk of ev.message.content) {
        if (blk?.type === 'tool_result' && blk.is_error) {
          const msg =
            typeof blk.content === 'string'
              ? blk.content
              : Array.isArray(blk.content)
                ? blk.content.map((c) => c?.text || '').join(' ')
                : JSON.stringify(blk.content || '');
          out.push(`[tool:err] ${truncate(msg.replace(/\s+/g, ' '), 120)}`);
        }
      }
      return out;
    }
    if (ev.type === 'result') {
      const cost =
        typeof ev.total_cost_usd === 'number' ? ` cost=$${ev.total_cost_usd.toFixed(4)}` : '';
      return [
        `[result] subtype=${ev.subtype || (ev.is_error ? 'error' : 'success')} turns=${ev.num_turns ?? 0}${cost}`,
      ];
    }
    return [];
  }

  // Codex JSONL
  if (ev.type === 'thread.started' && ev.thread_id) {
    return [`[init] session=${ev.thread_id}`];
  }
  if (ev.type === 'turn.failed') {
    return [`[error] turn failed: ${truncate(ev.error?.message || JSON.stringify(ev.error || ev), 120)}`];
  }
  if (ev.type === 'error') {
    return [`[error] ${truncate(ev.message || JSON.stringify(ev), 120)}`];
  }
  if (ev.item) {
    const it = ev.item;
    const m = it.id ? String(it.id).match(/(\d+)$/) : null;
    const stepTag = m ? `[#${m[1]}] ` : '';
    if (ev.type === 'item.completed' && it.type === 'reasoning' && it.text) {
      const headline = extractReasoningHeadline(it.text);
      return headline ? [`${stepTag}[focus] ${headline}`] : [];
    }
    if (ev.type === 'item.started' && it.type === 'command_execution' && it.command) {
      return [`${stepTag}[cmd:start] ${summarizeCommandPreview(it.command)}`];
    }
    if (ev.type === 'item.completed' && it.type === 'command_execution' && it.command) {
      const code = it.exit_code !== undefined ? ` exit=${it.exit_code}` : '';
      return [`${stepTag}[cmd:done${code}] ${summarizeCommandPreview(it.command)}`];
    }
    if (ev.type === 'item.completed' && it.type === 'file_change') {
      const changes = Array.isArray(it.changes)
        ? it.changes.map((c) => `${c.kind || 'edit'}:${c.path}`).join(', ')
        : it.path || 'files updated';
      return [`${stepTag}[file] ${truncate(changes, 140)}`];
    }
    if (ev.type === 'item.started' && it.type === 'mcp_tool_call') {
      return [`${stepTag}[mcp:start] ${it.server || ''}/${it.tool || it.name || ''}`];
    }
    if (ev.type === 'item.completed' && it.type === 'mcp_tool_call') {
      return [`${stepTag}[mcp:done] ${it.server || ''}/${it.tool || it.name || ''}`];
    }
    if (ev.type === 'item.completed' && it.type === 'agent_message' && it.text) {
      const phase = it.phase ? `:${it.phase}` : '';
      return [`${stepTag}[msg${phase}] ${truncate(it.text.replace(/\s+/g, ' '), 120)}`];
    }
  }
  if (ev.type === 'turn.completed' && ev.usage) {
    const u = ev.usage;
    return [`[done] in=${u.input_tokens ?? 0} cached=${u.cached_input_tokens ?? 0} out=${u.output_tokens ?? 0}`];
  }
  return [];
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
    let claudeAssistantEvents = 0;
    const fallbackRecent = [];

    for (let i = lines.length - 1; i >= 0; i--) {
      let ev;
      try {
        ev = JSON.parse(lines[i]);
      } catch {
        continue;
      }

      if (recentLines.length === 0 && fallbackRecent.length < tailCount) {
        const pls = formatProgressLinesForLog(ev, backend);
        for (let j = pls.length - 1; j >= 0 && fallbackRecent.length < tailCount; j--) {
          fallbackRecent.push(pls[j]);
        }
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
      } else if (backend === 'claude') {
        if (ev.type === 'assistant') {
          claudeAssistantEvents++;
          if (Array.isArray(ev.message?.content)) {
            for (let j = ev.message.content.length - 1; j >= 0; j--) {
              const blk = ev.message.content[j];
              if (!lastFocus && blk?.type === 'tool_use') {
                const detail = formatClaudeToolDetail(blk.name, blk.input);
                lastFocus = detail ? `${blk.name}: ${detail}` : blk.name;
              } else if (!lastFocus && blk?.type === 'thinking' && blk.thinking) {
                lastFocus = extractReasoningHeadline(blk.thinking);
              }
            }
          }
        }
        if (ev.type === 'result' && ev.num_turns !== undefined && lastStep === null) {
          lastStep = `#${ev.num_turns}`;
        }
        if (!lastSummary) {
          const formatted = formatClaudeEvent(ev);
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
        backend !== 'claude' &&
        lastStep !== null &&
        lastFocus &&
        lastSummary &&
        (recentLines.length > 0 || fallbackRecent.length >= tailCount)
      ) {
        break;
      }
    }

    if (backend === 'claude' && lastStep === null && claudeAssistantEvents > 0) {
      lastStep = `#${claudeAssistantEvents}`;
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

function formatClaudeEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;

  if (ev.type === 'system' && ev.subtype === 'init') {
    const model = ev.model ? ` model=${ev.model}` : '';
    const perm = ev.permissionMode ? ` perm=${ev.permissionMode}` : '';
    return `[claude] session=${ev.session_id || '(pending)'}${model}${perm}`;
  }
  if (ev.type === 'system' && ev.subtype === 'api_retry') {
    return `[claude][retry] attempt=${ev.attempt ?? '?'}/${ev.max_retries ?? '?'} status=${ev.error_status ?? '?'}`;
  }
  if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
    const parts = [];
    for (const blk of ev.message.content) {
      if (!blk || typeof blk !== 'object') continue;
      if (blk.type === 'tool_use') {
        const detail = formatClaudeToolDetail(blk.name, blk.input);
        parts.push(`[claude][tool] ${blk.name || 'tool'}${detail ? ` ${detail}` : ''}`);
      } else if (blk.type === 'text' && blk.text) {
        parts.push(`[claude][msg] ${truncate(blk.text.replace(/\s+/g, ' '), 160)}`);
      }
    }
    return parts.length > 0 ? parts.join(' | ') : null;
  }
  if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
    for (const blk of ev.message.content) {
      if (blk?.type === 'tool_result' && blk.is_error) {
        const msg =
          typeof blk.content === 'string'
            ? blk.content
            : Array.isArray(blk.content)
              ? blk.content.map((c) => c?.text || '').join(' ')
              : JSON.stringify(blk.content || '');
        return `[claude][tool:err] ${truncate(msg.replace(/\s+/g, ' '), 140)}`;
      }
    }
    return null;
  }
  if (ev.type === 'result') {
    const u = ev.usage || {};
    const cost = typeof ev.total_cost_usd === 'number' ? `, cost=$${ev.total_cost_usd.toFixed(4)}` : '';
    const cached = (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    return `[claude] result subtype=${ev.subtype || (ev.is_error ? 'error' : 'success')} error=${Boolean(ev.is_error)} turns=${ev.num_turns ?? 0} (in=${u.input_tokens ?? 0}, cached=${cached}, out=${u.output_tokens ?? 0}${cost})`;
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

function resolveSpawnTarget(binary, args) {
  if (process.platform !== 'win32') {
    return { command: binary, args };
  }
  let cmdPath = null;
  if (/\.(cmd|bat)$/i.test(binary) && fs.existsSync(binary)) {
    cmdPath = binary;
  } else if (!path.isAbsolute(binary) && !/\.(exe|com)$/i.test(binary)) {
    const whereRes = spawnSync('where.exe', [binary], { encoding: 'utf8', windowsHide: true });
    if (!whereRes.error && whereRes.status === 0) {
      const candidates = (whereRes.stdout || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const exeMatch = candidates.find((c) => /\.(exe|com)$/i.test(c));
      if (exeMatch) {
        return { command: exeMatch, args };
      }
      const cmdMatch = candidates.find((c) => /\.(cmd|bat)$/i.test(c));
      if (cmdMatch) {
        cmdPath = cmdMatch;
      }
    }
  }

  if (cmdPath) {
    try {
      const content = fs.readFileSync(cmdPath, 'utf8');
      const jsMatch = content.match(/"%(?:dp0|~dp0)%\\([^"\r\n]+\.(?:m?js|cjs))"/i);
      if (jsMatch) {
        const scriptPath = path.resolve(path.dirname(cmdPath), jsMatch[1]);
        if (fs.existsSync(scriptPath)) {
          return { command: process.execPath, args: [scriptPath, ...args] };
        }
      }
    } catch {
      // fall through
    }
  }
  return { command: binary, args };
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

  const resolved = resolveSpawnTarget(binary, args);
  const child = spawn(resolved.command, resolved.args, {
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
        const pls = formatProgressLinesForLog(ev, rawTag);
        if (pls.length > 0) {
          const ts = formatLocalTimestamp();
          for (const pl of pls) {
            progressStream.write(`[${ts}] ${pl}\n`);
          }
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

async function executeClaudeBackend({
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
  const claudeBin = profilesConfig.binaries?.claude || 'claude';
  const model = flags.model || effectiveCfg.model;
  const effort = flags.effort !== undefined ? flags.effort : effectiveCfg.effort || '';
  const sandbox = flags.sandbox || effectiveCfg.sandbox || 'workspace-write';
  const isReadOnly = sandbox === 'read-only';
  const dangerouslyBypass =
    !isReadOnly &&
    Boolean(
      flags['dangerously-bypass'] ||
        effectiveCfg.dangerouslySkipPermissions ||
        effectiveCfg.dangerouslyBypass ||
        sandbox === 'danger-full-access'
    );

  const resolvedAuth = resolveClaudeAuth(flags, effectiveCfg);
  if (effectiveCfg.requireApiKey && !resolvedAuth) {
    throw new Error(
      `Missing API key/token for agent "${agentName}" (claude backend, requireApiKey=true). Fill "agents.${agentName}.apiKey" in profiles.json or set SWARM_CLAUDE_API_KEY / ANTHROPIC_API_KEY.`
    );
  }
  const resolvedBaseUrl = resolveClaudeBaseUrl(flags, effectiveCfg);
  const baseUrl = resolvedBaseUrl.value;

  const childEnv = { ...process.env };
  delete childEnv.CLAUDECODE;
  if (resolvedAuth) {
    if (resolvedAuth.envVar === 'ANTHROPIC_API_KEY') {
      childEnv.ANTHROPIC_API_KEY = resolvedAuth.value;
      delete childEnv.ANTHROPIC_AUTH_TOKEN;
    } else {
      childEnv.ANTHROPIC_AUTH_TOKEN = resolvedAuth.value;
      delete childEnv.ANTHROPIC_API_KEY;
    }
  }
  if (baseUrl) {
    childEnv.ANTHROPIC_BASE_URL = baseUrl;
  }

  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (mode === 'resume') {
    args.push('--resume', sessionId);
    if (effectiveCfg.allowAccountSwitch) {
      args.push('--allow-account-switch');
    }
  }
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (effectiveCfg.fallbackModel) {
    args.push('--fallback-model', String(effectiveCfg.fallbackModel));
  }

  const userAllowedTools = normalizeToolList(effectiveCfg.allowedTools);
  const userDisallowedTools = normalizeToolList(effectiveCfg.disallowedTools);

  let effectiveSandboxDisplay;
  if (isReadOnly) {
    args.push('--permission-mode', 'plan');
    const mergedDisallowed = [...new Set([...CLAUDE_READONLY_DISALLOWED_TOOLS, ...userDisallowedTools])];
    args.push('--disallowedTools', mergedDisallowed.join(','));
    effectiveSandboxDisplay = 'read-only';
  } else if (dangerouslyBypass) {
    args.push('--dangerously-skip-permissions');
    effectiveSandboxDisplay =
      sandbox === 'danger-full-access' ? 'danger-full-access' : `${sandbox} (bypass-permissions)`;
  } else {
    const permMode = effectiveCfg.permissionMode || 'acceptEdits';
    args.push('--permission-mode', permMode);
    effectiveSandboxDisplay = `${sandbox} (${permMode})`;
  }

  if (userAllowedTools.length > 0) {
    args.push('--allowedTools', userAllowedTools.join(','));
  }
  if (!isReadOnly && userDisallowedTools.length > 0) {
    args.push('--disallowedTools', userDisallowedTools.join(','));
  }
  if (flags['disable-mcp'] || effectiveCfg.disableMcp) {
    args.push('--strict-mcp-config');
  }
  if (flags.ephemeral) {
    args.push('--no-session-persistence');
  }
  if (flags.bare || effectiveCfg.bare) {
    args.push('--bare');
  }
  if (effectiveCfg.maxBudgetUsd !== undefined && effectiveCfg.maxBudgetUsd !== null && effectiveCfg.maxBudgetUsd !== '') {
    args.push('--max-budget-usd', String(effectiveCfg.maxBudgetUsd));
  }
  if (effectiveCfg.appendSystemPrompt) {
    args.push('--append-system-prompt', String(effectiveCfg.appendSystemPrompt));
  }
  if (schemaPath) {
    const schemaObj = JSON.parse(stripBom(fs.readFileSync(schemaPath, 'utf8')));
    args.push('--json-schema', JSON.stringify(schemaObj));
  }

  const endpointDisplay = baseUrl || '(default Anthropic API)';
  const authDisplay = resolvedAuth
    ? `${maskSecret(resolvedAuth.value)} (${resolvedAuth.envVar} via ${resolvedAuth.source})`
    : 'native Claude login';
  console.log(
    `[swarm-worker] start run_id=${runId} task=${taskName || '(direct)'} agent=${agentName} backend=claude mode=${mode} model=${model || '(default)'}${effort ? ` effort=${effort}` : ''} sandbox=${effectiveSandboxDisplay} endpoint=${endpointDisplay} auth=${authDisplay} idle_timeout=${idleTimeoutSec}s cwd=${cwd}`
  );
  if (prevRun) {
    console.log(`[swarm-worker] resuming parent_run=${prevRun.run_id} session=${sessionId}`);
  }

  let capturedSessionId = sessionId;
  let ledgerRecorded = false;
  let usage = null;
  let lastAssistantText = '';
  let lastAgentMessage = '';
  let structuredReport = null;
  let gotTerminalResult = false;
  let resultIsError = false;
  let resultSubtype = null;
  let turnError = null;

  const runningMeta = {
    run_id: runId,
    swarm_id: swarmId || null,
    task: taskName || null,
    agent: agentName,
    backend: 'claude',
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

  const captureSession = (sid) => {
    if (!sid || (capturedSessionId === sid && ledgerRecorded)) return;
    capturedSessionId = sid;
    runningMeta.session_id = capturedSessionId;
    writeRunningMarker(runDir, runningMeta);
    ledgerRecorded = true;
    recordLedgerEntry({
      profilesConfig,
      swarmId,
      runId,
      backend: 'claude',
      taskName,
      agentName,
      model,
      sessionId: capturedSessionId,
      cwd,
      status: 'running',
    });
  };

  const { exitCode, idleTimedOut, stderrTail } = await runWithWatchdog({
    binary: claudeBin,
    args,
    cwd,
    env: childEnv,
    stdinPayload: promptText,
    idleTimeoutSec,
    eventsPath,
    progressPath,
    stderrPath,
    rawTag: 'claude',
    onSpawn: (pid) => {
      runningMeta.child_pid = pid;
      writeRunningMarker(runDir, runningMeta);
    },
    onJsonLine: (ev) => {
      if (ev.session_id) {
        captureSession(ev.session_id);
      }
      if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
        for (const blk of ev.message.content) {
          if (blk?.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
            lastAssistantText = blk.text.trim();
          }
        }
      }
      if (ev.type === 'result') {
        gotTerminalResult = true;
        resultIsError = Boolean(ev.is_error);
        resultSubtype = ev.subtype || null;
        if (typeof ev.result === 'string' && ev.result.trim()) {
          lastAgentMessage = ev.result.trim();
        }
        if (ev.structured_output !== undefined) {
          structuredReport = ev.structured_output;
        }
        if (ev.usage || typeof ev.total_cost_usd === 'number') {
          usage = {
            ...(ev.usage || {}),
            ...(typeof ev.total_cost_usd === 'number' ? { total_cost_usd: ev.total_cost_usd } : {}),
            ...(typeof ev.num_turns === 'number' ? { num_turns: ev.num_turns } : {}),
          };
        }
        if (resultIsError) {
          if (Array.isArray(ev.errors) && ev.errors.length > 0) {
            turnError = ev.errors.join('; ');
          } else if (typeof ev.result === 'string' && ev.result.trim()) {
            turnError = ev.result.trim();
          } else {
            turnError = `claude finished with subtype=${resultSubtype || 'error'}`;
          }
        }
      }
      const line = formatClaudeEvent(ev);
      if (line) console.log(line);
    },
  });

  if (!lastAgentMessage && lastAssistantText) {
    lastAgentMessage = lastAssistantText;
  }
  if (!lastAgentMessage && structuredReport !== null) {
    lastAgentMessage = JSON.stringify(structuredReport, null, 2);
  }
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

  const missingTerminalResult = !idleTimedOut && exitCode === 0 && !gotTerminalResult;
  const effectiveExitCode = idleTimedOut
    ? 124
    : exitCode === 0 && (resultIsError || missingTerminalResult)
      ? 1
      : exitCode;
  const ok = !idleTimedOut && exitCode === 0 && gotTerminalResult && !resultIsError && !turnError;
  const error = idleTimedOut
    ? `Idle watchdog timeout: no stdout/stderr activity for ${idleTimeoutSec}s`
    : turnError ||
      (missingTerminalResult ? 'claude exited 0 without emitting a terminal result event' : null) ||
      (exitCode !== 0 ? stderrTail.trim() || `claude exited with code ${exitCode}` : null);

  return {
    backend: 'claude',
    model,
    effort: effort || null,
    sandbox: effectiveSandboxDisplay,
    endpoint: baseUrl ? endpointDisplay : null,
    session_id: capturedSessionId,
    exit_code: effectiveExitCode,
    ok,
    usage,
    error,
    last_message: lastAgentMessage,
    structured_report: structuredReport,
    extraPaths: {},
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
    } else if (backend === 'claude') {
      outcome = await executeClaudeBackend(commonCtx);
    } else {
      throw new Error(`Unsupported backend "${backend}". Expected "codex", "agy", or "claude".`);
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
  for (const [name, rawCfg] of Object.entries(profilesConfig.agents || {})) {
    const cfg = resolveAgentConfig(profilesConfig, name);
    const extNote = rawCfg.extends ? ` (extends ${rawCfg.extends})` : '';
    console.log(`- ${name} [agent=${formatAgentCliDisplay(cfg.backend)}]${extNote}:`);
    console.log(`    llm:            ${cfg.model}`);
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
    } else if (cfg.backend === 'claude') {
      const auth = resolveClaudeAuth({}, cfg);
      const u = resolveClaudeBaseUrl({}, cfg);
      console.log(`    sandbox:        ${cfg.sandbox || 'workspace-write'}`);
      console.log(`    auth:           ${auth ? `${maskSecret(auth.value)} (${auth.envVar} via ${auth.source})` : 'native Claude login'}`);
      console.log(`    baseUrl:        ${u.value ? `${u.value} (${u.source})` : '(default Anthropic API)'}`);
      console.log(`    bypassPerms:    ${Boolean(cfg.dangerouslySkipPermissions || cfg.dangerouslyBypass)}`);
      console.log(`    idleTimeoutSec: ${cfg.idleTimeoutSec ?? profilesConfig.defaultIdleTimeoutSec ?? 600}`);
    }
  }
}

function formatAgentCliDisplay(backend) {
  if (backend === 'antigravity') return 'Antigravity (Native)';
  if (backend === 'codex') return 'Codex CLI';
  if (backend === 'agy') return 'Antigravity CLI (`agy`)';
  if (backend === 'claude') return 'Claude Code CLI';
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
    let acfg = {};
    try {
      acfg = resolveAgentConfig(profilesConfig, tcfg.agent);
    } catch {
      acfg = { backend: 'MISSING_AGENT', model: '?' };
    }
    const merged = mergeAgentAndTask(acfg, tcfg);
    const phase = phaseTitles[tcfg.phase] || tcfg.phase || 'Other';
    const agentCli = formatAgentCliDisplay(merged.backend);
    const model = merged.model || '?';
    const effort = merged.effort ? ` (\`${merged.effort}\`)` : '';
    const llmDisplay = `\`${model}\`${effort}`;

    let modeDisplay = 'Native';
    if (merged.backend === 'antigravity') {
      modeDisplay = tcfg.intervalSec ? `Every \`${tcfg.intervalSec}s\`` : 'Native';
    } else if (merged.backend === 'codex' || merged.backend === 'claude') {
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

function cmdTasks(profilesPath, profilesConfig) {
  console.log(`Profiles file: ${profilesPath}`);
  console.log('');
  console.log(renderRoutingTableMarkdown(profilesConfig));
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

function cleanupClaudeSession(sessionId) {
  const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR
    ? expandHome(process.env.CLAUDE_CONFIG_DIR)
    : path.join(os.homedir(), '.claude');
  const projectsDir = path.join(claudeConfigDir, 'projects');
  if (!fs.existsSync(projectsDir)) {
    return { status: 'already_gone', deletedCount: 0 };
  }

  let deletedCount = 0;
  const projectDirs = fs
    .readdirSync(projectsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(projectsDir, d.name));

  for (const projDir of projectDirs) {
    const jsonlPath = path.join(projDir, `${sessionId}.jsonl`);
    if (fs.existsSync(jsonlPath)) {
      fs.unlinkSync(jsonlPath);
      deletedCount++;
    }
    const subDirPath = path.join(projDir, sessionId);
    if (fs.existsSync(subDirPath) && fs.statSync(subDirPath).isDirectory()) {
      fs.rmSync(subDirPath, { recursive: true, force: true });
      deletedCount++;
    }
  }

  return { status: deletedCount > 0 ? 'deleted' : 'already_gone', deletedCount };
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

    if (e.backend === 'claude') {
      try {
        const cRes = cleanupClaudeSession(e.session_id);
        if (cRes.status === 'deleted') {
          console.log(`  - DELETED [claude] session=${e.session_id} (task=${e.task || '-'})`);
          summary.push({ backend: 'claude', session_id: e.session_id, outcome: 'deleted' });
        } else {
          console.log(`  - ALREADY_GONE [claude] session=${e.session_id}`);
          summary.push({ backend: 'claude', session_id: e.session_id, outcome: 'already_gone' });
        }
      } catch (err) {
        failures++;
        console.log(`  - FAILED [claude] session=${e.session_id}: ${truncate(err.message, 200)}`);
        summary.push({ backend: 'claude', session_id: e.session_id, outcome: 'failed', detail: err.message });
      }
      continue;
    }

    let res;
    if (e.backend === 'codex') {
      const target = resolveSpawnTarget(codexBin, ['delete', '--force', e.session_id]);
      res = spawnSync(target.command, target.args, {
        encoding: 'utf8',
        windowsHide: true,
      });
    } else if (e.backend === 'agy') {
      const target = resolveSpawnTarget(agyBin, ['conversations', 'clean', '--yes', e.session_id]);
      res = spawnSync(target.command, target.args, {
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
  const claudeBin = profilesConfig.binaries?.claude || 'claude';

  const usedAgents = new Set();
  const usedBackends = new Set();
  for (const tcfg of Object.values(profilesConfig.tasks || {})) {
    if (!tcfg?.agent) continue;
    usedAgents.add(tcfg.agent);
    try {
      const acfg = resolveAgentConfig(profilesConfig, tcfg.agent);
      if (acfg.backend) usedBackends.add(acfg.backend);
    } catch {
      // reported below in agents/tasks validation
    }
  }

  const probeBinary = (bin, label, backendKey, prefix = '') => {
    const target = resolveSpawnTarget(bin, ['--version']);
    const res = spawnSync(target.command, target.args, { encoding: 'utf8', windowsHide: true });
    const ok = !res.error && res.status === 0;
    const required = usedBackends.has(backendKey);
    if (ok) {
      console.log(`${label.padEnd(16)}${bin} (${prefix}${res.stdout.trim()})`);
      return true;
    }
    if (required) {
      console.log(
        `${label.padEnd(16)}${bin} (MISSING [REQUIRED by active tasks]: ${res.error?.message || res.stderr.trim()})`
      );
      return false;
    }
    console.log(`${label.padEnd(16)}${bin} (OPTIONAL — not installed; unused by active tasks)`);
    return true;
  };

  const okCodex = probeBinary(codexBin, 'codex_binary:', 'codex');
  const okAgy = probeBinary(agyBin, 'agy_binary:', 'agy', 'agy ');
  const okClaude = probeBinary(claudeBin, 'claude_binary:', 'claude');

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

  let healthy = okCodex && okAgy && okClaude;
  console.log('');
  console.log('agents:');
  for (const [name, rawCfg] of Object.entries(profilesConfig.agents || {})) {
    let cfg;
    try {
      cfg = resolveAgentConfig(profilesConfig, name);
    } catch (err) {
      healthy = false;
      console.log(`  - ${name}: ERROR (${err.message})`);
      continue;
    }
    const extNote = rawCfg.extends ? ` (extends ${rawCfg.extends})` : '';
    const isActive = usedAgents.has(name);
    if (cfg.backend === 'antigravity') {
      console.log(`  - ${name} [antigravity]${extNote}: llm=${cfg.model} -> OK (native)`);
    } else if (cfg.backend === 'codex') {
      const found = cachedSlugs ? cachedSlugs.has(cfg.model) : null;
      const status =
        found === true
          ? 'OK (in models_cache)'
          : found === false
            ? isActive
              ? 'WARNING (not in ~/.codex/models_cache.json)'
              : 'OPTIONAL_WARNING (not in models_cache; unused by active tasks)'
            : 'unchecked';
      if (found === false && isActive) healthy = false;
      console.log(`  - ${name} [codex]${extNote}: llm=${cfg.model} effort=${cfg.effort} -> ${status}`);
    } else if (cfg.backend === 'agy') {
      const k = resolveAgyApiKey({}, cfg);
      const u = resolveAgyBaseUrl({}, cfg);
      const keyStatus = k
        ? `OK (${maskSecret(k.value)} via ${k.source})`
        : isActive
          ? `ACTION_REQUIRED (fill agents.${name}.apiKey in profiles.json or set SWARM_AGY_API_KEY)`
          : `OPTIONAL_UNSET (unused by active tasks)`;
      const urlStatus = u.value
        ? `${u.value} (via ${u.source})`
        : 'default Gemini API (fill agents.' + name + '.baseUrl in profiles.json if using 3rd-party proxy)';
      if (!k && isActive) healthy = false;
      console.log(`  - ${name} [agy]${extNote}: llm=${cfg.model} key=${keyStatus} endpoint=${urlStatus}`);
    } else if (cfg.backend === 'claude') {
      const auth = resolveClaudeAuth({}, cfg);
      const u = resolveClaudeBaseUrl({}, cfg);
      const authStatus = auth
        ? `OK (${maskSecret(auth.value)} via ${auth.source})`
        : cfg.requireApiKey
          ? isActive
            ? `ACTION_REQUIRED (fill agents.${name}.apiKey in profiles.json or set SWARM_CLAUDE_API_KEY)`
            : `OPTIONAL_UNSET (unused by active tasks)`
          : 'OK (native Claude login)';
      const urlStatus = u.value ? `${u.value} (via ${u.source})` : 'default Anthropic API';
      if (cfg.requireApiKey && !auth && isActive) healthy = false;
      console.log(
        `  - ${name} [claude]${extNote}: llm=${cfg.model}${cfg.effort ? ` effort=${cfg.effort}` : ''} auth=${authStatus} endpoint=${urlStatus}`
      );
    } else {
      healthy = false;
      console.log(`  - ${name}${extNote}: INVALID backend "${cfg.backend}"`);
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
  node swarm-worker.mjs doctor
  node swarm-worker.mjs status --run <run_id>
  node swarm-worker.mjs list [--limit 10]

Common options:
  --task <task_name>                    Task from profiles.json (plan_review, implement, test_regression, fix_test_failure, fix_review_defect)
  --swarm-id <id>                       Swarm ledger ID to group & later cleanup only this task's CLI sessions
  --role <coder|tester|fixer|reviewer>  Legacy alias mapped via roleAliases in profiles.json
  --agent <agent_name>                  Override target agent from profiles.json (astra, sol, agy_tester, claude_sonnet)
  --backend <codex|agy|claude>          Override backend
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

Codex / Claude options:
  --sandbox <mode>                      Override sandbox (read-only|workspace-write|danger-full-access)
  --disable-mcp                         Disable MCP servers (Codex: mcp_servers={}; Claude: --strict-mcp-config)
  --dangerously-bypass                  Bypass permission/sandbox checks (not applied in read-only sandbox)
  --ephemeral                           Do not persist session (Codex: --ephemeral; Claude: --no-session-persistence)
  --bare                                Claude-only: pass --bare for minimal deterministic startup

Agy / Claude API options:
  --api-key-env <VAR>                   Environment variable holding the API key
  --base-url <URL>                      Override custom API base URL
  --base-url-env <VAR>                  Environment variable holding the base URL
  --custom-model-name <name>            Agy-only: override customModelsConfig modelName (default: gemini-api://<model>)
`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  if (!cmd || cmd === 'help' || flags.help) {
    printHelp();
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
