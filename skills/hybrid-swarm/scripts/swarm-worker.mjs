#!/usr/bin/env node
/**
 * swarm-worker.mjs (v0.5.0)
 *
 * Zero-dependency tri-backend runner with three-layer (`agents` + `tasks` + `workflows`)
 * routing, configurable `#plan`/`#dev`/`#fix` S/M/L workflow presets & round caps,
 * ordered multi-agent failover (`tasks.<task>.agents: [agentA, agentB]`), and
 * automatic context compaction (`contextContinuity: "auto" | "compact" | "resume"`)
 * bridging Antigravity Swarm to:
 *   1. OpenAI Codex CLI  (`backend: "codex"`  -> `codex exec` / `codex exec resume`)
 *   2. Antigravity CLI   (`backend: "agy"`    -> `agy --input-format stream-json --output-format stream-json --settings <tmp>`)
 *   3. Claude Code CLI   (`backend: "claude"` -> `claude -p --output-format stream-json --verbose [--resume <id>]`)
 *
 * Key guarantees:
 * - Ordered task failover: if `agentA` fails at startup (404/auth/quota/missing CLI),
 *   immediately falls back to `agentB`; if `agentA` fails mid-run after partial
 *   progress, automatically compacts progress via `tasks.context_compact` and
 *   hands off to `agentB` in a clean session.
 * - Context continuity (`auto` / `compact` / `resume` / `fresh`): avoids cold-cache
 *   token snowballs on expired or cross-model/cross-CLI resumes by compacting
 *   prior lineage + live Git state via a lightweight model (e.g. Helium).
 * - Blocks unauthorized `--agent` overrides that are not in `tasks.<task>.agents`
 *   (unless `--allow-agent-override` is explicitly passed for manual debugging).
 * - Credentials are passed strictly via child process memory (`env`) and masked
 *   in every log, `profiles`, `doctor`, and `result.json` output.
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
  'enable-mcp',
  'dangerously-bypass',
  'subagents',
  'no-subagents',
  'bare',
  'allow-agent-override',
  'json-result',
  'dry-run',
  'purge-runs',
  'help',
]);

const SWARM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_CONTINUITY_MODES = new Set(['auto', 'compact', 'resume', 'fresh']);
const DEFAULT_COMPACTOR_TASK = 'context_compact';
const DEFAULT_COMPACT_TTL_SEC = 300;
const DEFAULT_COMPACT_MIN_TOKENS = 40000;

const WORKFLOW_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_WORKFLOW_IDS = new Set(['plan', 'dev', 'fix', 'auto', 'a']);
const VALID_WORKFLOW_CATEGORIES = new Set(['plan', 'dev', 'fix']);
const VALID_WORKFLOW_TIERS = new Set(['s', 'm', 'l', 'custom']);
const VALID_BUG_TRIAGE_MODES = new Set(['off', 'on_demand', 'always']);
const VALID_WORKFLOW_STAGE_KEYS = new Set([
  'bugTriage',
  'designPlan',
  'planReview',
  'testDesign',
  'implement',
  'testRegression',
  'codeReview',
  'monitor',
]);
const VALID_WORKFLOW_LIMIT_KEYS = new Set(['planReview', 'testRegression', 'codeReview']);

const DEFAULT_WORKFLOWS = Object.freeze({
  'plan-s': {
    label: '小型（快速草案）',
    category: 'plan',
    tier: 's',
    enabled: true,
    when: '单模块轻量设计或思路草拟，直出方案不跑独立评审',
    stages: {
      bugTriage: 'off',
      designPlan: true,
      planReview: false,
      testDesign: false,
      implement: false,
      testRegression: false,
      codeReview: false,
      monitor: false,
    },
    limits: { planReview: null, testRegression: null, codeReview: null },
  },
  'plan-m': {
    label: '中型（单轮审定）',
    category: 'plan',
    tier: 'm',
    enabled: true,
    when: '常规功能方案设计，经 1 轮独立评审与修订定稿即收尾',
    stages: {
      bugTriage: 'off',
      designPlan: true,
      planReview: true,
      testDesign: false,
      implement: false,
      testRegression: false,
      codeReview: false,
      monitor: false,
    },
    limits: { planReview: 1, testRegression: null, codeReview: null },
  },
  'plan-l': {
    label: '大型（深度评审 + 测试清单）',
    category: 'plan',
    tier: 'l',
    enabled: true,
    when: '跨模块架构、协议变更或高风险改造方案，评审至无缺陷并同步产出最小测试清单',
    stages: {
      bugTriage: 'off',
      designPlan: true,
      planReview: true,
      testDesign: true,
      implement: false,
      testRegression: false,
      codeReview: false,
      monitor: false,
    },
    limits: { planReview: null, testRegression: null, codeReview: null },
  },
  'dev-s': {
    label: '小型（轻量直改）',
    category: 'dev',
    tier: 's',
    enabled: true,
    when: '<=2 个文件、边界清晰的小功能或局部调整，跳过方案与测试清单直奔开发',
    stages: {
      bugTriage: 'on_demand',
      designPlan: false,
      planReview: false,
      testDesign: false,
      implement: true,
      testRegression: true,
      codeReview: true,
      monitor: false,
    },
    limits: { planReview: 1, testRegression: 2, codeReview: 1 },
  },
  'dev-m': {
    label: '中型（标准开发）',
    category: 'dev',
    tier: 'm',
    enabled: true,
    when: '单仓多文件（约 3-8 个文件）常规需求，产出方案与测试清单后开发，省去多轮方案评审',
    stages: {
      bugTriage: 'on_demand',
      designPlan: true,
      planReview: false,
      testDesign: true,
      implement: true,
      testRegression: true,
      codeReview: true,
      monitor: true,
    },
    limits: { planReview: 1, testRegression: 3, codeReview: 1 },
  },
  'dev-l': {
    label: '大型（全链路开发）',
    category: 'dev',
    tier: 'l',
    enabled: true,
    when: '跨模块/跨层架构、协议扩展或多批次大体量开发，执行完整评审与回归闭环',
    stages: {
      bugTriage: 'on_demand',
      designPlan: true,
      planReview: true,
      testDesign: true,
      implement: true,
      testRegression: true,
      codeReview: true,
      monitor: true,
    },
    limits: { planReview: 2, testRegression: null, codeReview: null },
  },
  'fix-s': {
    label: '小型（已知快修）',
    category: 'fix',
    tier: 's',
    enabled: true,
    when: '根因位置已知或单文件局部小修，跳过前置定位、方案与测试清单快速修复',
    stages: {
      bugTriage: 'on_demand',
      designPlan: false,
      planReview: false,
      testDesign: false,
      implement: true,
      testRegression: true,
      codeReview: true,
      monitor: false,
    },
    limits: { planReview: 1, testRegression: 2, codeReview: 1 },
  },
  'fix-m': {
    label: '中型（定位修复）',
    category: 'fix',
    tier: 'm',
    enabled: true,
    when: '根因未知的常规缺陷，先执行根因定位，跳过方案与测试清单直接修复验证',
    stages: {
      bugTriage: 'always',
      designPlan: false,
      planReview: false,
      testDesign: false,
      implement: true,
      testRegression: true,
      codeReview: true,
      monitor: true,
    },
    limits: { planReview: 1, testRegression: 3, codeReview: 1 },
  },
  'fix-l': {
    label: '大型（疑难重修）',
    category: 'fix',
    tier: 'l',
    enabled: true,
    when: '跨模块状态机、并发时序或协议级疑难缺陷，定位后需先制定并评审修复方案再动刀',
    stages: {
      bugTriage: 'always',
      designPlan: true,
      planReview: true,
      testDesign: true,
      implement: true,
      testRegression: true,
      codeReview: true,
      monitor: true,
    },
    limits: { planReview: 1, testRegression: null, codeReview: 2 },
  },
});

function normalizeBugTriageMode(val) {
  if (val === undefined || val === false) return 'off';
  if (val === true) return 'always';
  return typeof val === 'string' ? val.trim().toLowerCase() : '';
}

function validateWorkflowId(wfId, lang = 'en') {
  const id = String(wfId ?? '');
  const zh = lang === 'zh';
  if (id.length < 2 || id.length > 32 || !WORKFLOW_ID_RE.test(id)) {
    return zh
      ? `工作流 ID "${id}" 仅支持 2-32 位小写字母、数字和单连字符（如 fix-s、dev-hotfix）`
      : `workflow ID "${id}" must be 2-32 chars of lowercase letters, digits, and single hyphens`;
  }
  if (RESERVED_WORKFLOW_IDS.has(id)) {
    return zh
      ? `工作流 ID "${id}" 为系统保留大类/关键字（plan / dev / fix / auto / a）`
      : `workflow ID "${id}" is a reserved category/keyword (plan / dev / fix / auto / a)`;
  }
  if (id.endsWith('-a') || id.endsWith('-auto')) {
    return zh
      ? `工作流 ID "${id}" 不能以 "-a" 或 "-auto" 结尾（该后缀专用于动态升降档标签 #<id>-a）`
      : `workflow ID "${id}" must not end with "-a" or "-auto" (reserved for adaptive tag #<id>-a)`;
  }
  return null;
}

function normalizeWorkflowEntry(raw = {}) {
  const stages = raw?.stages && typeof raw.stages === 'object' && !Array.isArray(raw.stages) ? raw.stages : {};
  const limits = raw?.limits && typeof raw.limits === 'object' && !Array.isArray(raw.limits) ? raw.limits : {};
  const bugTriage = normalizeBugTriageMode(stages.bugTriage);
  const designPlan = Boolean(stages.designPlan);
  const implement = Boolean(stages.implement);
  return {
    label: typeof raw?.label === 'string' ? raw.label.trim() : '',
    category: typeof raw?.category === 'string' ? raw.category.trim().toLowerCase() : 'dev',
    tier: typeof raw?.tier === 'string' && raw.tier.trim() ? raw.tier.trim().toLowerCase() : 'custom',
    enabled: raw?.enabled !== false,
    when: typeof raw?.when === 'string' ? raw.when.trim() : '',
    stages: {
      bugTriage: VALID_BUG_TRIAGE_MODES.has(bugTriage) ? bugTriage : 'off',
      designPlan,
      planReview: designPlan ? Boolean(stages.planReview) : false,
      testDesign: Boolean(stages.testDesign),
      implement,
      testRegression: implement ? Boolean(stages.testRegression) : false,
      codeReview: implement ? Boolean(stages.codeReview) : false,
      monitor: Boolean(stages.monitor),
    },
    limits: {
      planReview: limits.planReview === null || limits.planReview === undefined ? null : limits.planReview,
      testRegression:
        limits.testRegression === null || limits.testRegression === undefined ? null : limits.testRegression,
      codeReview: limits.codeReview === null || limits.codeReview === undefined ? null : limits.codeReview,
    },
  };
}

function resolveWorkflows(profilesConfig) {
  const src =
    profilesConfig && profilesConfig.workflows !== undefined ? profilesConfig.workflows : DEFAULT_WORKFLOWS;
  if (!src || typeof src !== 'object' || Array.isArray(src)) {
    return {};
  }
  const out = {};
  for (const [id, raw] of Object.entries(src)) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      out[id] = normalizeWorkflowEntry(raw);
    }
  }
  return out;
}

function validateWorkflowsConfig(workflows, tasksMap = null, { lang = 'en' } = {}) {
  const errors = [];
  const warnings = [];
  const zh = lang === 'zh';

  if (workflows === undefined) {
    return { ok: true, errors, warnings };
  }
  if (!workflows || typeof workflows !== 'object' || Array.isArray(workflows)) {
    errors.push(zh ? '顶层 "workflows" 必须是 JSON Object' : 'top-level "workflows" must be a JSON object');
    return { ok: false, errors, warnings };
  }

  const entries = Object.entries(workflows);
  if (entries.length === 0) {
    errors.push(zh ? '"workflows" 至少需要保留 1 条工作流' : '"workflows" must define at least 1 workflow');
    return { ok: false, errors, warnings };
  }

  let enabledCount = 0;
  for (const [wfId, wf] of entries) {
    const idErr = validateWorkflowId(wfId, lang);
    if (idErr) errors.push(idErr);

    if (!wf || typeof wf !== 'object' || Array.isArray(wf)) {
      errors.push(zh ? `工作流 "${wfId}" 配置必须是对象` : `workflow "${wfId}" must be an object`);
      continue;
    }
    if (typeof wf.label !== 'string' || !wf.label.trim()) {
      errors.push(zh ? `工作流 "${wfId}" 缺少名称 (label)` : `workflow "${wfId}" is missing a non-empty "label"`);
    }
    const cat = typeof wf.category === 'string' ? wf.category.trim().toLowerCase() : '';
    if (!VALID_WORKFLOW_CATEGORIES.has(cat)) {
      errors.push(
        zh
          ? `工作流 "${wfId}" 的 category 无效："${wf.category ?? ''}"（应为 plan / dev / fix）`
          : `workflow "${wfId}" has invalid category "${wf.category ?? ''}" (expected plan|dev|fix)`
      );
    }
    if (wf.tier !== undefined) {
      const tier = typeof wf.tier === 'string' ? wf.tier.trim().toLowerCase() : '';
      if (!VALID_WORKFLOW_TIERS.has(tier)) {
        errors.push(
          zh
            ? `工作流 "${wfId}" 的 tier 无效："${wf.tier}"（应为 s / m / l / custom）`
            : `workflow "${wfId}" has invalid tier "${wf.tier}" (expected s|m|l|custom)`
        );
      }
    }
    if (wf.enabled !== undefined && typeof wf.enabled !== 'boolean') {
      errors.push(
        zh ? `工作流 "${wfId}" 的 enabled 必须是布尔值` : `workflow "${wfId}" "enabled" must be a boolean`
      );
    }
    if (wf.enabled !== false) enabledCount++;
    if (wf.when !== undefined && typeof wf.when !== 'string') {
      errors.push(zh ? `工作流 "${wfId}" 的 when 必须是字符串` : `workflow "${wfId}" "when" must be a string`);
    }

    if (!wf.stages || typeof wf.stages !== 'object' || Array.isArray(wf.stages)) {
      errors.push(
        zh ? `工作流 "${wfId}" 缺少 stages 阶段配置对象` : `workflow "${wfId}" is missing "stages" object`
      );
      continue;
    }
    for (const sk of Object.keys(wf.stages)) {
      if (!VALID_WORKFLOW_STAGE_KEYS.has(sk)) {
        errors.push(
          zh
            ? `工作流 "${wfId}" 包含未知阶段字段 stages.${sk}`
            : `workflow "${wfId}" has unknown stage key "stages.${sk}"`
        );
      }
    }
    const btMode = normalizeBugTriageMode(wf.stages.bugTriage);
    if (!VALID_BUG_TRIAGE_MODES.has(btMode)) {
      errors.push(
        zh
          ? `工作流 "${wfId}" 的 stages.bugTriage 无效："${wf.stages.bugTriage}"（应为 off / on_demand / always）`
          : `workflow "${wfId}" has invalid stages.bugTriage "${wf.stages.bugTriage}" (expected off|on_demand|always)`
      );
    }
    for (const bk of [
      'designPlan',
      'planReview',
      'testDesign',
      'implement',
      'testRegression',
      'codeReview',
      'monitor',
    ]) {
      if (wf.stages[bk] !== undefined && typeof wf.stages[bk] !== 'boolean') {
        errors.push(
          zh
            ? `工作流 "${wfId}" 的 stages.${bk} 必须是布尔值`
            : `workflow "${wfId}" "stages.${bk}" must be a boolean`
        );
      }
    }

    const hasDesign = wf.stages.designPlan === true;
    const hasImpl = wf.stages.implement === true;
    if (!hasDesign && !hasImpl && btMode !== 'always') {
      errors.push(
        zh
          ? `工作流 "${wfId}" 至少需开启「方案」、「开发」或「前置必跑定位」之一`
          : `workflow "${wfId}" must enable at least one of designPlan, implement, or bugTriage="always"`
      );
    }
    if (wf.stages.planReview === true && !hasDesign) {
      errors.push(
        zh
          ? `工作流 "${wfId}" 开启了「方案评审」，必须同时开启「方案」阶段`
          : `workflow "${wfId}" enables planReview without designPlan`
      );
    }
    if ((wf.stages.testRegression === true || wf.stages.codeReview === true) && !hasImpl) {
      errors.push(
        zh
          ? `工作流 "${wfId}" 开启了「测试回归」或「Code Review」，必须同时开启「开发」阶段`
          : `workflow "${wfId}" enables testRegression or codeReview without implement`
      );
    }

    if (wf.limits !== undefined) {
      if (!wf.limits || typeof wf.limits !== 'object' || Array.isArray(wf.limits)) {
        errors.push(zh ? `工作流 "${wfId}" 的 limits 必须是对象` : `workflow "${wfId}" "limits" must be an object`);
      } else {
        for (const [lk, rawLim] of Object.entries(wf.limits)) {
          if (!VALID_WORKFLOW_LIMIT_KEYS.has(lk)) {
            errors.push(
              zh
                ? `工作流 "${wfId}" 包含未知轮次字段 limits.${lk}`
                : `workflow "${wfId}" has unknown limit key "limits.${lk}"`
            );
            continue;
          }
          if (rawLim === null || rawLim === undefined) continue;
          const validInt = typeof rawLim === 'number' && Number.isInteger(rawLim) && rawLim >= 1 && rawLim <= 99;
          if (!validInt) {
            errors.push(
              zh
                ? `工作流 "${wfId}" 的 limits.${lk} 必须是 1-99 的正整数或 null（代表 ∞）`
                : `workflow "${wfId}" limits.${lk} must be an integer in 1..99 or null (infinite)`
            );
          }
        }
      }
    }

    if (tasksMap && typeof tasksMap === 'object' && wf.enabled !== false) {
      const neededTasks = [];
      if (btMode !== 'off') neededTasks.push('bug_triage');
      if (hasDesign) neededTasks.push('design_plan');
      if (wf.stages.planReview === true) neededTasks.push('plan_review', 'plan_refine');
      if (wf.stages.testDesign === true) neededTasks.push('test_design');
      if (hasImpl) neededTasks.push('implement');
      if (wf.stages.testRegression === true) neededTasks.push('test_regression', 'fix_test_failure');
      if (wf.stages.codeReview === true) neededTasks.push('code_review', 'fix_review_defect');
      if (wf.stages.monitor === true) neededTasks.push('monitor');
      const missingTasks = neededTasks.filter((t) => !tasksMap[t]);
      if (missingTasks.length > 0) {
        warnings.push(
          zh
            ? `工作流 "${wfId}" 启用了尚未在 tasks 中定义的角色：${missingTasks.join(', ')}`
            : `workflow "${wfId}" references stage task(s) missing from tasks: ${missingTasks.join(', ')}`
        );
      }
    }
  }

  if (enabledCount === 0) {
    errors.push(
      zh ? '至少需要启用 (enabled: true) 1 条工作流' : 'at least 1 workflow must be enabled (enabled: true)'
    );
  }

  return { ok: errors.length === 0, errors, warnings };
}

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
  'noTools',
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

function resolveTaskAgentNames(taskCfg) {
  if (!taskCfg || typeof taskCfg !== 'object') return [];
  if (Array.isArray(taskCfg.agents)) {
    const seen = new Set();
    const list = [];
    for (const item of taskCfg.agents) {
      const name = typeof item === 'string' ? item.trim() : '';
      if (name && !seen.has(name)) {
        seen.add(name);
        list.push(name);
      }
    }
    return list;
  }
  if (typeof taskCfg.agent === 'string' && taskCfg.agent.trim().length > 0) {
    return [taskCfg.agent.trim()];
  }
  return [];
}

function resolveContinuityPolicy(flags, profilesConfig) {
  const raw = String(flags.continuity || profilesConfig.contextContinuity || 'auto')
    .trim()
    .toLowerCase();
  if (!VALID_CONTINUITY_MODES.has(raw)) {
    throw new Error(
      `Invalid continuity mode "${raw}". Expected one of: [${[...VALID_CONTINUITY_MODES].join(', ')}].`
    );
  }
  return raw;
}

function resolveCompactTtlSec(flags, profilesConfig) {
  const raw =
    flags['compact-ttl'] !== undefined
      ? flags['compact-ttl']
      : profilesConfig.compactCacheTtlSec !== undefined
        ? profilesConfig.compactCacheTtlSec
        : DEFAULT_COMPACT_TTL_SEC;
  if (typeof raw === 'string' && raw.trim() === '') {
    throw new Error('Invalid compact cache TTL seconds: (empty)');
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid compact cache TTL seconds: ${raw}`);
  }
  return n;
}

function resolveCompactMinTokens(flags, profilesConfig) {
  const raw =
    flags['compact-min-tokens'] !== undefined
      ? flags['compact-min-tokens']
      : profilesConfig.compactMinTokens !== undefined
        ? profilesConfig.compactMinTokens
        : DEFAULT_COMPACT_MIN_TOKENS;
  if (typeof raw === 'string' && raw.trim() === '') {
    throw new Error('Invalid compact min tokens: (empty)');
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid compact min tokens: ${raw}`);
  }
  return Math.round(n);
}

function resolveExecutionPlan({ mode = 'run', flags, profilesConfig, prevRun }) {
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
  let configuredAgents = [];
  if (requestedTask) {
    taskCfg = profilesConfig.tasks?.[requestedTask];
    if (!taskCfg) {
      const validTasks = Object.keys(profilesConfig.tasks || {}).join(', ');
      const validAliases = Object.keys(aliases).join(', ');
      throw new Error(
        `Unknown task/role "${flags.task || flags.role || requestedTask}". Available tasks: [${validTasks}]${validAliases ? `; aliases: [${validAliases}]` : ''}.`
      );
    }
    configuredAgents = resolveTaskAgentNames(taskCfg);
    if (configuredAgents.length === 0) {
      throw new Error(
        `Task "${requestedTask}" has no configured agents. Set "tasks.${requestedTask}.agents": ["<agent>"] in profiles.json.`
      );
    }
  }

  let candidateNames = [];
  let stickyResumedAgent = null;
  if (flags.agent) {
    const requestedAgent = String(flags.agent).trim();
    if (
      requestedTask &&
      !configuredAgents.includes(requestedAgent) &&
      !flags['allow-agent-override']
    ) {
      throw new Error(
        `Agent "${requestedAgent}" is not authorized for task "${requestedTask}" (configured agents: [${configuredAgents.join(', ')}]). Edit "tasks.${requestedTask}.agents" in profiles.json, or pass --allow-agent-override for manual CLI debugging.`
      );
    }
    candidateNames = [requestedAgent];
  } else if (configuredAgents.length > 0) {
    candidateNames = [...configuredAgents];
    // On same-task resume after a failover-completed run, keep the previously
    // successful agent first so it continues on its warm session instead of
    // bouncing back to the failed primary across backends.
    const prevTaskNormalized = prevRun?.task || (prevRun?.role ? aliases[prevRun.role] || prevRun.role : null);
    if (
      mode === 'resume' &&
      prevRun?.agent &&
      prevRun.ok !== false &&
      (!prevTaskNormalized || prevTaskNormalized === requestedTask) &&
      candidateNames.includes(prevRun.agent) &&
      candidateNames[0] !== prevRun.agent
    ) {
      stickyResumedAgent = prevRun.agent;
      candidateNames = [
        prevRun.agent,
        ...candidateNames.filter((name) => name !== prevRun.agent),
      ];
    }
  } else if (prevRun?.agent) {
    candidateNames = [prevRun.agent];
  } else {
    throw new Error('Could not resolve target agent. Specify --task <task> or --agent <agent>.');
  }

  const candidates = candidateNames.map((agentName) => {
    const agentCfg = resolveAgentConfig(profilesConfig, agentName);
    const effectiveCfg = mergeAgentAndTask(agentCfg, taskCfg);
    const backend = flags.backend || effectiveCfg.backend;
    return {
      agentName,
      agentCfg,
      effectiveCfg,
      backend,
    };
  });

  if (requestedTask === 'monitor') {
    throw new Error(
      `Task "monitor" must run natively inside Antigravity Swarm (requires built-in schedule and swarm tools)—do not invoke swarm-worker.mjs for it.`
    );
  }

  if (candidates.length === 1 && candidates[0].backend === 'antigravity') {
    throw new Error(
      `Task "${requestedTask || '(direct)'}" routes to agent "${candidates[0].agentName}" (backend=antigravity, model="${candidates[0].effectiveCfg.model}"). This task runs natively inside Antigravity Swarm—do not invoke swarm-worker.mjs for it.`
    );
  }
  const nativeInChain = candidates.find((c) => c.backend === 'antigravity');
  if (nativeInChain) {
    throw new Error(
      `Task "${requestedTask || '(direct)'}" mixes native Antigravity agent "${nativeInChain.agentName}" inside multi-agent failover list [${candidateNames.join(', ')}]. Only external CLI agents (codex, agy, claude) can be used in swarm-worker.mjs failover chains.`
    );
  }

  return {
    taskName: requestedTask,
    taskCfg,
    candidates,
    stickyResumedAgent,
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

function discoverCodexMcpServers(cwd, env = process.env, codexBin = 'codex') {
  const probeCwd = cwd && fs.existsSync(cwd) ? path.resolve(cwd) : process.cwd();
  const target = resolveSpawnTarget(codexBin, ['--disable', 'plugins', 'mcp', 'list', '--json']);
  const res = spawnSync(target.command, target.args, {
    cwd: probeCwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  });
  if (res.error || res.status !== 0 || !res.stdout) return [];
  try {
    const parsed = JSON.parse(stripBom(res.stdout));
    if (!Array.isArray(parsed)) return [];
    const names = new Set();
    for (const item of parsed) {
      if (item && typeof item.name === 'string' && item.name.trim() && item.enabled !== false) {
        names.add(item.name.trim());
      }
    }
    return [...names].sort();
  } catch {
    return [];
  }
}

function formatTomlKeySegment(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function buildCodexDisableMcpArgs(cwd, env = process.env, codexBin = 'codex') {
  const out = ['--disable', 'plugins'];
  const servers = discoverCodexMcpServers(cwd, env, codexBin);
  if (servers.length > 0) {
    // Use a single top-level inline table override on `mcp_servers` because Codex CLI's `-c`
    // splits left-hand dotted keys literally on `.` (rejecting `-c mcp_servers."a.b".enabled=false`),
    // whereas the right-hand TOML inline table is parsed by Codex's full TOML parser and deep-merged.
    const entries = servers.map((name) => `${formatTomlKeySegment(name)}={enabled=false}`);
    out.push('-c', `mcp_servers={${entries.join(',')}}`);
  }
  return out;
}

function isCodexTransientReconnectEvent(ev) {
  if (!ev || ev.type !== 'error' || typeof ev.message !== 'string') return false;
  return /^Reconnecting\.\.\.\s+\d+\/\d+\b/i.test(ev.message.trim());
}

function buildCodexExecArgs({
  mode,
  flags = {},
  effectiveCfg = {},
  sessionId = null,
  cwd,
  schemaPath = null,
  lastMessagePath,
  env = process.env,
  codexBin = 'codex',
}) {
  const model = flags.model || effectiveCfg.model;
  const effort = flags.effort || effectiveCfg.effort || 'high';
  const sandbox = flags.sandbox || effectiveCfg.sandbox || 'workspace-write';
  const approvalPolicy = effectiveCfg.approvalPolicy || 'never';
  const dangerouslyBypass = Boolean(flags['dangerously-bypass'] || effectiveCfg.dangerouslyBypass);
  const disableMcp = flags['enable-mcp'] ? false : Boolean(flags['disable-mcp'] || effectiveCfg.disableMcp);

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
    args.push(...buildCodexDisableMcpArgs(cwd, env, codexBin));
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

  return {
    args,
    model,
    effort,
    sandbox,
    dangerouslyBypass,
    disableMcp,
  };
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
  if (isCodexTransientReconnectEvent(ev)) {
    return [`[retry] ${truncate(ev.message.trim(), 120)}`];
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
  const safeBackend = String(backend || 'cli').replace(/[^a-zA-Z0-9_-]/g, '');
  const safeSid = String(sessionId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'session';
  const entryPath = path.join(ledgerDir, `${runId}-${safeBackend}-${safeSid}.json`);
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
  if (isCodexTransientReconnectEvent(ev)) {
    return `[codex][retry] ${ev.message.trim()}`;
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
  if (/\.(?:m?js|cjs)$/i.test(binary) && fs.existsSync(binary)) {
    return { command: process.execPath, args: [path.resolve(binary), ...args] };
  }
  if (process.platform !== 'win32') {
    return { command: binary, args };
  }
  let cmdPath = null;
  if (/\.(cmd|bat)$/i.test(binary) && fs.existsSync(binary)) {
    cmdPath = path.resolve(binary);
  } else if ((path.isAbsolute(binary) || /[\\/]/.test(binary)) && !/\.(exe|com)$/i.test(binary)) {
    for (const ext of ['.exe', '.com']) {
      if (fs.existsSync(binary + ext)) {
        return { command: path.resolve(binary + ext), args };
      }
    }
    for (const ext of ['.cmd', '.bat']) {
      if (fs.existsSync(binary + ext)) {
        cmdPath = path.resolve(binary + ext);
        break;
      }
    }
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
      const jsMatch = content.match(/"%(?:dp0%|~dp0%?)[\\/]*([^"\\/\r\n][^"\r\n]*\.(?:m?js|cjs))"/i);
      if (jsMatch) {
        const scriptPath = path.resolve(path.dirname(cmdPath), jsMatch[1]);
        if (fs.existsSync(scriptPath)) {
          return { command: process.execPath, args: [scriptPath, ...args] };
        }
      }
      const exeWrapMatch = content.match(/"%(?:dp0%|~dp0%?)[\\/]*([^"\\/\r\n][^"\r\n]*\.(?:exe|com))"/i);
      if (exeWrapMatch) {
        const exePath = path.resolve(path.dirname(cmdPath), exeWrapMatch[1]);
        if (fs.existsSync(exePath)) {
          return { command: exePath, args };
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
  const codexBin = profilesConfig.binaries?.codex || 'codex';
  const { args, model, effort, sandbox, dangerouslyBypass, disableMcp } = buildCodexExecArgs({
    mode,
    flags,
    effectiveCfg,
    sessionId,
    cwd,
    schemaPath,
    lastMessagePath,
    env: process.env,
    codexBin,
  });

  console.log(
    `[swarm-worker] start run_id=${runId} task=${taskName || '(direct)'} agent=${agentName} backend=codex mode=${mode} model=${model} effort=${effort} sandbox=${mode === 'run' ? (dangerouslyBypass ? 'danger-full-access' : sandbox) : 'inherited'} disable_mcp=${disableMcp} idle_timeout=${idleTimeoutSec}s cwd=${cwd}`
  );
  if (prevRun) {
    console.log(`[swarm-worker] resuming parent_run=${prevRun.run_id} session=${sessionId}`);
  }

  let capturedSessionId = sessionId;
  let usage = null;
  let lastStepContextTokens = null;
  let lastAgentMessage = '';
  let turnError = null;
  let sawTurnCompleted = false;
  let lastReconnectWarning = null;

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
      if (ev.type === 'turn.started') {
        sawTurnCompleted = false;
      }
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item.text) {
        lastAgentMessage = ev.item.text;
      }
      if (ev.type === 'turn.completed') {
        sawTurnCompleted = true;
        lastReconnectWarning = null;
        if (ev.usage) {
          usage = ev.usage;
        }
      }
      if (ev.type === 'turn.failed') {
        turnError = ev.error?.message || JSON.stringify(ev.error || ev);
        sawTurnCompleted = false;
      }
      if (ev.type === 'error') {
        if (isCodexTransientReconnectEvent(ev)) {
          lastReconnectWarning = ev.message.trim();
        } else {
          if (!turnError) {
            turnError = ev.message || JSON.stringify(ev);
          }
          sawTurnCompleted = false;
        }
      }
      const line = formatCodexEvent(ev);
      if (line) console.log(line);
    },
  });

  if (!turnError && lastReconnectWarning && (!sawTurnCompleted || exitCode !== 0)) {
    turnError = lastReconnectWarning;
  }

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

  const missingTerminalResult = !idleTimedOut && exitCode === 0 && !sawTurnCompleted;
  const effectiveExitCode = idleTimedOut
    ? 124
    : exitCode === 0 && (Boolean(turnError) || missingTerminalResult)
      ? 1
      : exitCode;
  const ok = !idleTimedOut && exitCode === 0 && sawTurnCompleted && !turnError;
  const error = idleTimedOut
    ? `Idle watchdog timeout: no stdout/stderr activity for ${idleTimeoutSec}s`
    : turnError ||
      (missingTerminalResult ? 'codex exited 0 without emitting a terminal turn.completed event' : null) ||
      (exitCode !== 0 ? stderrTail.trim() || `codex exited with code ${exitCode}` : null);

  const ctxInfo = capturedSessionId ? extractCodexSessionContextTokens(capturedSessionId) : null;

  return {
    backend: 'codex',
    model,
    effort,
    sandbox: mode === 'run' ? (dangerouslyBypass ? 'danger-full-access' : sandbox) : 'inherited',
    session_id: capturedSessionId,
    exit_code: effectiveExitCode,
    ok,
    usage,
    context_tokens: ctxInfo?.tokens ?? null,
    context_tokens_source: ctxInfo?.source ?? null,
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
  let lastStepContextTokens = null;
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
      if (ev.event === 'step_update' && ev.step_update?.usage) {
        const stepTokens = computeAgyStepContextTokens(ev.step_update.usage);
        if (stepTokens !== null) {
          lastStepContextTokens = stepTokens;
        }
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
    context_tokens: lastStepContextTokens,
    context_tokens_source: lastStepContextTokens !== null ? 'agy_last_step_usage' : null,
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
  const disableMcp = flags['enable-mcp'] ? false : Boolean(flags['disable-mcp'] || effectiveCfg.disableMcp);
  if (disableMcp) {
    args.push('--strict-mcp-config');
  }
  if (flags.ephemeral) {
    args.push('--no-session-persistence');
  }
  if (flags.bare || effectiveCfg.bare) {
    args.push('--bare');
  }
  if (effectiveCfg.noTools) {
    args.push('--tools', '');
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
  let lastAssistantContextTokens = null;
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
      if (ev.type === 'assistant' && ev.message?.usage) {
        const msgTokens = computeClaudeMessageContextTokens(ev.message.usage);
        if (msgTokens !== null) {
          lastAssistantContextTokens = msgTokens;
        }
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

  let contextTokens = lastAssistantContextTokens;
  let contextTokensSource = contextTokens !== null ? 'claude_last_assistant_usage' : null;
  if (contextTokens === null && capturedSessionId) {
    const sessionCtx = extractClaudeSessionContextTokens(capturedSessionId);
    if (sessionCtx) {
      contextTokens = sessionCtx.tokens;
      contextTokensSource = sessionCtx.source;
    }
  }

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
    context_tokens: contextTokens,
    context_tokens_source: contextTokensSource,
    error,
    last_message: lastAgentMessage,
    structured_report: structuredReport,
    extraPaths: {},
  };
}

function smartExcerpt(text, maxChars, headRatio = 0.6) {
  if (!text || typeof text !== 'string') return '';
  const clean = stripBom(text).trim();
  if (clean.length <= maxChars) return clean;
  const headLen = Math.max(200, Math.floor(maxChars * headRatio));
  const tailLen = Math.max(200, maxChars - headLen - 40);
  return `${clean.slice(0, headLen)}\n\n... [truncated ${clean.length - headLen - tailLen} chars] ...\n\n${clean.slice(-tailLen)}`;
}

function extractHighSignalProgress(progressPath, maxChars = 4500) {
  if (!progressPath || !fs.existsSync(progressPath)) return '';
  try {
    const lines = stripBom(fs.readFileSync(progressPath, 'utf8'))
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const highSignal = lines.filter(
      (l) =>
        /\[(file|focus|msg|error|tool:err|cmd:done|tool:done|mcp:done)/.test(l) &&
        !/\[(init|result)\b/.test(l)
    );
    const chosen = highSignal.length > 0 ? highSignal : lines;
    const joined = chosen.join('\n');
    return smartExcerpt(joined, maxChars, 0.35);
  } catch {
    return '';
  }
}

function extractPartialMessagesFromEvents(eventsPath, backend, maxChars = 5000) {
  if (!eventsPath || !fs.existsSync(eventsPath)) return '';
  try {
    const stat = fs.statSync(eventsPath);
    const readSize = Math.min(stat.size, 262144);
    const fd = fs.openSync(eventsPath, 'r');
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, Math.max(0, stat.size - readSize));
    fs.closeSync(fd);
    const lines = buf
      .toString('utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const snippets = [];
    for (const line of lines) {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (backend === 'codex') {
        if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item.text) {
          snippets.push(ev.item.text.trim());
        }
      } else if (backend === 'claude') {
        if (ev.type === 'assistant' && ev.message?.usage) {
        const msgTokens = computeClaudeMessageContextTokens(ev.message.usage);
        if (msgTokens !== null) {
          lastAssistantContextTokens = msgTokens;
        }
      }
      if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
          for (const blk of ev.message.content) {
            if (blk?.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
              snippets.push(blk.text.trim());
            }
          }
        }
      } else if (backend === 'agy') {
        if (
          ev.event === 'step_update' &&
          ev.step_update?.step_type === 'agent_response' &&
          ev.step_update?.state === 'DONE' &&
          ev.step_update?.text_delta
        ) {
          snippets.push(String(ev.step_update.text_delta).trim());
        }
      }
    }
    if (snippets.length === 0) return '';
    return smartExcerpt(snippets.slice(-8).join('\n\n'), maxChars, 0.35);
  } catch {
    return '';
  }
}

function hasMeaningfulAttemptProgress({ outcome, progressPath, gitBefore, gitAfter }) {
  if (gitBefore?.is_git_repo && gitAfter?.is_git_repo) {
    if (
      gitBefore.head !== gitAfter.head ||
      gitBefore.status_short !== gitAfter.status_short ||
      gitBefore.diff_stat !== gitAfter.diff_stat
    ) {
      return true;
    }
  }
  if (typeof outcome?.last_message === 'string' && outcome.last_message.trim().length > 40) {
    return true;
  }
  if (progressPath && fs.existsSync(progressPath)) {
    try {
      const lines = stripBom(fs.readFileSync(progressPath, 'utf8'))
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const substantive = lines.filter(
        (l) => !/^\[[^\]]+\]\s+(?:\[#\d+\]\s+)?\[(init|result|error|retry|done)\b/.test(l)
      );
      if (substantive.length >= 1) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

function walkRunLineage(runStoreDir, prevRun, maxDepth = 6) {
  if (!prevRun) return { baselineCompacted: '', nodes: [] };
  const chain = [];
  const visited = new Set();
  let cur = prevRun;
  let baselineCompacted = '';

  while (cur && chain.length < maxDepth && !visited.has(cur.run_id)) {
    visited.add(cur.run_id);
    const dir = cur.paths?.run_dir || resolveRunDir(runStoreDir, cur.run_id);
    const compactedPath = path.join(dir, 'compacted_context.md');
    const hasCompacted = fs.existsSync(compactedPath);
    chain.push({ run: cur, dir, compactedPath: hasCompacted ? compactedPath : null });
    if (hasCompacted) {
      try {
        baselineCompacted = smartExcerpt(fs.readFileSync(compactedPath, 'utf8'), 10000, 0.5);
      } catch {
        baselineCompacted = '';
      }
      break;
    }
    const nextParentId = cur.compacted_from_run_id || cur.parent_run_id;
    if (!nextParentId) break;
    try {
      cur = loadPreviousRun(runStoreDir, nextParentId);
    } catch {
      break;
    }
  }

  chain.reverse();
  return { baselineCompacted, nodes: chain };
}

function buildCompactionSourceBundle({
  runStoreDir,
  prevRun,
  interruptedAttempts,
  cwd,
  gitSnapshot,
  currentTaskName,
  originalPromptText,
}) {
  const { baselineCompacted, nodes } = walkRunLineage(runStoreDir, prevRun, 6);
  const sections = [];

  if (baselineCompacted) {
    sections.push(`## Earlier Compacted Baseline\n\n${baselineCompacted}`);
  }

  if (nodes.length > 0) {
    const nodeBlocks = [];
    for (const { run, dir } of nodes) {
      const promptPath = run.paths?.prompt || path.join(dir, 'prompt.txt');
      const progressPath = run.paths?.progress || path.join(dir, 'progress.log');
      const lastMsgPath = run.paths?.last_message || path.join(dir, 'last_message.txt');

      const promptExcerpt = fs.existsSync(promptPath)
        ? smartExcerpt(fs.readFileSync(promptPath, 'utf8'), 2800, 0.65)
        : '';
      const progressExcerpt = extractHighSignalProgress(progressPath, 3500);
      const rawLastMsg =
        run.last_message ||
        (fs.existsSync(lastMsgPath) ? fs.readFileSync(lastMsgPath, 'utf8') : '');
      const lastMsgExcerpt = smartExcerpt(rawLastMsg, 5500, 0.45);

      const parts = [
        `### Run ${run.run_id} (task=${run.task || '-'}, agent=${run.agent || '-'} [${run.backend}:${run.model}], ok=${run.ok})`,
      ];
      if (run.error) parts.push(`- Error: ${truncate(run.error, 400)}`);
      if (promptExcerpt) parts.push(`#### Task Prompt Excerpt\n${promptExcerpt}`);
      if (progressExcerpt) parts.push(`#### Key Actions & File/Tool Trace\n\`\`\`text\n${progressExcerpt}\n\`\`\``);
      if (lastMsgExcerpt) parts.push(`#### Outcome / Final Report\n${lastMsgExcerpt}`);
      nodeBlocks.push(parts.join('\n\n'));
    }
    sections.push(`## Prior Run Lineage (${nodes.length} run(s))\n\n${nodeBlocks.join('\n\n---\n\n')}`);
  }

  if (Array.isArray(interruptedAttempts) && interruptedAttempts.length > 0) {
    const attBlocks = interruptedAttempts.map((att, idx) => {
      const parts = [
        `### Interrupted Attempt #${idx + 1}: agent=${att.agent} [${att.backend}:${att.model}] (duration=${(att.duration_ms / 1000).toFixed(1)}s, exit=${att.exit_code})`,
        `- Failure reason: ${att.error || 'unknown error'}`,
      ];
      if (att.progress_excerpt) {
        parts.push(`#### Partial Progress Trace Before Interruption\n\`\`\`text\n${att.progress_excerpt}\n\`\`\``);
      }
      if (att.partial_messages) {
        parts.push(`#### Partial Agent Notes / Messages Before Interruption\n${att.partial_messages}`);
      }
      return parts.join('\n\n');
    });
    sections.push(
      `## Interrupted Partial Attempt(s) on Current Task "${currentTaskName || '(direct)'}"\n\n${attBlocks.join('\n\n---\n\n')}`
    );
  }

  const gitLines = [`Working directory: ${cwd}`];
  if (gitSnapshot?.is_git_repo) {
    gitLines.push(`Branch: ${gitSnapshot.branch} @ ${gitSnapshot.head}`);
    gitLines.push(`git status --short:\n${gitSnapshot.status_short || '(clean)'}`);
    if (gitSnapshot.diff_stat) {
      gitLines.push(`git diff --stat:\n${gitSnapshot.diff_stat}`);
    }
  } else {
    gitLines.push('Git repository: false');
  }
  sections.push(`## Live Workspace Git Snapshot\n\n\`\`\`text\n${gitLines.join('\n')}\n\`\`\``);

  if (originalPromptText) {
    sections.push(
      `## Upcoming Task Reference (FOR RELEVANCE FILTERING ONLY — DO NOT EXECUTE THIS TASK)\nTask: ${currentTaskName || '(direct)'}\n\n${smartExcerpt(originalPromptText, 2800, 0.7)}`
    );
  }

  return smartExcerpt(sections.join('\n\n========================================\n\n'), 42000, 0.45);
}

function buildDeterministicFallbackCompaction({
  runStoreDir,
  prevRun,
  interruptedAttempts,
  cwd,
  gitSnapshot,
}) {
  const { baselineCompacted, nodes } = walkRunLineage(runStoreDir, prevRun, 4);
  const lines = ['### 1. Prior Context Summary (Deterministic Local Compaction)'];
  if (baselineCompacted) {
    lines.push('', smartExcerpt(baselineCompacted, 4000, 0.5));
  }
  for (const { run, dir } of nodes) {
    const progressPath = run.paths?.progress || path.join(dir, 'progress.log');
    const lastMsgPath = run.paths?.last_message || path.join(dir, 'last_message.txt');
    const rawLastMsg =
      run.last_message ||
      (fs.existsSync(lastMsgPath) ? fs.readFileSync(lastMsgPath, 'utf8') : '');
    lines.push(
      '',
      `- **Run \`${run.run_id}\`** (\`task=${run.task || '-'}\`, \`${run.backend}:${run.model}\`, \`ok=${run.ok}\`):`
    );
    if (run.error) lines.push(`  - Error: ${truncate(run.error, 300)}`);
    const prog = extractHighSignalProgress(progressPath, 1500);
    if (prog) lines.push(`  - Key trace:\n\`\`\`text\n${prog}\n\`\`\``);
    if (rawLastMsg) lines.push(`  - Final report excerpt:\n${smartExcerpt(rawLastMsg, 2500, 0.45)}`);
  }
  if (Array.isArray(interruptedAttempts) && interruptedAttempts.length > 0) {
    lines.push('', '### 2. Interrupted Partial Attempt(s) on Current Task');
    for (const att of interruptedAttempts) {
      lines.push(
        `- Agent \`${att.agent}\` (\`${att.backend}:${att.model}\`) failed after ${(att.duration_ms / 1000).toFixed(1)}s: ${att.error || 'unknown error'}`
      );
      if (att.progress_excerpt) {
        lines.push(`\`\`\`text\n${smartExcerpt(att.progress_excerpt, 2500, 0.35)}\n\`\`\``);
      }
      if (att.partial_messages) {
        lines.push(smartExcerpt(att.partial_messages, 2000, 0.4));
      }
    }
  }
  lines.push('', '### 3. Live Workspace Git Snapshot');
  if (gitSnapshot?.is_git_repo) {
    lines.push(
      `- CWD: \`${cwd}\` (\`${gitSnapshot.branch} @ ${gitSnapshot.head}\`)`,
      '```text',
      gitSnapshot.status_short || '(clean)',
      ...(gitSnapshot.diff_stat ? ['---', gitSnapshot.diff_stat] : []),
      '```'
    );
  } else {
    lines.push(`- CWD: \`${cwd}\` (non-git directory)`);
  }
  return lines.join('\n');
}

function wrapPromptWithCompactedContext(compactedMarkdown, originalPromptText, reasonLabel) {
  return [
    `## Compacted Context Handoff (${reasonLabel})`,
    '',
    '> NOTE: Prior session context was compacted into this fresh session to avoid cold-cache token bloat or recover from an interrupted run.',
    '> Always inspect current workspace files / `git status` / `git diff` before editing, as prior steps may have already modified files on disk.',
    '',
    compactedMarkdown.trim(),
    '',
    '---',
    '',
    '## Current Task Instructions',
    '',
    originalPromptText,
  ].join('\n');
}

async function executeSingleBackendAttempt(ctx) {
  try {
    if (ctx.backend === 'codex') {
      return await executeCodexBackend(ctx);
    }
    if (ctx.backend === 'agy') {
      return await executeAgyBackend(ctx);
    }
    if (ctx.backend === 'claude') {
      return await executeClaudeBackend(ctx);
    }
    return {
      backend: ctx.backend,
      model: ctx.effectiveCfg?.model || null,
      effort: ctx.effectiveCfg?.effort || null,
      sandbox: 'unknown',
      endpoint: null,
      session_id: ctx.sessionId || null,
      exit_code: 1,
      ok: false,
      usage: null,
      error: `Unsupported backend "${ctx.backend}". Expected "codex", "agy", or "claude".`,
      last_message: '',
      structured_report: null,
      extraPaths: {},
    };
  } catch (err) {
    return {
      backend: ctx.backend,
      model: ctx.flags?.model || ctx.effectiveCfg?.model || null,
      effort: ctx.flags?.effort || ctx.effectiveCfg?.effort || null,
      sandbox: ctx.effectiveCfg?.sandbox || 'unknown',
      endpoint: null,
      session_id: ctx.sessionId || null,
      exit_code: 1,
      ok: false,
      usage: null,
      error: err?.message || String(err),
      last_message: '',
      structured_report: null,
      extraPaths: {},
    };
  }
}

async function runContextCompactor({
  runStoreDir,
  profilesConfig,
  swarmId,
  parentRunId,
  runDir,
  cwd,
  prevRun,
  interruptedAttempts,
  gitSnapshot,
  currentTaskName,
  originalPromptText,
}) {
  const startedMs = Date.now();
  const compactorTaskName = profilesConfig.compactorTask || DEFAULT_COMPACTOR_TASK;
  const compactorTaskCfg = profilesConfig.tasks?.[compactorTaskName] || null;
  const compactorAgentNames = resolveTaskAgentNames(compactorTaskCfg);

  const sourceBundle = buildCompactionSourceBundle({
    runStoreDir,
    prevRun,
    interruptedAttempts,
    cwd,
    gitSnapshot,
    currentTaskName,
    originalPromptText,
  });

  const compactorPrompt = [
    'You are the Context Compactor for an automated multi-agent software engineering pipeline.',
    'CRITICAL RULES:',
    '1. Do NOT invoke any tools, shell commands, or file edits.',
    '2. Summarize ONLY from the provided execution records and live Git snapshot below.',
    '3. Do NOT execute the upcoming task yourself; produce a high-density Markdown handoff brief (target 500–1800 words) so a fresh session can continue seamlessly without re-auditing the whole repository.',
    '4. Preserve exact file paths, line numbers, symbol/method signatures, protocol constants, error messages, and failed approaches verbatim.',
    '',
    'Output Markdown using these exact headings:',
    '### 1. Mission & Frozen Constraints',
    '### 2. Completed Work & Live Workspace State',
    '### 3. Verified Technical Facts & Pitfalls to Avoid',
    '### 4. Open Defects / Interrupted State & Immediate Next Steps',
    '',
    '========================================',
    '',
    sourceBundle,
  ].join('\n');

  const compactorBaseDir = path.join(runDir, 'compactor');
  fs.mkdirSync(compactorBaseDir, { recursive: true });
  fs.writeFileSync(path.join(compactorBaseDir, 'prompt.txt'), compactorPrompt, 'utf8');

  const externalCandidates = [];
  for (const name of compactorAgentNames) {
    try {
      const acfg = resolveAgentConfig(profilesConfig, name);
      const merged = mergeAgentAndTask(acfg, compactorTaskCfg);
      if (merged.backend && merged.backend !== 'antigravity') {
        externalCandidates.push({ agentName: name, effectiveCfg: merged, backend: merged.backend });
      } else {
        console.log(
          `[swarm-worker][compact] skipping native agent "${name}" in tasks.${compactorTaskName} (headless compactor requires codex, agy, or claude)`
        );
      }
    } catch (err) {
      console.log(`[swarm-worker][compact] skipping invalid compactor agent "${name}": ${err.message}`);
    }
  }

  for (let i = 0; i < externalCandidates.length; i++) {
    const cand = externalCandidates[i];
    const subDir = path.join(compactorBaseDir, `attempt-${i + 1}-${cand.agentName}`);
    fs.mkdirSync(subDir, { recursive: true });
    const cEvents = path.join(subDir, 'events.jsonl');
    const cProgress = path.join(subDir, 'progress.log');
    const cStderr = path.join(subDir, 'stderr.log');
    const cLastMsg = path.join(subDir, 'last_message.txt');

    const safeCfg = {
      ...cand.effectiveCfg,
      sandbox: 'read-only',
      dangerouslyBypass: false,
      dangerouslySkipPermissions: cand.backend === 'agy',
      disableMcp: true,
      subagents: false,
      noTools: cand.backend === 'claude',
    };
    const cFlags = {
      sandbox: 'read-only',
      'disable-mcp': true,
      ...(cand.backend === 'codex' || cand.backend === 'claude' ? { ephemeral: true } : {}),
    };
    const cIdle = Number(safeCfg.idleTimeoutSec || 180);

    console.log(
      `[swarm-worker][compact] compacting context via task=${compactorTaskName} agent=${cand.agentName} [${cand.backend}:${safeCfg.model}]...`
    );

    writeRunningMarker(runDir, {
      run_id: parentRunId,
      swarm_id: swarmId || null,
      task: `${currentTaskName || 'worker'} (compacting)`,
      agent: cand.agentName,
      backend: cand.backend,
      model: safeCfg.model,
      effort: safeCfg.effort || null,
      cwd,
      wrapper_pid: process.pid,
      child_pid: null,
      session_id: null,
      started_at: new Date().toISOString(),
      events_path: cEvents,
      progress_path: cProgress,
    });

    let outcome;
    try {
      outcome = await executeSingleBackendAttempt({
        backend: cand.backend,
        mode: 'run',
        flags: cFlags,
        swarmId,
        taskName: compactorTaskName,
        agentName: cand.agentName,
        effectiveCfg: safeCfg,
        profilesConfig,
        prevRun: null,
        sessionId: null,
        cwd,
        promptText: compactorPrompt,
        schemaPath: null,
        runId: parentRunId,
        runDir: subDir,
        eventsPath: cEvents,
        progressPath: cProgress,
        stderrPath: cStderr,
        lastMessagePath: cLastMsg,
        idleTimeoutSec: cIdle,
        startedAtIso: new Date().toISOString(),
      });
    } finally {
      removeRunningMarker(subDir);
    }

    if (outcome.session_id) {
      recordLedgerEntry({
        profilesConfig,
        swarmId,
        runId: parentRunId,
        backend: outcome.backend,
        taskName: compactorTaskName,
        agentName: cand.agentName,
        model: outcome.model,
        sessionId: outcome.session_id,
        cwd,
        status: outcome.ok ? 'done' : 'failed',
      });
    }

    if (outcome.ok && typeof outcome.last_message === 'string' && outcome.last_message.trim().length >= 40) {
      const text = outcome.last_message.trim();
      const compactedPath = path.join(runDir, 'compacted_context.md');
      fs.writeFileSync(compactedPath, text, 'utf8');
      return {
        text,
        path: compactedPath,
        method: 'llm',
        task: compactorTaskName,
        agent: cand.agentName,
        backend: outcome.backend,
        model: outcome.model,
        duration_ms: Date.now() - startedMs,
        usage: outcome.usage || null,
      };
    }

    console.log(
      `[swarm-worker][compact] compactor agent "${cand.agentName}" failed (${outcome.error || 'empty output'})${i + 1 < externalCandidates.length ? '; trying next compactor backup...' : ''}`
    );
  }

  console.log('[swarm-worker][compact] falling back to deterministic local compaction summary.');
  const fallbackText = buildDeterministicFallbackCompaction({
    runStoreDir,
    prevRun,
    interruptedAttempts,
    cwd,
    gitSnapshot,
  });
  const compactedPath = path.join(runDir, 'compacted_context.md');
  fs.writeFileSync(compactedPath, fallbackText, 'utf8');
  return {
    text: fallbackText,
    path: compactedPath,
    method: 'deterministic_fallback',
    task: compactorTaskName,
    agent: null,
    backend: null,
    model: null,
    duration_ms: Date.now() - startedMs,
    usage: null,
  };
}

function computeAgyStepContextTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const inTok = Number(usage.input_tokens) || 0;
  const cacheRead = Number(usage.cache_read_tokens) || 0;
  const outTok = Number(usage.output_tokens) || 0;
  const total = inTok + cacheRead + outTok;
  return Number.isFinite(total) && total > 0 ? Math.round(total) : null;
}

function computeClaudeMessageContextTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const inTok = Number(usage.input_tokens) || 0;
  const cacheRead = Number(usage.cache_read_input_tokens) || 0;
  const cacheCreate = Number(usage.cache_creation_input_tokens) || 0;
  const outTok = Number(usage.output_tokens) || 0;
  const total = inTok + cacheRead + cacheCreate + outTok;
  return Number.isFinite(total) && total > 0 ? Math.round(total) : null;
}

function findCodexSessionFile(sessionId, env = process.env) {
  if (!sessionId || typeof sessionId !== 'string') return null;
  const codexHome =
    env && typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim()
      ? path.resolve(expandHome(env.CODEX_HOME.trim()))
      : path.join(os.homedir(), '.codex');
  const sessionsRoot = path.join(codexHome, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return null;

  const walkNewestFirst = (dir, depth) => {
    if (depth > 4) return null;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    const files = [];
    const subdirs = [];
    for (const ent of entries) {
      if (ent.isFile() && ent.name.endsWith('.jsonl') && ent.name.includes(sessionId)) {
        files.push(path.join(dir, ent.name));
      } else if (ent.isDirectory()) {
        subdirs.push(ent.name);
      }
    }
    if (files.length > 0) {
      files.sort();
      return files[files.length - 1];
    }
    subdirs.sort().reverse();
    for (const sub of subdirs) {
      const found = walkNewestFirst(path.join(dir, sub), depth + 1);
      if (found) return found;
    }
    return null;
  };

  return walkNewestFirst(sessionsRoot, 0);
}

function scanJsonlBackward(filePath, matcher, tailBytes = 512 * 1024) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  let size = 0;
  try {
    size = fs.statSync(filePath).size;
  } catch {
    return null;
  }
  if (size <= 0) return null;

  const scanText = (text, skipFirstPartial) => {
    const lines = text.split(/\r?\n/);
    const minIdx = skipFirstPartial ? 1 : 0;
    for (let i = lines.length - 1; i >= minIdx; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      const res = matcher(line);
      if (res !== null && res !== undefined) return res;
    }
    return null;
  };

  if (size > tailBytes) {
    let fd = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const buf = Buffer.allocUnsafe(tailBytes);
      const bytesRead = fs.readSync(fd, buf, 0, tailBytes, size - tailBytes);
      const foundInTail = scanText(buf.subarray(0, bytesRead).toString('utf8'), true);
      if (foundInTail !== null) return foundInTail;
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }
  }

  try {
    const full = fs.readFileSync(filePath, 'utf8');
    return scanText(full, false);
  } catch {
    return null;
  }
}

function extractCodexSessionContextTokens(sessionId, env = process.env) {
  const filePath = findCodexSessionFile(sessionId, env);
  if (!filePath) return null;
  return scanJsonlBackward(filePath, (line) => {
    if (!line.includes('last_token_usage')) return null;
    try {
      const ev = JSON.parse(line);
      const ltu = ev?.payload?.type === 'token_count' ? ev?.payload?.info?.last_token_usage : null;
      if (!ltu || typeof ltu !== 'object') return null;
      const total = Number(ltu.total_tokens);
      if (Number.isFinite(total) && total > 0) {
        return { tokens: Math.round(total), source: 'codex_session_last_token_usage' };
      }
      const sum = (Number(ltu.input_tokens) || 0) + (Number(ltu.output_tokens) || 0);
      if (Number.isFinite(sum) && sum > 0) {
        return { tokens: Math.round(sum), source: 'codex_session_last_token_usage' };
      }
    } catch {
      // ignore malformed jsonl line
    }
    return null;
  });
}

function extractAgyEventsContextTokens(eventsPath) {
  return scanJsonlBackward(eventsPath, (line) => {
    if (!line.includes('step_update')) return null;
    try {
      const ev = JSON.parse(line);
      if (ev?.event === 'step_update' && ev?.step_update?.usage) {
        const t = computeAgyStepContextTokens(ev.step_update.usage);
        if (t !== null) {
          return { tokens: t, source: 'agy_last_step_usage' };
        }
      }
    } catch {
      // ignore malformed line
    }
    return null;
  });
}

function extractClaudeEventsContextTokens(eventsPath) {
  return scanJsonlBackward(eventsPath, (line) => {
    if (!line.includes('"usage"')) return null;
    try {
      const ev = JSON.parse(line);
      if (ev?.type === 'assistant' && ev?.message?.usage) {
        const t = computeClaudeMessageContextTokens(ev.message.usage);
        if (t !== null) {
          return { tokens: t, source: 'claude_last_assistant_usage' };
        }
      }
    } catch {
      // ignore malformed line
    }
    return null;
  });
}

function extractClaudeSessionContextTokens(sessionId, env = process.env) {
  if (!sessionId || typeof sessionId !== 'string') return null;
  const claudeConfigDir =
    env && typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()
      ? path.resolve(expandHome(env.CLAUDE_CONFIG_DIR.trim()))
      : path.join(os.homedir(), '.claude');
  const projectsDir = path.join(claudeConfigDir, 'projects');
  if (!fs.existsSync(projectsDir)) return null;

  let projectDirs;
  try {
    projectDirs = fs
      .readdirSync(projectsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(projectsDir, d.name));
  } catch {
    return null;
  }

  for (const projDir of projectDirs) {
    const jsonlPath = path.join(projDir, `${sessionId}.jsonl`);
    if (!fs.existsSync(jsonlPath)) continue;
    const found = extractClaudeEventsContextTokens(jsonlPath);
    if (found) {
      return { tokens: found.tokens, source: 'claude_session_last_assistant_usage' };
    }
  }
  return null;
}

function resolvePrevRunContextTokens(prevRun, env = process.env) {
  if (!prevRun || typeof prevRun !== 'object') return { tokens: null, source: null };
  const persisted = Number(prevRun.context_tokens);
  if (Number.isFinite(persisted) && persisted > 0) {
    return {
      tokens: Math.round(persisted),
      source: prevRun.context_tokens_source || 'result_json',
    };
  }
  if (prevRun.backend === 'codex' && prevRun.session_id) {
    const info = extractCodexSessionContextTokens(prevRun.session_id, env);
    if (info) return info;
  } else if (prevRun.backend === 'agy' && prevRun.paths?.events) {
    const info = extractAgyEventsContextTokens(prevRun.paths.events);
    if (info) return info;
  } else if (prevRun.backend === 'claude') {
    const fromEvents = prevRun.paths?.events
      ? extractClaudeEventsContextTokens(prevRun.paths.events)
      : null;
    if (fromEvents) return fromEvents;
    if (prevRun.session_id) {
      const fromSession = extractClaudeSessionContextTokens(prevRun.session_id, env);
      if (fromSession) return fromSession;
    }
  }
  return { tokens: null, source: null };
}

function decideAttemptContinuity({
  requestedMode,
  continuityPolicy,
  ttlSec,
  compactMinTokens = DEFAULT_COMPACT_MIN_TOKENS,
  prevContextTokens = null,
  prevRun,
  sessionId,
  candidate,
  flags,
  currentTaskName,
}) {
  if (requestedMode === 'run') {
    return { action: 'fresh', reason: 'explicit_run' };
  }

  // requestedMode === 'resume'
  if (
    continuityPolicy === 'fresh' &&
    prevRun?.task &&
    currentTaskName &&
    prevRun.task !== currentTaskName
  ) {
    return {
      action: 'fresh',
      reason: `task_continuity_fresh (ignoring prior "${prevRun.task}" session)`,
    };
  }

  const effectivePolicy = continuityPolicy === 'fresh' ? 'auto' : continuityPolicy;
  const effectiveModel = flags.model || candidate.effectiveCfg.model;
  const canNativeResume =
    Boolean(sessionId) && (!prevRun?.backend || prevRun.backend === candidate.backend);

  if (effectivePolicy === 'compact') {
    if (prevRun) {
      return { action: 'compact', reason: 'policy_compact' };
    }
    if (canNativeResume) {
      return { action: 'native_resume', reason: 'compact_requested_without_run_dir' };
    }
    throw new Error('resume with continuity=compact requires --run <run_id>.');
  }

  if (effectivePolicy === 'resume') {
    if (canNativeResume) {
      return { action: 'native_resume', reason: 'policy_resume' };
    }
    if (prevRun) {
      return {
        action: 'compact',
        reason: `cross_backend_handoff (${prevRun.backend} -> ${candidate.backend})`,
      };
    }
    throw new Error(
      `Cannot resume session "${sessionId}" on backend "${candidate.backend}" without --run <run_id>.`
    );
  }

  // effectivePolicy === 'auto'
  if (!prevRun) {
    if (canNativeResume) {
      return { action: 'native_resume', reason: 'raw_session_resume' };
    }
    throw new Error('resume requires --run <run_id> or a compatible --session <session_id>.');
  }

  const sameBackend = prevRun.backend === candidate.backend;
  const sameModel = Boolean(prevRun.model && effectiveModel && prevRun.model === effectiveModel);
  const finishedMs = prevRun.finished_at ? Date.parse(prevRun.finished_at) : NaN;
  const ageSec = Number.isFinite(finishedMs) ? Math.max(0, (Date.now() - finishedMs) / 1000) : Infinity;
  const cacheWarm = ageSec <= ttlSec;

  if (canNativeResume && sameBackend && sameModel && cacheWarm) {
    return {
      action: 'native_resume',
      reason: `warm_cache (${Math.round(ageSec)}s <= ${ttlSec}s, same CLI & model)`,
    };
  }

  const hasMinTokens = Number.isFinite(compactMinTokens) && compactMinTokens > 0;
  const hasPrevCtx = Number.isFinite(prevContextTokens) && prevContextTokens > 0;
  if (canNativeResume && sameBackend && sameModel && hasMinTokens && hasPrevCtx && prevContextTokens < compactMinTokens) {
    return {
      action: 'native_resume',
      reason: `cold_cache_small_context (${Math.round(ageSec)}s > ${ttlSec}s TTL, context=${Math.round(prevContextTokens)} < ${compactMinTokens} tokens)`,
    };
  }

  let reason;
  if (!sameBackend) {
    reason = `cross_backend (${prevRun.backend} -> ${candidate.backend})`;
  } else if (!sameModel) {
    reason = `cross_model (${prevRun.model} -> ${effectiveModel})`;
  } else if (!canNativeResume) {
    reason = 'missing_session_id';
  } else if (hasMinTokens) {
    const ctxLabel = hasPrevCtx
      ? `context=${Math.round(prevContextTokens)} >= ${compactMinTokens} tokens`
      : 'context=unknown';
    reason = `cold_cache (${Math.round(ageSec)}s > ${ttlSec}s TTL, ${ctxLabel})`;
  } else {
    reason = `cold_cache (${Math.round(ageSec)}s > ${ttlSec}s TTL)`;
  }
  return { action: 'compact', reason };
}

function archiveFailedAttemptFiles(runDir, attemptNumber, agentName, attemptSummary) {
  const safeAgent = String(agentName || 'agent').replace(/[^a-zA-Z0-9_-]/g, '');
  const archiveDir = path.join(runDir, `attempt-${attemptNumber}-${safeAgent}`);
  fs.mkdirSync(archiveDir, { recursive: true });
  for (const fname of ['events.jsonl', 'progress.log', 'stderr.log', 'last_message.txt', 'agy-settings.json']) {
    const src = path.join(runDir, fname);
    if (fs.existsSync(src)) {
      fs.renameSync(src, path.join(archiveDir, fname));
    }
  }
  fs.writeFileSync(path.join(archiveDir, 'attempt.json'), JSON.stringify(attemptSummary, null, 2), 'utf8');
  return archiveDir;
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
    if (!prevRun && !sessionId) {
      throw new Error('resume requires --run <run_id> or --session <session_id>.');
    }
  }

  const { taskName, taskCfg, candidates, stickyResumedAgent } = resolveExecutionPlan({
    mode,
    flags,
    profilesConfig,
    prevRun,
  });
  if (stickyResumedAgent) {
    const backups = candidates.slice(1).map((c) => c.agentName).join(' -> ');
    console.log(
      `[swarm-worker][continuity] sticky resume: prioritizing previous agent "${stickyResumedAgent}" from run ${prevRun.run_id}${backups ? ` (backups: [${backups}])` : ''}`
    );
  }

  const continuityPolicy = resolveContinuityPolicy(flags, profilesConfig);
  const compactTtlSec = resolveCompactTtlSec(flags, profilesConfig);
  const compactMinTokens = resolveCompactMinTokens(flags, profilesConfig);
  const prevContextInfo = mode === 'resume' && prevRun ? resolvePrevRunContextTokens(prevRun) : { tokens: null, source: null };

  const cwd = path.resolve(expandHome(flags.cwd || prevRun?.cwd || process.cwd()));
  if (!fs.existsSync(cwd)) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }

  const originalPromptText = await readPrompt(flags);
  const schemaPath = flags.schema
    ? path.resolve(expandHome(flags.schema))
    : flags.structured
      ? DEFAULT_SCHEMA_PATH
      : null;

  if (schemaPath && !fs.existsSync(schemaPath)) {
    throw new Error(`Output schema file not found: ${schemaPath}`);
  }

  const swarmId = validateSwarmId(flags['swarm-id'] || prevRun?.swarm_id || null);
  const runId = makeRunId(taskName || candidates[0].agentName);
  const runDir = resolveRunDir(runStoreDir, runId);
  fs.mkdirSync(runDir, { recursive: true });

  const promptFilePath = path.join(runDir, 'prompt.txt');
  const effectivePromptFilePath = path.join(runDir, 'effective_prompt.txt');
  const eventsPath = path.join(runDir, 'events.jsonl');
  const progressPath = path.join(runDir, 'progress.log');
  const stderrPath = path.join(runDir, 'stderr.log');
  const lastMessagePath = path.join(runDir, 'last_message.txt');
  const resultPath = path.join(runDir, 'result.json');

  // Always save the pure original task prompt so future lineage compactions never re-nest handoffs.
  fs.writeFileSync(promptFilePath, originalPromptText, 'utf8');

  const startedAt = new Date();
  let gitBeforeAttempt = collectGitEvidence(cwd);
  const attempts = [];
  const interruptedAttempts = [];
  let activeCompactorMeta = null;
  let finalContinuityMode = mode === 'run' ? 'fresh' : 'resume';
  let finalContinuityReason = 'explicit_run';
  let chosenCandidate = candidates[0];
  let outcome = null;

  try {
    for (let idx = 0; idx < candidates.length; idx++) {
      const candidate = candidates[idx];
      chosenCandidate = candidate;
      const idleTimeoutSec = resolveIdleTimeoutSec(flags, candidate.effectiveCfg, profilesConfig);

      let attemptMode = 'run';
      let attemptSessionId = null;
      let attemptPromptText = originalPromptText;

      if (interruptedAttempts.length > 0 && activeCompactorMeta) {
        // Mid-run failover after partial progress: always start fresh with compacted handoff.
        attemptMode = 'run';
        attemptSessionId = null;
        finalContinuityMode = 'compact';
        finalContinuityReason = `mid_run_failover_from_${interruptedAttempts[interruptedAttempts.length - 1].agent}`;
        attemptPromptText = wrapPromptWithCompactedContext(
          activeCompactorMeta.text,
          originalPromptText,
          `Mid-Run Failover Recovery -> ${candidate.agentName}`
        );
      } else {
        const decision = decideAttemptContinuity({
          requestedMode: mode,
          continuityPolicy,
          ttlSec: compactTtlSec,
          compactMinTokens,
          prevContextTokens: prevContextInfo.tokens,
          prevRun,
          sessionId,
          candidate,
          flags,
          currentTaskName: taskName,
        });
        finalContinuityReason = decision.reason;

        if (decision.action === 'native_resume') {
          attemptMode = 'resume';
          attemptSessionId = sessionId;
          finalContinuityMode = 'resume';
          console.log(`[swarm-worker][continuity] mode=resume reason="${decision.reason}"`);
        } else if (decision.action === 'compact') {
          attemptMode = 'run';
          attemptSessionId = null;
          finalContinuityMode = 'compact';
          console.log(`[swarm-worker][continuity] mode=compact reason="${decision.reason}"`);
          if (!activeCompactorMeta) {
            activeCompactorMeta = await runContextCompactor({
              runStoreDir,
              profilesConfig,
              swarmId,
              parentRunId: runId,
              runDir,
              cwd,
              prevRun,
              interruptedAttempts: [],
              gitSnapshot: gitBeforeAttempt,
              currentTaskName: taskName,
              originalPromptText,
            });
          }
          attemptPromptText = wrapPromptWithCompactedContext(
            activeCompactorMeta.text,
            originalPromptText,
            `Continuity=${continuityPolicy} (${decision.reason})`
          );
        } else {
          attemptMode = 'run';
          attemptSessionId = null;
          finalContinuityMode = 'fresh';
          if (mode === 'resume') {
            console.log(`[swarm-worker][continuity] mode=fresh reason="${decision.reason}"`);
          }
        }
      }

      if (attemptPromptText !== originalPromptText) {
        fs.writeFileSync(effectivePromptFilePath, attemptPromptText, 'utf8');
      }

      const attemptStartedMs = Date.now();
      outcome = await executeSingleBackendAttempt({
        backend: candidate.backend,
        mode: attemptMode,
        flags,
        swarmId,
        taskName,
        agentName: candidate.agentName,
        effectiveCfg: candidate.effectiveCfg,
        profilesConfig,
        prevRun: attemptMode === 'resume' ? prevRun : null,
        sessionId: attemptSessionId,
        cwd,
        promptText: attemptPromptText,
        schemaPath,
        runId,
        runDir,
        eventsPath,
        progressPath,
        stderrPath,
        lastMessagePath,
        idleTimeoutSec,
        startedAtIso: new Date(attemptStartedMs).toISOString(),
      });
      const attemptDurationMs = Date.now() - attemptStartedMs;

      if (outcome.session_id) {
        recordLedgerEntry({
          profilesConfig,
          swarmId,
          runId,
          backend: outcome.backend,
          taskName,
          agentName: candidate.agentName,
          model: outcome.model,
          sessionId: outcome.session_id,
          cwd,
          status: outcome.ok ? 'done' : 'failed',
        });
      }

      const attemptSummary = {
        attempt: idx + 1,
        agent: candidate.agentName,
        backend: outcome.backend,
        model: outcome.model,
        mode: attemptMode,
        session_id: outcome.session_id || null,
        ok: outcome.ok,
        exit_code: outcome.exit_code,
        duration_ms: attemptDurationMs,
        error: outcome.error || null,
      };
      attempts.push(attemptSummary);

      if (outcome.ok || idx + 1 >= candidates.length) {
        break;
      }

      const nextCandidate = candidates[idx + 1];
      const gitAfterAttempt = collectGitEvidence(cwd);
      const partialMsgs =
        outcome.last_message || extractPartialMessagesFromEvents(eventsPath, candidate.backend, 5000);
      const progressExcerpt = extractHighSignalProgress(progressPath, 6000);
      const hadProgress = hasMeaningfulAttemptProgress({
        outcome,
        progressPath,
        gitBefore: gitBeforeAttempt,
        gitAfter: gitAfterAttempt,
      });

      const archiveDir = archiveFailedAttemptFiles(runDir, idx + 1, candidate.agentName, {
        ...attemptSummary,
        had_partial_progress: hadProgress,
      });
      attemptSummary.archive_dir = archiveDir;
      gitBeforeAttempt = gitAfterAttempt;

      if (hadProgress) {
        console.log(
          `[swarm-worker][failover] agent "${candidate.agentName}" failed mid-run after ${(attemptDurationMs / 1000).toFixed(1)}s (${truncate(outcome.error || 'unknown error', 160)}); compacting partial context before switching to "${nextCandidate.agentName}"...`
        );
        interruptedAttempts.push({
          agent: candidate.agentName,
          backend: outcome.backend,
          model: outcome.model,
          duration_ms: attemptDurationMs,
          exit_code: outcome.exit_code,
          error: outcome.error,
          progress_excerpt: progressExcerpt,
          partial_messages: partialMsgs,
        });
        activeCompactorMeta = await runContextCompactor({
          runStoreDir,
          profilesConfig,
          swarmId,
          parentRunId: runId,
          runDir,
          cwd,
          prevRun,
          interruptedAttempts,
          gitSnapshot: gitAfterAttempt,
          currentTaskName: taskName,
          originalPromptText,
        });
      } else {
        console.log(
          `[swarm-worker][failover] agent "${candidate.agentName}" failed at startup (${truncate(outcome.error || 'unknown error', 160)}); switching immediately to backup agent "${nextCandidate.agentName}"...`
        );
      }
    }
  } finally {
    removeRunningMarker(runDir);
  }

  const finishedAt = new Date();
  const git = collectGitEvidence(cwd);
  const finalIdleTimeoutSec = resolveIdleTimeoutSec(flags, chosenCandidate.effectiveCfg, profilesConfig);

  const ledgerEntryPath = recordLedgerEntry({
    profilesConfig,
    swarmId,
    runId,
    backend: outcome.backend,
    taskName,
    agentName: chosenCandidate.agentName,
    model: outcome.model,
    sessionId: outcome.session_id,
    cwd,
    status: outcome.ok ? 'done' : 'failed',
  });

  const result = {
    run_id: runId,
    parent_run_id:
      finalContinuityMode === 'fresh' && mode === 'resume' ? null : prevRun?.run_id || null,
    compacted_from_run_id: finalContinuityMode === 'compact' ? prevRun?.run_id || null : null,
    swarm_id: swarmId,
    task: taskName,
    agent: chosenCandidate.agentName,
    configured_agents: candidates.map((c) => c.agentName),
    failover_used: attempts.length > 1,
    attempts,
    backend: outcome.backend,
    mode,
    continuity_policy: continuityPolicy,
    continuity_mode: finalContinuityMode,
    continuity_reason: finalContinuityReason,
    compactor: activeCompactorMeta
      ? {
          method: activeCompactorMeta.method,
          task: activeCompactorMeta.task,
          agent: activeCompactorMeta.agent,
          backend: activeCompactorMeta.backend,
          model: activeCompactorMeta.model,
          duration_ms: activeCompactorMeta.duration_ms,
          usage: activeCompactorMeta.usage,
        }
      : null,
    tag: flags.tag || prevRun?.tag || null,
    model: outcome.model,
    effort: outcome.effort,
    sandbox: outcome.sandbox,
    endpoint: outcome.endpoint || null,
    idle_timeout_sec: finalIdleTimeoutSec,
    cwd,
    session_id: outcome.session_id,
    exit_code: outcome.exit_code,
    ok: outcome.ok,
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    duration_ms: finishedAt.getTime() - startedAt.getTime(),
    usage: outcome.usage,
    context_tokens: outcome.context_tokens ?? null,
    context_tokens_source: outcome.context_tokens_source ?? null,
    error: outcome.error,
    last_message: outcome.last_message,
    structured_report: outcome.structured_report,
    git,
    paths: {
      run_dir: runDir,
      prompt: promptFilePath,
      ...(fs.existsSync(effectivePromptFilePath) ? { effective_prompt: effectivePromptFilePath } : {}),
      ...(activeCompactorMeta?.path ? { compacted_context: activeCompactorMeta.path } : {}),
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
    console.log(
      `task/agent:  ${result.task || '(direct)'} -> ${result.agent}${result.failover_used ? ` (failover from [${result.configured_agents.join(' -> ')}])` : ''} [backend=${result.backend}, model=${result.model}${result.effort ? `, effort=${result.effort}` : ''}]`
    );
    console.log(
      `continuity:  ${result.continuity_mode} (policy=${result.continuity_policy}, reason=${result.continuity_reason})`
    );
    if (result.context_tokens !== null) {
      console.log(`context:     ${result.context_tokens} tokens (${result.context_tokens_source || 'measured'})`);
    }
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

function formatContinuitySummary(profilesConfig) {
  const mode = profilesConfig.contextContinuity || 'auto';
  const ttl = profilesConfig.compactCacheTtlSec ?? DEFAULT_COMPACT_TTL_SEC;
  const minTokens = profilesConfig.compactMinTokens ?? DEFAULT_COMPACT_MIN_TOKENS;
  const compTask = profilesConfig.compactorTask || DEFAULT_COMPACTOR_TASK;
  const compAgents = resolveTaskAgentNames(profilesConfig.tasks?.[compTask]);
  const compDisplay = compAgents.length > 0 ? `${compTask} -> [${compAgents.join(' -> ')}]` : '(unconfigured; local fallback)';
  return `${mode} (TTL=${ttl}s, minTokens=${minTokens}, compactor=${compDisplay})`;
}

function cmdProfiles(profilesPath, profilesConfig) {
  console.log(`Profiles file:    ${profilesPath}`);
  console.log(`Run store dir:    ${expandHome(profilesConfig.runStoreDir || '~/.gemini/hybrid-swarm/runs')}`);
  console.log(`Default idle sec: ${profilesConfig.defaultIdleTimeoutSec ?? 600}`);
  console.log(`Context cont.:    ${formatContinuitySummary(profilesConfig)}`);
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
      console.log(`    disableMcp:     ${Boolean(cfg.disableMcp)}`);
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
    '| Phase | Task (`--task`) | Profile(s) | Agent (CLI) | LLM (Model) | Continuity | Sandbox / Cadence | Responsibility |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  ];

  const phaseTitles = {
    design: 'Design',
    dev: 'Dev',
    verify: 'Verify',
    review: 'Review',
    ops: 'Ops',
  };

  const defaultCont = String(profilesConfig.contextContinuity || 'auto').toLowerCase();
  const compTaskName = profilesConfig.compactorTask || DEFAULT_COMPACTOR_TASK;

  for (const [taskName, tcfg] of Object.entries(profilesConfig.tasks || {})) {
    const agentNames = resolveTaskAgentNames(tcfg);
    const resolvedList =
      agentNames.length > 0
        ? agentNames.map((name) => {
            try {
              const acfg = resolveAgentConfig(profilesConfig, name);
              return { name, merged: mergeAgentAndTask(acfg, tcfg) };
            } catch {
              return { name, merged: { backend: 'MISSING_AGENT', model: '?' } };
            }
          })
        : [{ name: '(none)', merged: { backend: 'MISSING_AGENT', model: '?' } }];

    const primary = resolvedList[0].merged;
    const phase = phaseTitles[tcfg.phase] || tcfg.phase || 'Other';
    const profilesDisplay = resolvedList.map((r) => `\`${escapeMdCell(r.name)}\``).join(' → ');

    const cliLabels = resolvedList.map((r) => formatAgentCliDisplay(r.merged.backend));
    const uniqueClis = [...new Set(cliLabels)];
    const agentCliDisplay = uniqueClis.length === 1 ? uniqueClis[0] : cliLabels.join(' → ');

    const llmDisplay = resolvedList
      .map((r) => {
        const model = r.merged.model || '?';
        const effort = r.merged.effort ? ` (\`${r.merged.effort}\`)` : '';
        return `\`${escapeMdCell(model)}\`${effort}`;
      })
      .join(' → ');

    let contDisplay = '-';
    if (primary.backend !== 'antigravity' && taskName !== compTaskName) {
      contDisplay = `\`${escapeMdCell(defaultCont)}\``;
    }

    let modeDisplay = 'Native';
    if (primary.backend === 'antigravity') {
      modeDisplay = tcfg.intervalSec ? `Every \`${tcfg.intervalSec}s\`` : 'Native';
    } else if (primary.backend === 'codex' || primary.backend === 'claude') {
      const sb = primary.sandbox || 'workspace-write';
      modeDisplay = `\`${sb}\``;
    } else if (primary.backend === 'agy') {
      modeDisplay = 'Headless (`stream-json`)';
    }

    rows.push(
      `| **${escapeMdCell(phase)}** | \`${escapeMdCell(taskName)}\` | ${profilesDisplay} | ${agentCliDisplay} | ${llmDisplay} | ${contDisplay} | ${modeDisplay} | ${escapeMdCell(tcfg.description || '')} |`
    );
  }

  return rows.join('\n');
}

function formatLimitBadge(val) {
  return val === null || val === undefined ? '∞' : `×${val}`;
}

function formatWorkflowPipelineSummary(wf) {
  const s = wf.stages || {};
  const lim = wf.limits || {};
  const steps = [];
  if (s.bugTriage === 'always') {
    steps.push('`bug_triage`');
  }
  if (s.designPlan) {
    steps.push('`design_plan`');
    if (s.planReview) {
      steps.push(`\`plan_review\`↔\`plan_refine\` (\`${formatLimitBadge(lim.planReview)}\`)`);
    }
  }
  if (s.testDesign) {
    steps.push('`test_design`');
  }
  if (s.implement) {
    steps.push('`implement`');
    if (s.testRegression) {
      const triageNote = s.bugTriage === 'on_demand' ? ', `bug_triage` on-fail' : '';
      steps.push(`\`test_regression\` (\`${formatLimitBadge(lim.testRegression)}\`${triageNote})`);
    }
    if (s.codeReview) {
      steps.push(`\`code_review\` (\`${formatLimitBadge(lim.codeReview)}\`)`);
    }
  }
  return steps.join(' → ') || '(no stages)';
}

function renderWorkflowsTableMarkdown(profilesConfig) {
  const workflows = resolveWorkflows(profilesConfig);
  const catTitles = {
    plan: 'Plan',
    dev: 'Dev',
    fix: 'Fix',
  };
  const catOrder = ['plan', 'dev', 'fix'];
  const tierRank = { s: 0, m: 1, l: 2, custom: 3 };

  const enabledEntries = Object.entries(workflows)
    .filter(([, wf]) => wf.enabled !== false)
    .sort(([, a], [, b]) => {
      const ca = catOrder.indexOf(a.category);
      const cb = catOrder.indexOf(b.category);
      if (ca !== cb) return (ca === -1 ? 99 : ca) - (cb === -1 ? 99 : cb);
      return (tierRank[a.tier] ?? 9) - (tierRank[b.tier] ?? 9);
    });

  const rows = [
    '| Category | Tag (`#<id>` strict / `#<id>-a` adaptive) | Tier | Name | Active Pipeline & Round Caps (`∞` = until clean; `×N` = compile-green `exit 0` floor) | Monitor | Auto-Match Rule |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  ];

  for (const [id, wf] of enabledEntries) {
    const cat = catTitles[wf.category] || wf.category;
    const tierLabel = (wf.tier || 'custom').toUpperCase();
    const pipeline = formatWorkflowPipelineSummary(wf);
    const mon = wf.stages?.monitor ? '`On`' : '`Off`';
    rows.push(
      `| **${escapeMdCell(cat)}** | \`#${escapeMdCell(id)}\` | \`${escapeMdCell(tierLabel)}\` | ${escapeMdCell(wf.label)} | ${pipeline} | ${mon} | ${escapeMdCell(wf.when || '-')} |`
    );
  }
  return rows.join('\n');
}

function cmdTasks(profilesPath, profilesConfig) {
  console.log(`Profiles file:      ${profilesPath}`);
  console.log(`Context continuity: ${formatContinuitySummary(profilesConfig)}`);
  console.log('');
  console.log('Task Routing:');
  console.log(renderRoutingTableMarkdown(profilesConfig));
  console.log('');
  console.log('Workflow Presets (Category-auto tags: `#plan` `#dev` `#fix` | Full-auto: omit tag):');
  console.log(renderWorkflowsTableMarkdown(profilesConfig));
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

  const primaryAgents = new Set();
  const backupAgents = new Set();
  const primaryBackends = new Set();
  const backupBackends = new Set();

  for (const tcfg of Object.values(profilesConfig.tasks || {})) {
    const names = resolveTaskAgentNames(tcfg);
    names.forEach((name, idx) => {
      if (idx === 0) primaryAgents.add(name);
      else backupAgents.add(name);
      try {
        const acfg = resolveAgentConfig(profilesConfig, name);
        if (acfg.backend) {
          if (idx === 0) primaryBackends.add(acfg.backend);
          else backupBackends.add(acfg.backend);
        }
      } catch {
        // reported below
      }
    });
  }

  const probeBinary = (bin, label, backendKey, prefix = '') => {
    const target = resolveSpawnTarget(bin, ['--version']);
    const res = spawnSync(target.command, target.args, { encoding: 'utf8', windowsHide: true });
    const ok = !res.error && res.status === 0;
    const isPrimary = primaryBackends.has(backendKey);
    const isBackup = backupBackends.has(backendKey);
    if (ok) {
      console.log(`${label.padEnd(16)}${bin} (${prefix}${res.stdout.trim()})`);
      return true;
    }
    if (isPrimary) {
      console.log(
        `${label.padEnd(16)}${bin} (MISSING [REQUIRED by active tasks]: ${res.error?.message || res.stderr.trim()})`
      );
      return false;
    }
    if (isBackup) {
      console.log(`${label.padEnd(16)}${bin} (WARNING — backup agent CLI not installed)`);
      return true;
    }
    console.log(`${label.padEnd(16)}${bin} (OPTIONAL — not installed; unused by active tasks)`);
    return true;
  };

  const okCodex = probeBinary(codexBin, 'codex_binary:', 'codex');
  const okAgy = probeBinary(agyBin, 'agy_binary:', 'agy', 'agy ');
  const okClaude = probeBinary(claudeBin, 'claude_binary:', 'claude');

  console.log(`node_version:   ${process.version}`);
  console.log(`profiles_file:  ${profilesPath}`);
  console.log(`continuity:     ${formatContinuitySummary(profilesConfig)}`);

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
    const isPrimary = primaryAgents.has(name);
    const isBackupOnly = !isPrimary && backupAgents.has(name);
    if (cfg.backend === 'antigravity') {
      console.log(`  - ${name} [antigravity]${extNote}: llm=${cfg.model} -> OK (native)`);
    } else if (cfg.backend === 'codex') {
      const found = cachedSlugs ? cachedSlugs.has(cfg.model) : null;
      const status =
        found === true
          ? 'OK (in models_cache)'
          : found === false
            ? isPrimary
              ? 'WARNING (not in ~/.codex/models_cache.json)'
              : isBackupOnly
                ? 'BACKUP_WARNING (not in models_cache)'
                : 'OPTIONAL_WARNING (not in models_cache; unused by active tasks)'
            : 'unchecked';
      if (found === false && isPrimary) healthy = false;
      console.log(`  - ${name} [codex]${extNote}: llm=${cfg.model} effort=${cfg.effort} -> ${status}`);
    } else if (cfg.backend === 'agy') {
      const k = resolveAgyApiKey({}, cfg);
      const u = resolveAgyBaseUrl({}, cfg);
      const keyStatus = k
        ? `OK (${maskSecret(k.value)} via ${k.source})`
        : isPrimary
          ? `ACTION_REQUIRED (fill agents.${name}.apiKey in profiles.json or set SWARM_AGY_API_KEY)`
          : isBackupOnly
            ? `BACKUP_UNSET (fill agents.${name}.apiKey if using as backup)`
            : `OPTIONAL_UNSET (unused by active tasks)`;
      const urlStatus = u.value
        ? `${u.value} (via ${u.source})`
        : 'default Gemini API (fill agents.' + name + '.baseUrl in profiles.json if using 3rd-party proxy)';
      if (!k && isPrimary) healthy = false;
      console.log(`  - ${name} [agy]${extNote}: llm=${cfg.model} key=${keyStatus} endpoint=${urlStatus}`);
    } else if (cfg.backend === 'claude') {
      const auth = resolveClaudeAuth({}, cfg);
      const u = resolveClaudeBaseUrl({}, cfg);
      const authStatus = auth
        ? `OK (${maskSecret(auth.value)} via ${auth.source})`
        : cfg.requireApiKey
          ? isPrimary
            ? `ACTION_REQUIRED (fill agents.${name}.apiKey in profiles.json or set SWARM_CLAUDE_API_KEY)`
            : `OPTIONAL_UNSET (unused by active tasks)`
          : 'OK (native Claude login)';
      const urlStatus = u.value ? `${u.value} (via ${u.source})` : 'default Anthropic API';
      if (cfg.requireApiKey && !auth && isPrimary) healthy = false;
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

  const globalCont = profilesConfig.contextContinuity;
  if (globalCont !== undefined && !VALID_CONTINUITY_MODES.has(String(globalCont).toLowerCase())) {
    console.log(
      `  - ERROR: invalid top-level contextContinuity "${globalCont}" (expected auto|compact|resume|fresh)`
    );
    taskErrors++;
  }
  for (const numKey of ['compactCacheTtlSec', 'compactMinTokens', 'defaultIdleTimeoutSec']) {
    if (profilesConfig[numKey] !== undefined) {
      const raw = profilesConfig[numKey];
      const invalidType = raw === null || typeof raw === 'boolean' || (typeof raw === 'string' && raw.trim() === '');
      const n = invalidType ? NaN : Number(raw);
      if (!Number.isFinite(n) || n < 0) {
        console.log(`  - ERROR: invalid top-level ${numKey} "${raw}" (expected non-negative number)`);
        taskErrors++;
      }
    }
  }

  const compTaskName = profilesConfig.compactorTask || DEFAULT_COMPACTOR_TASK;
  const usesCompaction = ['auto', 'compact'].includes(String(globalCont || 'auto').toLowerCase());

  for (const [taskName, tcfg] of Object.entries(profilesConfig.tasks || {})) {
    const names = resolveTaskAgentNames(tcfg);
    if (names.length === 0) {
      console.log(`  - ERROR: task "${taskName}" has empty or missing "agents" array`);
      taskErrors++;
      continue;
    }
    const backends = [];
    for (const agentName of names) {
      if (!profilesConfig.agents?.[agentName]) {
        console.log(`  - ERROR: task "${taskName}" references missing agent "${agentName}"`);
        taskErrors++;
      } else {
        try {
          backends.push(resolveAgentConfig(profilesConfig, agentName).backend);
        } catch {
          // already reported above
        }
      }
    }
    if (names.length > 1 && backends.includes('antigravity')) {
      console.log(
        `  - ERROR: task "${taskName}" mixes native antigravity agent inside multi-agent failover array [${names.join(', ')}]`
      );
      taskErrors++;
    }
    if (taskName === 'monitor' && backends.some((b) => b && b !== 'antigravity')) {
      console.log(
        `  - ERROR: task "monitor" must use native antigravity agent only (requires built-in schedule and swarm tools)`
      );
      taskErrors++;
    }
  }

  if (usesCompaction && profilesConfig.tasks?.[compTaskName]) {
    const compNames = resolveTaskAgentNames(profilesConfig.tasks[compTaskName]);
    const externalComp = compNames.filter((n) => {
      try {
        const b = resolveAgentConfig(profilesConfig, n).backend;
        return b && b !== 'antigravity';
      } catch {
        return false;
      }
    });
    if (externalComp.length === 0) {
      console.log(
        `  - ERROR: compactor task "${compTaskName}" must include at least one external CLI agent (codex, agy, or claude)`
      );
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

  console.log('');
  console.log('workflows validation:');
  const wfVal = validateWorkflowsConfig(profilesConfig.workflows, profilesConfig.tasks, { lang: 'en' });
  for (const err of wfVal.errors) {
    console.log(`  - ERROR: ${err}`);
  }
  for (const warn of wfVal.warnings) {
    console.log(`  - WARN: ${warn}`);
  }
  if (wfVal.ok) {
    const resolvedWfs = resolveWorkflows(profilesConfig);
    const totalWf = Object.keys(resolvedWfs).length;
    const enabledWf = Object.values(resolvedWfs).filter((w) => w.enabled !== false).length;
    const srcNote = profilesConfig.workflows === undefined ? ' (built-in defaults)' : '';
    console.log(`  - OK (${enabledWf}/${totalWf} workflows enabled${srcNote})`);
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
  --task <task_name>                    Task from profiles.json (routes via tasks.<task>.agents failover list)
  --swarm-id <id>                       Swarm ledger ID to group & later cleanup only this task's CLI sessions
  --continuity <auto|compact|resume|fresh>
                                        Override session continuity mode on resume (default: profiles.json contextContinuity or auto)
  --compact-ttl <sec>                   Warm prompt-cache TTL in seconds for continuity=auto (default: 300)
  --compact-min-tokens <n>              Min context tokens before compacting a cold cache in continuity=auto (default: 40000, 0=always compact)
  --role <coder|tester|fixer|reviewer>  Legacy alias mapped via roleAliases in profiles.json
  --agent <agent_name>                  Select specific agent (must be in tasks.<task>.agents unless --allow-agent-override)
  --allow-agent-override                Allow manual CLI debugging with an --agent not listed in tasks.<task>.agents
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
  --disable-mcp                         Disable MCP servers (Codex: --disable plugins + mcp_servers override; Claude: --strict-mcp-config)
  --enable-mcp                          Re-enable MCP servers when profile sets disableMcp: true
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

export {
  VALID_CONTINUITY_MODES,
  DEFAULT_COMPACT_TTL_SEC,
  DEFAULT_COMPACT_MIN_TOKENS,
  DEFAULT_WORKFLOWS,
  VALID_WORKFLOW_CATEGORIES,
  VALID_WORKFLOW_TIERS,
  VALID_BUG_TRIAGE_MODES,
  validateWorkflowId,
  normalizeWorkflowEntry,
  resolveWorkflows,
  validateWorkflowsConfig,
  formatWorkflowPipelineSummary,
  renderWorkflowsTableMarkdown,
  resolveAgentConfig,
  resolveTaskAgentNames,
  resolveExecutionPlan,
  resolveContinuityPolicy,
  resolveCompactTtlSec,
  resolveCompactMinTokens,
  computeAgyStepContextTokens,
  computeClaudeMessageContextTokens,
  extractCodexSessionContextTokens,
  extractAgyEventsContextTokens,
  extractClaudeEventsContextTokens,
  extractClaudeSessionContextTokens,
  resolvePrevRunContextTokens,
  decideAttemptContinuity,
  discoverCodexMcpServers,
  buildCodexDisableMcpArgs,
  buildCodexExecArgs,
  resolveSpawnTarget,
  isCodexTransientReconnectEvent,
  formatCodexEvent,
  formatProgressLinesForLog,
  executeCodexBackend,
};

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
  main().catch((err) => {
    console.error(`[swarm-worker] FATAL: ${err.message}`);
    process.exit(1);
  });
}
