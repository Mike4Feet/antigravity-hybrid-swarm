#!/usr/bin/env node
/**
 * Zero-dependency MCP App stdio server for Hybrid Swarm Config Studio.
 *
 * Security & privacy design:
 * - Only `open_config` is visible to the model / Antigravity entrypoints, and it
 *   returns strictly non-secret summary counts (no API keys, tokens, or endpoints).
 * - `get_state` and `save_config` are declared with `visibility: ["app"]`, so they
 *   can only be called by the UI iframe and never appear in model context.
 * - Reuses config resolution & Windows spawn resolution directly from swarm-worker.mjs.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_WORKFLOWS,
  VALID_CONTINUITY_MODES,
  resolveAgentConfig,
  resolveSpawnTarget,
  resolveTaskAgentNames,
  resolveWorkflows,
  validateWorkflowsConfig,
} from '../skills/hybrid-swarm/scripts/swarm-worker.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const HTML_PATH = path.join(__dirname, 'config.html');
const DEFAULT_PROFILES_PATH = path.join(PLUGIN_ROOT, 'skills', 'hybrid-swarm', 'profiles.json');
const DEFAULT_EXAMPLE_PATH = path.join(PLUGIN_ROOT, 'skills', 'hybrid-swarm', 'profiles.example.json');
const APP_URI = 'ui://hybrid-swarm/config.html';
const APP_MIME = 'text/html;profile=mcp-app';

const VALID_BACKENDS = new Set(['antigravity', 'codex', 'agy', 'claude']);
const WRITE_STAGE_TASKS = new Set([
  'implement',
  'test_regression',
  'fix_test_failure',
  'fix_review_defect',
]);
const READONLY_STAGE_TASKS = new Set([
  'plan_review',
  'bug_triage',
  'code_review',
]);

function stripBom(str) {
  return typeof str === 'string' ? str.replace(/^\uFEFF/, '') : str;
}

function validateConfig(config) {
  const errors = [];
  const warnings = [];

  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, errors: ['配置根对象必须是 JSON Object'], warnings };
  }
  if (!config.agents || typeof config.agents !== 'object' || Array.isArray(config.agents)) {
    errors.push('缺少顶层 "agents" 对象');
  }
  if (!config.tasks || typeof config.tasks !== 'object' || Array.isArray(config.tasks)) {
    errors.push('缺少顶层 "tasks" 对象');
  }
  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  if (config.contextContinuity !== undefined) {
    const c = String(config.contextContinuity).trim().toLowerCase();
    if (!VALID_CONTINUITY_MODES.has(c)) {
      errors.push(`顶层 contextContinuity 无效："${config.contextContinuity}"`);
    }
  }
  for (const numKey of ['compactCacheTtlSec', 'compactMinTokens', 'defaultIdleTimeoutSec']) {
    if (config[numKey] !== undefined) {
      const raw = config[numKey];
      const invalidType = raw === null || typeof raw === 'boolean' || (typeof raw === 'string' && raw.trim() === '');
      const n = invalidType ? NaN : Number(raw);
      if (!Number.isFinite(n) || n < 0) {
        errors.push(`顶层 ${numKey} 必须是非负数字`);
      }
    }
  }

  const resolvedBackends = new Map();
  for (const [agentName, rawCfg] of Object.entries(config.agents)) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(agentName)) {
      errors.push(`Agent 槽位 ID "${agentName}" 仅支持字母、数字、下划线和连字符`);
    }
    if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
      errors.push(`Agent "${agentName}" 配置必须是对象`);
      continue;
    }
    let resolved;
    try {
      resolved = resolveAgentConfig(config, agentName);
    } catch (err) {
      errors.push(`Agent "${agentName}": ${err.message}`);
      continue;
    }
    if (!resolved.backend || !VALID_BACKENDS.has(resolved.backend)) {
      errors.push(`Agent "${agentName}" 的 backend 无效："${resolved.backend || ''}"`);
      continue;
    }
    resolvedBackends.set(agentName, resolved.backend);
    if (!resolved.model || !String(resolved.model).trim()) {
      errors.push(`Agent "${agentName}" 缺少模型名称 (model)`);
    }
  }

  const compactorTaskName = config.compactorTask || 'context_compact';
  for (const [taskName, tcfg] of Object.entries(config.tasks)) {
    if (!tcfg || typeof tcfg !== 'object' || Array.isArray(tcfg)) {
      errors.push(`角色 "${taskName}" 配置必须是对象`);
      continue;
    }
    const names = resolveTaskAgentNames(tcfg);
    if (names.length === 0) {
      errors.push(`角色 "${taskName}" 至少需要分配 1 个 Agent`);
      continue;
    }
    const backends = [];
    for (const aName of names) {
      if (!config.agents[aName]) {
        errors.push(`角色 "${taskName}" 引用了不存在的 Agent "${aName}"`);
      } else if (resolvedBackends.has(aName)) {
        backends.push(resolvedBackends.get(aName));
      }
    }

    if (names.length > 1 && backends.includes('antigravity')) {
      errors.push(
        `角色 "${taskName}" 不能将桌面原生 Antigravity 与外部 CLI 混排在容灾数组 [${names.join(', ')}] 中`
      );
    }
    if (taskName === 'monitor' && backends.some((b) => b !== 'antigravity')) {
      errors.push('角色 "monitor" 仅支持 Antigravity 原生（需要内置 schedule 与 swarm 工具）');
    }
    if (taskName === compactorTaskName) {
      if (backends.includes('antigravity') || backends.length === 0) {
        errors.push(`角色 "${taskName}" 仅支持外部 CLI（codex / agy / claude），不可使用原生 Antigravity`);
      }
    }
    const usesSandboxCli = backends.some((b) => b === 'codex' || b === 'claude');
    if (usesSandboxCli && WRITE_STAGE_TASKS.has(taskName) && tcfg.sandbox === 'read-only') {
      errors.push(`写代码/测试角色 "${taskName}" 的沙箱不可设为 read-only`);
    }
    if (usesSandboxCli && READONLY_STAGE_TASKS.has(taskName) && tcfg.sandbox && tcfg.sandbox !== 'read-only') {
      warnings.push(`只读评审角色 "${taskName}" 建议保持 sandbox="read-only"`);
    }
  }

  for (const [alias, target] of Object.entries(config.roleAliases || {})) {
    if (!config.tasks[target]) {
      errors.push(`roleAliases.${alias} 指向不存在的角色 "${target}"`);
    }
  }

  const wfVal = validateWorkflowsConfig(config.workflows, config.tasks, { lang: 'zh' });
  errors.push(...wfVal.errors);
  warnings.push(...wfVal.warnings);

  return { ok: errors.length === 0, errors, warnings };
}

function firstSetEnvName(names, env = process.env) {
  for (const name of names) {
    const val = env?.[name];
    if (typeof val === 'string' && val.trim().length > 0) return name;
  }
  return null;
}

function probeBinaryVersion(bin, stripPrefix = '') {
  try {
    const target = resolveSpawnTarget(bin, ['--version']);
    const res = spawnSync(target.command, target.args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    if (!res.error && res.status === 0) {
      let ver = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0].trim();
      if (stripPrefix && ver.toLowerCase().startsWith(stripPrefix.toLowerCase())) {
        ver = ver.slice(stripPrefix.length).trim();
      }
      return { installed: true, version: ver || 'installed' };
    }
  } catch {
    // ignore probe failure
  }
  return { installed: false, version: '' };
}

function probeEnvironment(config = {}, env = process.env) {
  const bins = config?.binaries || {};
  const codexBin = bins.codex || 'codex';
  const agyBin = bins.agy || 'agy';
  const claudeBin = bins.claude || 'claude';

  const codexProbe = probeBinaryVersion(codexBin, 'codex-cli');
  const agyProbe = probeBinaryVersion(agyBin, 'agy');
  const claudeProbe = probeBinaryVersion(claudeBin);

  let codexModels = [];
  const codexHome =
    env && typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim()
      ? path.resolve(env.CODEX_HOME.trim())
      : path.join(os.homedir(), '.codex');
  const cachePath = path.join(codexHome, 'models_cache.json');
  if (fs.existsSync(cachePath)) {
    try {
      const cache = JSON.parse(stripBom(fs.readFileSync(cachePath, 'utf8')));
      if (Array.isArray(cache?.models)) {
        codexModels = [...new Set(cache.models.map((m) => m?.slug).filter(Boolean))].sort();
      }
    } catch {
      codexModels = [];
    }
  }

  return {
    nodeVersion: process.version,
    codex: { ...codexProbe, binary: codexBin, models: codexModels },
    agy: { ...agyProbe, binary: agyBin },
    claude: { ...claudeProbe, binary: claudeBin },
    envVars: {
      agyKeyEnv: firstSetEnvName(['SWARM_AGY_API_KEY', 'GEMINI_API_KEY'], env),
      claudeAuthEnv: firstSetEnvName(
        ['SWARM_CLAUDE_AUTH_TOKEN', 'SWARM_CLAUDE_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'],
        env
      ),
    },
  };
}

function loadConfigState({
  profilesPath = DEFAULT_PROFILES_PATH,
  examplePath = DEFAULT_EXAMPLE_PATH,
  env = process.env,
} = {}) {
  const hasProfilesFile = fs.existsSync(profilesPath);
  const targetPath = hasProfilesFile ? profilesPath : examplePath;

  let config = null;
  let parseError = null;
  if (fs.existsSync(targetPath)) {
    try {
      config = JSON.parse(stripBom(fs.readFileSync(targetPath, 'utf8')));
    } catch (err) {
      parseError = `无法解析 ${path.basename(targetPath)}: ${err.message}`;
    }
  } else {
    parseError = `未找到 ${profilesPath} 或 ${examplePath}`;
  }

  const probedEnv = probeEnvironment(config || {}, env);
  const validation = config ? validateConfig(config) : { ok: false, errors: [parseError], warnings: [] };

  return {
    profilesPath,
    hasProfilesFile,
    isNewFromExample: !hasProfilesFile && Boolean(config),
    parseError,
    config,
    env: probedEnv,
    validation,
  };
}

function saveConfigAtomic(config, { profilesPath = DEFAULT_PROFILES_PATH } = {}) {
  const validation = validateConfig(config);
  if (!validation.ok) {
    return { ok: false, errors: validation.errors, warnings: validation.warnings };
  }

  const dir = path.dirname(profilesPath);
  fs.mkdirSync(dir, { recursive: true });
  const serialized = JSON.stringify(config, null, 2) + '\n';
  const tmpPath = `${profilesPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, profilesPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    return { ok: false, errors: [`写入 profiles.json 失败: ${err.message}`], warnings: validation.warnings };
  }

  return {
    ok: true,
    profilesPath,
    savedAt: new Date().toISOString(),
    agentCount: Object.keys(config.agents || {}).length,
    taskCount: Object.keys(config.tasks || {}).length,
    workflowCount: Object.keys(resolveWorkflows(config)).length,
    warnings: validation.warnings,
  };
}

const TOOLS = [
  {
    name: 'open_config',
    title: 'Hybrid Swarm',
    description:
      'Open the Hybrid Swarm visual configuration studio to manage agent profiles, task routing, failover chains, #plan/#dev/#fix workflows, and profiles.json.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Hybrid Swarm' },
          { type: 'global', title: 'Hybrid Swarm' },
        ],
      },
    },
  },
  {
    name: 'get_state',
    title: 'Load Hybrid Swarm State',
    description: 'Read local profiles.json and probe local CLI/model availability for the Config Studio UI.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'save_config',
    title: 'Save profiles.json',
    description: 'Validate and atomically write profiles.json from the Config Studio UI.',
    inputSchema: {
      type: 'object',
      properties: {
        config: { type: 'object' },
      },
      required: ['config'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function handleRequest(req) {
  const { id, method, params } = req;
  if (id === undefined || id === null) {
    return;
  }

  switch (method) {
    case 'initialize':
      sendResult(id, {
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: 'hybrid-swarm-config',
          version: '0.5.0',
        },
      });
      return;

    case 'ping':
      sendResult(id, {});
      return;

    case 'resources/list':
      sendResult(id, {
        resources: [
          {
            uri: APP_URI,
            name: 'Hybrid Swarm Config Studio',
            mimeType: APP_MIME,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
      return;

    case 'resources/read': {
      const uri = params?.uri;
      if (uri !== APP_URI) {
        sendError(id, -32602, `Unknown resource URI: ${uri}`);
        return;
      }
      const html = fs.readFileSync(HTML_PATH, 'utf8');
      sendResult(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
      return;
    }

    case 'tools/list':
      sendResult(id, { tools: TOOLS });
      return;

    case 'tools/call': {
      const name = params?.name;
      const args = params?.arguments || {};

      if (name === 'open_config') {
        // Strictly non-secret summary only — full config (with local API keys) is loaded
        // privately by the UI via the app-only `get_state` tool.
        const hasProfiles = fs.existsSync(DEFAULT_PROFILES_PATH);
        let agentCount = 0;
        let taskCount = 0;
        let workflowCount = Object.keys(DEFAULT_WORKFLOWS).length;
        try {
          const p = hasProfiles ? DEFAULT_PROFILES_PATH : DEFAULT_EXAMPLE_PATH;
          const parsed = JSON.parse(stripBom(fs.readFileSync(p, 'utf8')));
          agentCount = Object.keys(parsed?.agents || {}).length;
          taskCount = Object.keys(parsed?.tasks || {}).length;
          workflowCount = Object.keys(resolveWorkflows(parsed)).length;
        } catch {
          // ignore
        }
        sendResult(id, {
          content: [
            {
              type: 'text',
              text: `Opened Hybrid Swarm Config Studio (${hasProfiles ? 'profiles.json' : 'new from profiles.example.json'}, ${agentCount} agents, ${taskCount} tasks, ${workflowCount} workflows).`,
            },
          ],
          structuredContent: {
            ready: true,
            hasProfilesFile: hasProfiles,
            agentCount,
            taskCount,
            workflowCount,
          },
        });
        return;
      }

      if (name === 'get_state') {
        const statePayload = loadConfigState();
        sendResult(id, {
          content: [{ type: 'text', text: 'Loaded Hybrid Swarm configuration state.' }],
          structuredContent: statePayload,
        });
        return;
      }

      if (name === 'save_config') {
        const res = saveConfigAtomic(args.config);
        sendResult(id, {
          isError: !res.ok,
          content: [
            {
              type: 'text',
              text: res.ok
                ? `Saved profiles.json (${res.agentCount} agents, ${res.taskCount} tasks, ${res.workflowCount} workflows).`
                : `Validation failed: ${(res.errors || []).join('; ')}`,
            },
          ],
          structuredContent: res,
        });
        return;
      }

      sendError(id, -32602, `Unknown tool: ${name}`);
      return;
    }

    default:
      sendError(id, -32601, `Method not found: ${method}`);
  }
}

export { validateConfig, probeEnvironment, loadConfigState, saveConfigAtomic };

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const realpathFn = fs.realpathSync.native || fs.realpathSync;
  try {
    const a = realpathFn(process.argv[1]);
    const b = realpathFn(__filename);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    const a = path.resolve(process.argv[1]);
    const b = path.resolve(__filename);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  }
})();

if (isDirectRun) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (err) {
      process.stderr.write(`[hybrid-swarm-mcp] parse error: ${err.message}\n`);
      return;
    }
    try {
      handleRequest(msg);
    } catch (err) {
      process.stderr.write(`[hybrid-swarm-mcp] handler error: ${err.message}\n`);
      if (msg && msg.id !== undefined && msg.id !== null) {
        sendError(msg.id, -32603, err?.message || 'Internal server error');
      }
    }
  });
}
