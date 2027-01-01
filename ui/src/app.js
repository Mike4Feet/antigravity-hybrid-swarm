import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const BACKEND_META = {
  antigravity: {
    label: 'Antigravity 原生',
    short: '原生',
    tagClass: 'tag-native',
    isExternal: false,
    supportsSandbox: false,
    efforts: [],
    desc: '在 Antigravity 桌面版 Swarm 内直接运行，由 Coordinator 按此模型名派生原生 Worker',
  },
  codex: {
    label: 'Codex CLI',
    short: 'Codex',
    tagClass: 'tag-codex',
    isExternal: true,
    supportsSandbox: true,
    efforts: ['low', 'medium', 'high', 'xhigh'],
    desc: '通过本地 codex exec 无头调用，支持沙箱隔离与禁用全局 MCP（避免被 node_repl 劫持）',
  },
  agy: {
    label: 'Antigravity CLI (agy)',
    short: 'agy',
    tagClass: 'tag-agy',
    isExternal: true,
    supportsSandbox: false,
    efforts: ['low', 'medium', 'high'],
    desc: '独立进程无头调用 Gemini 或第三方兼容端点，不干扰桌面版登录态（不使用 sandbox 字段）',
  },
  claude: {
    label: 'Claude Code CLI',
    short: 'Claude',
    tagClass: 'tag-claude',
    isExternal: true,
    supportsSandbox: true,
    efforts: ['low', 'medium', 'high', 'max'],
    desc: '通过 claude -p 无头调用，支持原生订阅登录、API Key 或 Bearer Token 中转与只读 plan 沙箱',
  },
};

const PHASE_ORDER = [
  { id: 'design', label: '设计期 Design', accent: 'var(--phase-design)' },
  { id: 'dev', label: '开发期 Dev', accent: 'var(--phase-dev)' },
  { id: 'verify', label: '验证期 Verify', accent: 'var(--phase-verify)' },
  { id: 'review', label: '评审期 Review', accent: 'var(--phase-review)' },
  { id: 'ops', label: '运维与基础 Ops', accent: 'var(--phase-ops)' },
];

const TASK_TITLES = {
  design_plan: '方案编写',
  plan_review: '只读方案评审',
  plan_refine: '方案修订定稿',
  test_design: '最小测试清单',
  implement: '主力代码开发',
  test_regression: '定向测试回归',
  bug_triage: '复杂 BUG 定位',
  fix_test_failure: '测试失败修复',
  code_review: '独立 Code Review',
  fix_review_defect: '审查缺陷修复',
  context_compact: '上下文压缩器',
  monitor: '定时健康监控',
};

const READONLY_STAGE_TASKS = new Set(['plan_review', 'test_design', 'bug_triage', 'code_review']);
const WRITE_STAGE_TASKS = new Set(['implement', 'test_regression', 'fix_test_failure', 'fix_review_defect']);
const RESUME_CAPABLE_TASKS = new Set(['test_design', 'test_regression', 'fix_test_failure', 'fix_review_defect']);

const NATIVE_MODEL_PRESETS = [
  'Gemini Carbon (High)',
  'Gemini Neon (High)',
  'Gemini Helium (Medium)',
  'Gemini Hydrogen (Low)',
  'gemini-4-carbon-high',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-low',
];

const CLAUDE_MODEL_PRESETS = ['sonnet', 'opus', 'haiku'];
const AGY_MODEL_PRESETS = ['gemini-2.5-flash', 'gemini-2.5-pro'];

const FALLBACK_CONFIG = {
  runStoreDir: '~/.gemini/hybrid-swarm/runs',
  ledgerStoreDir: '~/.gemini/hybrid-swarm/ledgers',
  defaultIdleTimeoutSec: 600,
  contextContinuity: 'auto',
  compactCacheTtlSec: 300,
  binaries: { codex: 'codex', agy: 'agy', claude: 'claude' },
  agents: {
    neon: { backend: 'antigravity', model: 'Gemini Neon (High)' },
    helium: { backend: 'antigravity', model: 'Gemini Helium (Medium)' },
    astra: {
      backend: 'codex',
      model: 'gpt-5.3-codex',
      effort: 'high',
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
      trust: true,
      skipGitRepoCheck: true,
      subagents: false,
      disableMcp: true,
      idleTimeoutSec: 600,
    },
    sol: {
      backend: 'codex',
      model: 'gpt-5-codex-mini',
      effort: 'high',
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
      trust: true,
      skipGitRepoCheck: true,
      subagents: false,
      disableMcp: true,
      idleTimeoutSec: 600,
    },
  },
  tasks: {
    design_plan: { agents: ['neon'], phase: 'design', description: '总体与详细设计方案编写' },
    plan_review: { agents: ['astra'], phase: 'design', sandbox: 'read-only', description: '只读方案与可行性评审' },
    plan_refine: { agents: ['neon'], phase: 'design', description: '吸收评审意见定稿' },
    test_design: { agents: ['neon'], phase: 'design', continuity: 'fresh', sandbox: 'read-only', description: '输出最小变更测试清单' },
    implement: { agents: ['astra', 'sol'], phase: 'dev', sandbox: 'workspace-write', description: '主力生产代码开发' },
    test_regression: { agents: ['sol'], phase: 'verify', description: '定向测试补充与执行' },
    bug_triage: { agents: ['neon'], phase: 'verify', sandbox: 'read-only', description: '复杂失败只读根因定位' },
    fix_test_failure: { agents: ['sol'], phase: 'dev', sandbox: 'workspace-write', description: '修复测试失败' },
    code_review: { agents: ['neon'], phase: 'review', sandbox: 'read-only', description: '独立 Code Review' },
    fix_review_defect: { agents: ['sol'], phase: 'review', sandbox: 'workspace-write', description: '修复评审缺陷' },
    context_compact: { agents: ['sol'], phase: 'ops', sandbox: 'read-only', description: '轻量级上下文压缩' },
    monitor: { agents: ['helium'], phase: 'ops', intervalSec: 300, description: '每 5 分钟 Swarm 健康监控' },
  },
  roleAliases: { coder: 'implement', tester: 'test_regression', fixer: 'fix_review_defect', reviewer: 'plan_review' },
};

const state = {
  tab: 'tasks',
  backendFilter: 'all',
  loading: true,
  saving: false,
  mcpConnected: false,
  profilesPath: '',
  hasProfilesFile: false,
  isNewFromExample: false,
  parseError: null,
  serverErrors: [],
  env: {
    nodeVersion: '',
    codex: { installed: false, version: '', models: [] },
    agy: { installed: false, version: '' },
    claude: { installed: false, version: '' },
    envVars: { agyKeyEnv: null, claudeAuthEnv: null },
  },
  config: structuredClone(FALLBACK_CONFIG),
  editingAgent: null, // { originalId, draftId, draft, claudeAuthMode, showKey }
  addingBackupTask: null,
  continuityEditTask: null,
  maskSecretsInJson: true,
  dirty: false,
  toast: null,
  toastTimer: null,
};

let mcpApp = null;

function compactorTaskName() {
  return state.config?.compactorTask || 'context_compact';
}

function resolveAgentEffective(agentId, agentsMap = state.config.agents, seen = new Set()) {
  const raw = agentsMap?.[agentId];
  if (!raw) return null;
  if (!raw.extends) return { ...raw };
  if (seen.has(agentId)) return { ...raw, _cycle: true };
  seen.add(agentId);
  const parent = resolveAgentEffective(raw.extends, agentsMap, seen);
  if (!parent) return { ...raw, _missingParent: raw.extends };
  const merged = { ...parent, ...raw };
  delete merged.extends;
  return merged;
}

function getAgentBackend(agentId, agentsMap = state.config.agents) {
  const eff = resolveAgentEffective(agentId, agentsMap);
  return eff?.backend || 'antigravity';
}

function isExternalAgent(agentId, agentsMap = state.config.agents) {
  const b = getAgentBackend(agentId, agentsMap);
  return Boolean(BACKEND_META[b]?.isExternal);
}

function getTaskAgents(tcfg) {
  if (!tcfg || typeof tcfg !== 'object') return [];
  if (Array.isArray(tcfg.agents)) return tcfg.agents.filter(Boolean);
  if (typeof tcfg.agent === 'string' && tcfg.agent.trim()) return [tcfg.agent.trim()];
  return [];
}

function getTasksUsingAgent(agentId) {
  const used = [];
  for (const [taskId, tcfg] of Object.entries(state.config.tasks || {})) {
    if (getTaskAgents(tcfg).includes(agentId)) used.push(taskId);
  }
  return used;
}

function getAgentsExtending(agentId) {
  return Object.entries(state.config.agents || {})
    .filter(([id, cfg]) => id !== agentId && cfg?.extends === agentId)
    .map(([id]) => id);
}

function hasAgyKeyEffective(eff) {
  return Boolean((eff?.apiKey && String(eff.apiKey).trim()) || state.env?.envVars?.agyKeyEnv);
}

function inferClaudeAuthMode(draft, eff) {
  if (draft.authToken || (!draft.apiKey && eff?.authToken)) return 'bearer';
  if (draft.apiKey || eff?.apiKey) return 'apikey';
  return 'native';
}

function getAgentValidationIssues(agentId, draft, originalId) {
  const issues = [];
  const trimmedId = (agentId || '').trim();
  if (!trimmedId) {
    issues.push('请填写槽位 ID（如 astra、carbon）');
  } else if (!/^[a-zA-Z0-9_-]{1,64}$/.test(trimmedId)) {
    issues.push('槽位 ID 仅支持字母、数字、下划线和连字符');
  } else if (trimmedId !== originalId && state.config.agents[trimmedId]) {
    issues.push(`槽位 ID "${trimmedId}" 已存在`);
  }

  const simMap = { ...state.config.agents };
  if (originalId && originalId !== trimmedId) delete simMap[originalId];
  simMap[trimmedId || '__draft__'] = draft;

  const eff = resolveAgentEffective(trimmedId || '__draft__', simMap);
  if (eff?._cycle) issues.push('extends 存在循环继承，请更换父槽位');
  if (eff?._missingParent) issues.push(`父槽位 "${eff._missingParent}" 不存在`);

  const backend = eff?.backend || draft.backend;
  if (!backend || !BACKEND_META[backend]) {
    issues.push('请选择有效的执行后端');
  }
  if (!eff?.model || !String(eff.model).trim()) {
    issues.push('请填写模型名称 (model)');
  }

  if (originalId) {
    const usedTasks = getTasksUsingAgent(originalId);
    if (backend === 'antigravity') {
      const badTasks = usedTasks.filter((tid) => {
        if (tid === compactorTaskName()) return true;
        return getTaskAgents(state.config.tasks[tid]).length > 1;
      });
      if (badTasks.length > 0) {
        issues.push(
          `无法切为「Antigravity 原生」：该槽位正用于 ${badTasks.join('、')}（压缩器或多 Agent 容灾链仅支持外部 CLI）`
        );
      }
    } else if (usedTasks.includes('monitor')) {
      issues.push('无法切为外部 CLI：该槽位正分配给 monitor（监控角色仅支持 Antigravity 原生）');
    }
  }
  return issues;
}

function getAllConfigErrors() {
  const errors = [];
  const agents = state.config.agents || {};
  const tasks = state.config.tasks || {};

  for (const [id] of Object.entries(agents)) {
    const eff = resolveAgentEffective(id);
    if (eff?._cycle) errors.push(`Agent "${id}" 存在循环继承`);
    if (eff?._missingParent) errors.push(`Agent "${id}" 的父槽位 "${eff._missingParent}" 不存在`);
    if (!eff?.backend || !BACKEND_META[eff.backend]) errors.push(`Agent "${id}" 的 backend 无效`);
    if (!eff?.model || !String(eff.model).trim()) errors.push(`Agent "${id}" 缺少模型名称`);
  }

  const compName = compactorTaskName();
  for (const [tid, tcfg] of Object.entries(tasks)) {
    const list = getTaskAgents(tcfg);
    if (list.length === 0) {
      errors.push(`角色 "${tid}" 尚未分配 Agent`);
      continue;
    }
    const missing = list.filter((a) => !agents[a]);
    if (missing.length > 0) {
      errors.push(`角色 "${tid}" 引用了不存在的 Agent：${missing.join(', ')}`);
      continue;
    }
    const backends = list.map((a) => getAgentBackend(a));
    if (list.length > 1 && backends.includes('antigravity')) {
      errors.push(`角色 "${tid}" 混排了原生与外部 CLI`);
    }
    if (tid === 'monitor' && backends.some((b) => b !== 'antigravity')) {
      errors.push('角色 "monitor" 仅支持 Antigravity 原生');
    }
    if (tid === compName && backends.includes('antigravity')) {
      errors.push(`角色 "${tid}" 仅支持外部 CLI`);
    }
    const usesSandboxCli = backends.some((b) => b === 'codex' || b === 'claude');
    if (usesSandboxCli && WRITE_STAGE_TASKS.has(tid) && tcfg.sandbox === 'read-only') {
      errors.push(`写入角色 "${tid}" 的沙箱不可为 read-only`);
    }
  }
  return errors;
}

function buildCleanProfilesJson() {
  const out = structuredClone(state.config);
  for (const [tid, tcfg] of Object.entries(out.tasks || {})) {
    const list = getTaskAgents(tcfg);
    tcfg.agents = list;
    delete tcfg.agent;

    const backends = list.map((a) => getAgentBackend(a, out.agents));
    const hasSandboxBackend = backends.some((b) => BACKEND_META[b]?.supportsSandbox);

    if (tid === 'monitor') {
      delete tcfg.sandbox;
      delete tcfg.continuity;
    } else if (tid === compactorTaskName()) {
      tcfg.sandbox = 'read-only';
      delete tcfg.continuity;
    } else if (!hasSandboxBackend) {
      delete tcfg.sandbox;
      if (!backends.some((b) => BACKEND_META[b]?.isExternal)) {
        // Native-only task: keep continuity only if user explicitly kept it, otherwise drop
        if (!tcfg.continuity) delete tcfg.continuity;
      }
    } else if (READONLY_STAGE_TASKS.has(tid)) {
      tcfg.sandbox = 'read-only';
    } else if (WRITE_STAGE_TASKS.has(tid) && tcfg.sandbox === 'read-only') {
      tcfg.sandbox = 'workspace-write';
    }
  }
  return out;
}

function maskSecretValue(val) {
  if (!val || typeof val !== 'string') return val;
  const s = val.trim();
  if (!s) return s;
  if (s.length <= 8) return '***';
  return `***${s.slice(-4)}`;
}

function maskConfigForPreview(cfg) {
  const copy = structuredClone(cfg);
  for (const acfg of Object.values(copy.agents || {})) {
    if (acfg && typeof acfg === 'object') {
      if (typeof acfg.apiKey === 'string' && acfg.apiKey.trim()) acfg.apiKey = maskSecretValue(acfg.apiKey);
      if (typeof acfg.authToken === 'string' && acfg.authToken.trim()) acfg.authToken = maskSecretValue(acfg.authToken);
    }
  }
  return copy;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function highlightJson(obj) {
  const json = JSON.stringify(obj, null, 2);
  return escapeHtml(json).replace(
    /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g,
    (match) => {
      if (match.startsWith('"')) {
        if (match.endsWith(':')) return `<span class="jk">${match}</span>`;
        return `<span class="js">${match}</span>`;
      }
      if (/true|false/.test(match)) return `<span class="jb">${match}</span>`;
      if (/null/.test(match)) return `<span class="jn">${match}</span>`;
      return `<span class="jd">${match}</span>`;
    }
  );
}

function showToast(message, kind = 'info') {
  state.toast = { message, kind };
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    state.toast = null;
    renderToast();
  }, 3600);
  renderToast();
}

function renderToast() {
  const el = document.getElementById('toast-slot');
  if (!el) return;
  if (!state.toast) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = `<div class="toast toast-${state.toast.kind}">${escapeHtml(state.toast.message)}</div>`;
}

function renderBanners() {
  const items = [];
  if (state.parseError) {
    items.push(
      `<div class="banner banner-danger"><strong>profiles.json 解析失败：</strong>${escapeHtml(state.parseError)}</div>`
    );
  }
  if (state.isNewFromExample) {
    items.push(
      `<div class="banner banner-info">尚未检测到本地 <code>profiles.json</code>，已基于模板预填。调整完成后点击右上角「保存 profiles.json」即可生成本地配置文件。</div>`
    );
  }
  const errs = [...new Set([...state.serverErrors, ...getAllConfigErrors()])];
  if (errs.length > 0) {
    items.push(
      `<div class="banner banner-danger"><strong>当前配置存在 ${errs.length} 项待修正问题（修正后方可保存）：</strong><ul>${errs.map((e) => `<li>${escapeHtml(e)}</li>`).join('')}</ul></div>`
    );
  }
  return items.join('');
}

function renderEnvStrip() {
  const e = state.env;
  const pill = (ok, label, detail) =>
    `<span class="env-pill ${ok ? 'ok' : 'miss'}"><span class="dot"></span>${escapeHtml(label)} <span class="muted">${escapeHtml(detail)}</span></span>`;
  const codexDetail = e.codex?.installed
    ? `${e.codex.version}${e.codex.models?.length ? ` · ${e.codex.models.length} 模型` : ''}`
    : '未安装';
  return `
    <div class="env-strip">
      <div class="env-strip-left">
        <span class="env-title">本机环境</span>
        ${pill(true, 'Antigravity 原生', '就绪')}
        ${pill(e.codex?.installed, 'Codex', codexDetail)}
        ${pill(e.agy?.installed, 'agy', e.agy?.installed ? e.agy.version : '未安装')}
        ${pill(e.claude?.installed, 'Claude', e.claude?.installed ? e.claude.version : '未安装')}
      </div>
      <span class="env-hint">打开即自动探测 · 规则由交互层实时约束</span>
    </div>
  `;
}

function renderHeader() {
  const agentCount = Object.keys(state.config.agents || {}).length;
  const taskCount = Object.keys(state.config.tasks || {}).length;
  const errs = getAllConfigErrors();
  const canSave = !state.loading && !state.saving && errs.length === 0;

  return `
    <header class="topbar">
      <div class="brand">
        <div class="brand-logo" aria-hidden="true">HS</div>
        <div>
          <div class="brand-row">
            <span class="brand-title">Hybrid Swarm</span>
            <span class="file-chip ${state.hasProfilesFile ? 'live' : 'new'}">
              ${state.hasProfilesFile ? 'profiles.json' : '新建 profiles.json'}
            </span>
          </div>
          <div class="brand-sub">多 Agent 模型池与流水线角色编排</div>
        </div>
      </div>

      <nav class="tabs" role="tablist">
        <button class="tab-btn ${state.tab === 'tasks' ? 'active' : ''}" data-action="switch-tab" data-tab="tasks">
          角色编排 <span class="tab-count">${taskCount}</span>
        </button>
        <button class="tab-btn ${state.tab === 'agents' ? 'active' : ''}" data-action="switch-tab" data-tab="agents">
          模型池 <span class="tab-count">${agentCount}</span>
        </button>
        <button class="tab-btn ${state.tab === 'json' ? 'active' : ''}" data-action="switch-tab" data-tab="json">
          JSON 预览
        </button>
        <button class="tab-btn ${state.tab === 'help' ? 'active' : ''}" data-action="switch-tab" data-tab="help">
          使用说明
        </button>
      </nav>

      <div class="topbar-actions">
        ${
          state.dirty
            ? '<span class="unsaved-dot">● 未保存</span>'
            : '<span class="saved-tag">已同步</span>'
        }
        <button class="btn btn-secondary" data-action="reload-state" ${state.loading ? 'disabled' : ''} title="从磁盘重新读取 profiles.json 并刷新本机探测">
          刷新
        </button>
        <button
          class="btn btn-primary"
          data-action="save-config"
          ${canSave ? '' : `disabled title="${escapeHtml(errs[0] || '加载中')}"`}
        >
          ${state.saving ? '保存中...' : '保存 profiles.json'}
        </button>
      </div>
    </header>
  `;
}

function renderAgentOptionList({
  selectedId,
  nativeOnly = false,
  externalOnly = false,
  excludeIds = [],
  disableNativeReason = '',
  disableExternalReason = '',
}) {
  const nativeIds = [];
  const externalIds = [];
  for (const id of Object.keys(state.config.agents || {})) {
    if (isExternalAgent(id)) externalIds.push(id);
    else nativeIds.push(id);
  }

  const formatOpt = (id, disabled, reason) => {
    const eff = resolveAgentEffective(id);
    const meta = BACKEND_META[eff?.backend || 'antigravity'];
    const suffix = reason ? ` — ${reason}` : ` · ${eff?.model || ''}`;
    return `<option value="${escapeHtml(id)}" ${id === selectedId ? 'selected' : ''} ${disabled ? 'disabled' : ''}>${escapeHtml(id)} (${escapeHtml(meta.short)}${escapeHtml(suffix)})</option>`;
  };

  let html = '';
  if (selectedId && !state.config.agents?.[selectedId]) {
    html += `<option value="${escapeHtml(selectedId)}" selected disabled>${escapeHtml(selectedId)}（缺失，请重新选择）</option>`;
  }
  if (nativeIds.length > 0) {
    html += `<optgroup label="Antigravity 桌面原生${externalOnly ? '（此位置不可用）' : ''}">`;
    for (const id of nativeIds) {
      const disabled = externalOnly || excludeIds.includes(id);
      const reason = externalOnly ? disableNativeReason || '不可选' : excludeIds.includes(id) ? '已选中' : '';
      html += formatOpt(id, disabled, reason);
    }
    html += '</optgroup>';
  }
  if (externalIds.length > 0) {
    html += `<optgroup label="外部 CLI${nativeOnly ? '（此位置不可用）' : '（支持容灾接力与内部压缩）'}">`;
    for (const id of externalIds) {
      const disabled = nativeOnly || excludeIds.includes(id);
      const reason = nativeOnly ? disableExternalReason || '不可选' : excludeIds.includes(id) ? '已在链路中' : '';
      html += formatOpt(id, disabled, reason);
    }
    html += '</optgroup>';
  }
  return html;
}

function renderTasksTab() {
  const continuity = state.config.contextContinuity || 'auto';
  const ttl = state.config.compactCacheTtlSec ?? 300;
  const compName = compactorTaskName();

  const continuityBar = `
    <section class="continuity-bar">
      <div class="continuity-left">
        <span class="field-label">全局续接策略</span>
        <div class="seg-group">
          ${[
            ['auto', 'auto 智能'],
            ['compact', 'compact 始终压缩'],
            ['resume', 'resume 同 CLI 续接'],
          ]
            .map(
              ([val, lbl]) =>
                `<button class="seg-btn ${continuity === val ? 'active' : ''}" data-action="set-continuity" data-value="${val}">${lbl}</button>`
            )
            .join('')}
        </div>
        ${
          continuity === 'auto'
            ? `<label class="inline-num"><span>热缓存 TTL</span><input type="number" min="0" max="3600" step="30" value="${escapeHtml(ttl)}" data-action="set-ttl" /><span>秒</span></label>`
            : ''
        }
      </div>
      <div class="continuity-tip">
        仅作用于多轮 <code>resume</code> 续接（如修复失败）；发起 <code>/swarm</code> 时桌面端顶部模型担任 Coordinator。
      </div>
    </section>
  `;

  const phasesHtml = PHASE_ORDER.map((phase) => {
    const entries = Object.entries(state.config.tasks || {}).filter(([, t]) => (t.phase || 'ops') === phase.id);
    if (entries.length === 0) return '';

    const cardsHtml = entries
      .map(([taskId, tcfg]) => {
        const assigned = getTaskAgents(tcfg);
        const primaryId = assigned[0] || '';
        const backups = assigned.slice(1);
        const primaryEff = resolveAgentEffective(primaryId);
        const primaryBackend = primaryEff?.backend || 'antigravity';
        const primaryMeta = BACKEND_META[primaryBackend] || BACKEND_META.antigravity;
        const primaryIsExternal = Boolean(primaryMeta.isExternal);

        const isCompactor = taskId === compName;
        const isMonitor = taskId === 'monitor';
        const isReadonlyStage = READONLY_STAGE_TASKS.has(taskId);
        const isWriteStage = WRITE_STAGE_TASKS.has(taskId);
        const hasSandboxBackend = assigned.some((a) => BACKEND_META[getAgentBackend(a)]?.supportsSandbox);
        const allAgy = assigned.length > 0 && assigned.every((a) => getAgentBackend(a) === 'agy');

        const remainingExternal = Object.keys(state.config.agents || {}).filter(
          (id) => isExternalAgent(id) && !assigned.includes(id)
        );

        const backupChipsHtml = backups
          .map((bid, idx) => {
            const bEff = resolveAgentEffective(bid);
            const bMeta = BACKEND_META[bEff?.backend || 'codex'];
            const fullIdx = idx + 1;
            return `
              <span class="chain-arrow" aria-hidden="true">→</span>
              <span class="backup-chip ${bMeta.tagClass}">
                <span class="backup-rank">备${idx + 1}</span>
                <strong>${escapeHtml(bid)}</strong>
                <span class="chip-model">${escapeHtml(bEff?.model || '')}</span>
                <button class="chip-move" title="优先级前移一位" data-action="move-backup-left" data-task="${escapeHtml(taskId)}" data-index="${fullIdx}">←</button>
                <button class="chip-x" title="移出容灾链" data-action="remove-backup" data-task="${escapeHtml(taskId)}" data-index="${fullIdx}">×</button>
              </span>
            `;
          })
          .join('');

        let failoverControlHtml = '';
        if (isMonitor) {
          failoverControlHtml = `
            <span class="rule-lock-badge" title="monitor 必须使用桌面原生 Agent（依赖内置 schedule 与 swarm 工具）">
              🔒 原生专属
            </span>
          `;
        } else if (!primaryIsExternal) {
          failoverControlHtml = `
            <span class="rule-lock-badge" title="桌面原生会话由 Antigravity 控制面调度，不经过 swarm-worker.mjs 进程，不可与外部 CLI 混排容灾">
              🔒 原生单选 · 不可混排容灾
            </span>
          `;
        } else if (state.addingBackupTask === taskId) {
          failoverControlHtml = `
            <span class="chain-arrow">→</span>
            <select class="select-compact" data-action="pick-backup" data-task="${escapeHtml(taskId)}">
              <option value="">选择外部 CLI 备用...</option>
              ${renderAgentOptionList({
                selectedId: '',
                externalOnly: true,
                excludeIds: assigned,
                disableNativeReason: '不可与外部 CLI 混用',
              })}
            </select>
            <button class="btn-ghost-sm" data-action="cancel-backup">取消</button>
          `;
        } else {
          failoverControlHtml = `
            <button
              class="btn-add-backup"
              data-action="open-backup"
              data-task="${escapeHtml(taskId)}"
              ${remainingExternal.length === 0 ? 'disabled title="已无更多可选的外部 CLI 槽位"' : 'title="添加外部 CLI 容灾备用（自动过滤原生槽位）"'}
            >
              + 容灾备用
            </button>
          `;
        }

        // Right-side task options: clean, zero redundant controls
        const optsParts = [];
        if (isMonitor) {
          optsParts.push(`
            <label class="mini-field">
              <span>巡检间隔</span>
              <div class="input-suffix">
                <input type="number" min="60" max="1800" step="30" value="${escapeHtml(tcfg.intervalSec ?? 300)}" data-action="task-interval" data-task="${escapeHtml(taskId)}" />
                <span>s</span>
              </div>
            </label>
          `);
        } else if (isCompactor) {
          optsParts.push('<span class="status-badge">内置只读</span>');
        } else if (!primaryIsExternal) {
          optsParts.push('<span class="muted-note">桌面原生</span>');
        } else if (!hasSandboxBackend) {
          optsParts.push(
            allAgy && isReadonlyStage
              ? '<span class="status-badge warn" title="Antigravity CLI (agy) 无头模式不支持 read-only 沙箱，仅靠提示词约束只读">agy 无头 · 提示词只读</span>'
              : '<span class="status-badge" title="Antigravity CLI (agy) 不使用 sandbox 参数">agy 无头模式</span>'
          );
        } else if (isReadonlyStage) {
          optsParts.push('<span class="status-badge lock" title="只读评审/定界阶段锁定 read-only 沙箱">🔒 read-only</span>');
        } else {
          const curSb = tcfg.sandbox || primaryEff?.sandbox || 'workspace-write';
          optsParts.push(`
            <label class="mini-field">
              <span>沙箱</span>
              <select class="select-mini" data-action="task-sandbox" data-task="${escapeHtml(taskId)}">
                <option value="read-only" ${curSb === 'read-only' ? 'selected' : ''} ${isWriteStage ? 'disabled' : ''}>read-only${isWriteStage ? '（写入阶段不可用）' : ''}</option>
                <option value="workspace-write" ${curSb === 'workspace-write' ? 'selected' : ''}>workspace-write</option>
                <option value="danger-full-access" ${curSb === 'danger-full-access' ? 'selected' : ''}>full-access</option>
              </select>
            </label>
          `);
        }

        // Optional advanced continuity override (only shown when already overridden or toggled via gear)
        if (primaryIsExternal && !isCompactor && !isMonitor) {
          if (state.continuityEditTask === taskId) {
            const curCont = tcfg.continuity || '';
            optsParts.push(`
              <select class="select-mini" data-action="task-continuity" data-task="${escapeHtml(taskId)}" title="单任务续接覆盖（留空跟随顶部全局策略）">
                <option value="" ${curCont === '' ? 'selected' : ''}>跟随全局 (${escapeHtml(continuity)})</option>
                <option value="fresh" ${curCont === 'fresh' ? 'selected' : ''}>覆盖: fresh</option>
                <option value="auto" ${curCont === 'auto' ? 'selected' : ''}>覆盖: auto</option>
                <option value="compact" ${curCont === 'compact' ? 'selected' : ''}>覆盖: compact</option>
                <option value="resume" ${curCont === 'resume' ? 'selected' : ''}>覆盖: resume</option>
              </select>
            `);
          } else if (tcfg.continuity) {
            optsParts.push(`
              <span class="override-pill" title="该角色单独覆盖了全局续接策略">
                续接:${escapeHtml(tcfg.continuity)}
                <button class="chip-x" title="恢复跟随全局" data-action="clear-task-continuity" data-task="${escapeHtml(taskId)}">×</button>
              </span>
            `);
          } else if (RESUME_CAPABLE_TASKS.has(taskId)) {
            optsParts.push(
              `<button class="gear-btn" title="高级：为此角色单独覆盖续接策略（默认跟随顶部全局策略）" data-action="open-continuity-override" data-task="${escapeHtml(taskId)}">⚙</button>`
            );
          }
        }

        const ruleBadges = [];
        if (isMonitor) ruleBadges.push('<span class="rule-pill native">仅限原生</span>');
        if (isCompactor) ruleBadges.push('<span class="rule-pill ext">仅限外部 CLI</span>');

        return `
          <div class="task-row">
            <div class="task-info">
              <div class="task-title-line">
                <span class="task-name">${escapeHtml(TASK_TITLES[taskId] || taskId)}</span>
                <code class="task-id">${escapeHtml(taskId)}</code>
                ${ruleBadges.join('')}
              </div>
              <div class="task-desc">${escapeHtml(tcfg.description || '')}</div>
            </div>

            <div class="task-chain">
              <div class="primary-select-wrap">
                <span class="backend-dot ${primaryMeta.tagClass}"></span>
                <select
                  class="select-primary"
                  data-action="change-primary"
                  data-task="${escapeHtml(taskId)}"
                  aria-label="主 Agent"
                >
                  ${renderAgentOptionList({
                    selectedId: primaryId,
                    nativeOnly: isMonitor,
                    externalOnly: isCompactor,
                    disableNativeReason: '脚本内同步压缩不支持原生',
                    disableExternalReason: '监控需使用原生 schedule / swarm 工具',
                  })}
                </select>
              </div>
              ${backupChipsHtml}
              ${failoverControlHtml}
            </div>

            <div class="task-opts">${optsParts.join('')}</div>
          </div>
        `;
      })
      .join('');

    return `
      <section class="phase-section">
        <div class="phase-header">
          <span class="phase-bar" style="background:${phase.accent}"></span>
          <h3>${escapeHtml(phase.label)}</h3>
          <span class="phase-count">${entries.length} 个角色</span>
        </div>
        <div class="task-list">${cardsHtml}</div>
      </section>
    `;
  });

  return `
    ${renderEnvStrip()}
    ${continuityBar}
    <div class="phases-wrap">${phasesHtml.join('')}</div>
  `;
}

function renderAgentsTab() {
  const filters = [
    ['all', '全部'],
    ['antigravity', 'Antigravity 原生'],
    ['codex', 'Codex CLI'],
    ['agy', 'Antigravity CLI (agy)'],
    ['claude', 'Claude Code CLI'],
  ];

  const entries = Object.entries(state.config.agents || {}).filter(([id]) => {
    if (state.backendFilter === 'all') return true;
    return getAgentBackend(id) === state.backendFilter;
  });

  const cachedCodexSet = new Set(state.env?.codex?.models || []);

  const cards = entries
    .map(([id, raw]) => {
      const eff = resolveAgentEffective(id);
      const backend = eff?.backend || 'antigravity';
      const meta = BACKEND_META[backend] || BACKEND_META.antigravity;
      const usedTasks = getTasksUsingAgent(id);
      const isSelected = state.editingAgent?.originalId === id;

      const pills = [];
      if (raw.extends) pills.push(`<span class="attr-pill">继承 ${escapeHtml(raw.extends)}</span>`);
      if (backend !== 'antigravity' && eff?.effort) pills.push(`<span class="attr-pill">effort: ${escapeHtml(eff.effort)}</span>`);

      if (backend === 'codex') {
        if (eff?.disableMcp === true) pills.push('<span class="attr-pill good">MCP 隔离</span>');
        if (cachedCodexSet.size > 0) {
          pills.push(
            cachedCodexSet.has(eff?.model)
              ? '<span class="attr-pill good">命中本地缓存</span>'
              : '<span class="attr-pill warn">不在 models_cache</span>'
          );
        }
      } else if (backend === 'agy') {
        if (eff?.apiKey?.trim()) {
          pills.push('<span class="attr-pill good">Key 已配置</span>');
        } else if (state.env?.envVars?.agyKeyEnv) {
          pills.push(`<span class="attr-pill good">环境变量 ${escapeHtml(state.env.envVars.agyKeyEnv)}</span>`);
        } else {
          pills.push(`<span class="attr-pill ${usedTasks.length > 0 ? 'warn' : ''}">${usedTasks.length > 0 ? '缺少 Key/环境变量' : '未设 Key'}</span>`);
        }
      } else if (backend === 'claude') {
        if (eff?.authToken?.trim()) pills.push('<span class="attr-pill good">Bearer Token</span>');
        else if (eff?.apiKey?.trim()) pills.push('<span class="attr-pill good">API Key</span>');
        else if (state.env?.envVars?.claudeAuthEnv) pills.push(`<span class="attr-pill good">环境变量 ${escapeHtml(state.env.envVars.claudeAuthEnv)}</span>`);
        else pills.push('<span class="attr-pill">原生 claude auth</span>');
      }

      return `
        <article class="agent-card ${isSelected ? 'selected' : ''}" data-action="edit-agent" data-agent="${escapeHtml(id)}">
          <div class="agent-card-top">
            <div>
              <div class="agent-id-row">
                <span class="agent-id">${escapeHtml(id)}</span>
                <span class="tag ${meta.tagClass}">${escapeHtml(meta.label)}</span>
              </div>
              <div class="agent-model">${escapeHtml(eff?.model || '(未填写模型)')}</div>
            </div>
            <div class="agent-card-actions">
              <button class="icon-btn" title="基于此槽位派生 (extends)" data-action="derive-agent" data-agent="${escapeHtml(id)}">派生</button>
            </div>
          </div>
          <div class="attr-row">${pills.join('')}</div>
          <div class="agent-card-foot">
            <span class="usage-text">
              ${
                usedTasks.length > 0
                  ? `已分配给 ${usedTasks.length} 个角色：${escapeHtml(usedTasks.slice(0, 3).join(', '))}${usedTasks.length > 3 ? '…' : ''}`
                  : '暂未分配给任何角色'
              }
            </span>
          </div>
        </article>
      `;
    })
    .join('');

  return `
    ${renderEnvStrip()}
    <div class="agents-toolbar">
      <div class="filter-pills">
        ${filters
          .map(
            ([val, lbl]) =>
              `<button class="filter-pill ${state.backendFilter === val ? 'active' : ''}" data-action="filter-backend" data-value="${val}">${lbl}</button>`
          )
          .join('')}
      </div>
      <button class="btn btn-primary" data-action="new-agent">+ 新增 Agent 槽位</button>
    </div>
    <div class="agent-grid">
      ${cards || '<div class="empty-state">当前筛选下没有 Agent 槽位，点击右上角「+ 新增 Agent 槽位」创建。</div>'}
    </div>
  `;
}

function renderAgentDrawer() {
  const ed = state.editingAgent;
  if (!ed) return '';
  const { originalId, draftId, draft, showKey } = ed;
  const isNew = !originalId;

  const simMap = { ...state.config.agents };
  if (originalId && originalId !== draftId) delete simMap[originalId];
  simMap[draftId || '__draft__'] = draft;
  const eff = resolveAgentEffective(draftId || '__draft__', simMap) || draft;
  const backend = eff.backend || draft.backend || 'antigravity';
  const meta = BACKEND_META[backend] || BACKEND_META.antigravity;
  const issues = getAgentValidationIssues(draftId, draft, originalId);
  const usedTasks = originalId ? getTasksUsingAgent(originalId) : [];
  const childAgents = originalId ? getAgentsExtending(originalId) : [];
  const canDelete = !isNew && usedTasks.length === 0 && childAgents.length === 0;
  const claudeAuthMode = ed.claudeAuthMode || inferClaudeAuthMode(draft, eff);

  const parentCandidates = Object.entries(state.config.agents || {}).filter(([id]) => {
    if (id === originalId || id === draftId) return false;
    return getAgentBackend(id) === backend;
  });

  const modelSuggestions =
    backend === 'antigravity'
      ? NATIVE_MODEL_PRESETS
      : backend === 'codex'
        ? state.env?.codex?.models?.length
          ? state.env.codex.models
          : ['gpt-5.3-codex', 'gpt-5-codex-mini']
        : backend === 'agy'
          ? AGY_MODEL_PRESETS
          : CLAUDE_MODEL_PRESETS;

  const effortOptions = meta.efforts || [];

  return `
    <div class="drawer-backdrop" data-action="close-drawer">
      <aside class="drawer" role="dialog" aria-label="编辑 Agent" data-stop-prop="1">
        <div class="drawer-head">
          <div>
            <h3>${isNew ? '新增 Agent 槽位' : `编辑槽位 · ${escapeHtml(originalId)}`}</h3>
            <p class="drawer-sub">${escapeHtml(meta.desc)}</p>
          </div>
          <button class="icon-btn" data-action="close-drawer" aria-label="关闭">✕</button>
        </div>

        <div class="drawer-body">
          <div class="form-grid">
            <label class="form-field">
              <span>槽位 ID *</span>
              <input type="text" value="${escapeHtml(draftId)}" placeholder="例如 astra / carbon / claude_opus" data-draft-field="__id" />
            </label>

            <label class="form-field">
              <span>执行后端 (Backend) *</span>
              <select data-draft-field="backend" ${draft.extends ? 'disabled title="已通过 extends 继承父槽位后端"' : ''}>
                ${Object.entries(BACKEND_META)
                  .map(
                    ([k, m]) =>
                      `<option value="${k}" ${backend === k ? 'selected' : ''}>${escapeHtml(m.label)}</option>`
                  )
                  .join('')}
              </select>
            </label>

            ${
              backend !== 'antigravity'
                ? `<label class="form-field full">
                    <span>继承父槽位 (extends · 可选)</span>
                    <select data-draft-field="extends">
                      <option value="">不继承（独立配置）</option>
                      ${parentCandidates
                        .map(
                          ([pid]) =>
                            `<option value="${escapeHtml(pid)}" ${draft.extends === pid ? 'selected' : ''}>继承自 ${escapeHtml(pid)} (${escapeHtml(resolveAgentEffective(pid)?.model || '')})</option>`
                        )
                        .join('')}
                    </select>
                  </label>`
                : ''
            }

            <label class="form-field full">
              <span>模型名称 (model) *</span>
              <input
                type="text"
                list="model-presets-list"
                value="${escapeHtml(draft.model ?? '')}"
                placeholder="${draft.extends ? `留空则继承: ${escapeHtml(eff.model || '')}` : '输入或从本机探测列表选择'}"
                data-draft-field="model"
              />
              <datalist id="model-presets-list">
                ${modelSuggestions.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('')}
              </datalist>
            </label>

            ${
              backend !== 'antigravity'
                ? `<label class="form-field">
                    <span>推理档位 (effort)</span>
                    <select data-draft-field="effort">
                      <option value="" ${(draft.effort ?? '') === '' ? 'selected' : ''}>${draft.extends && eff.effort ? `继承 (${escapeHtml(eff.effort)})` : '默认'}</option>
                      ${effortOptions
                        .map(
                          (lv) =>
                            `<option value="${lv}" ${draft.effort === lv ? 'selected' : ''}>${lv}</option>`
                        )
                        .join('')}
                    </select>
                  </label>
                  <label class="form-field">
                    <span>静默超时 (秒)</span>
                    <input type="number" min="0" max="3600" step="30" value="${escapeHtml(draft.idleTimeoutSec ?? (draft.extends ? '' : 600))}" placeholder="${draft.extends ? `继承 (${eff.idleTimeoutSec || 600}s)` : '600 (0=关闭)'}" data-draft-field="idleTimeoutSec" />
                  </label>`
                : `<div class="native-info-box full">
                    <strong>Antigravity 原生极简配置</strong>
                    <p>无需 API Key、Base URL、Sandbox 或 MCP 开关；角色绑定该槽位后，Coordinator 会自动按此模型名派生原生 Swarm Worker。</p>
                  </div>`
            }

            ${
              backend === 'codex'
                ? `<label class="form-field full">
                    <span>默认沙箱 (sandbox)</span>
                    <select data-draft-field="sandbox">
                      <option value="workspace-write" ${(eff.sandbox || 'workspace-write') === 'workspace-write' ? 'selected' : ''}>workspace-write（推荐，仅允许写当前 Worktree）</option>
                      <option value="read-only" ${eff.sandbox === 'read-only' ? 'selected' : ''}>read-only（只读）</option>
                      <option value="danger-full-access" ${eff.sandbox === 'danger-full-access' ? 'selected' : ''}>danger-full-access（完全放开）</option>
                    </select>
                  </label>
                  <div class="toggle-list full">
                    <label class="toggle-row">
                      <input type="checkbox" ${eff.disableMcp === true ? 'checked' : ''} data-draft-bool="disableMcp" />
                      <div>
                        <strong>禁用插件与全局 MCP (disableMcp)</strong>
                        <span>推荐开启：屏蔽 node_repl 等全局工具，强制走高速原生补丁编辑（单次可通过 --enable-mcp 恢复）</span>
                      </div>
                    </label>
                    <label class="toggle-row">
                      <input type="checkbox" ${eff.subagents === true ? 'checked' : ''} data-draft-bool="subagents" />
                      <div>
                        <strong>允许 Codex 内部子代理 (subagents)</strong>
                        <span>推荐关闭：由 Hybrid Swarm 统一编排阶段与上下文</span>
                      </div>
                    </label>
                  </div>`
                : ''
            }

            ${
              backend === 'agy'
                ? `<label class="form-field full">
                    <span>API Key（可选：留空时将读取环境变量 SWARM_AGY_API_KEY / GEMINI_API_KEY）</span>
                    <div class="key-input-wrap">
                      <input
                        type="${showKey ? 'text' : 'password'}"
                        value="${escapeHtml(draft.apiKey ?? '')}"
                        placeholder="${draft.extends && eff.apiKey ? '已继承父槽位密钥（留空复用）' : state.env?.envVars?.agyKeyEnv ? `已检测到环境变量 ${state.env.envVars.agyKeyEnv}（可留空）` : '填入 Gemini 或兼容中转 API Key'}"
                        data-draft-field="apiKey"
                      />
                      <button type="button" class="btn-ghost-sm" data-action="toggle-show-key">${showKey ? '隐藏' : '显示'}</button>
                    </div>
                  </label>
                  <label class="form-field full">
                    <span>Base URL（可选）</span>
                    <input
                      type="text"
                      value="${escapeHtml(draft.baseUrl ?? '')}"
                      placeholder="例如 https://gateway.example.com（末尾无需 /v1beta）"
                      data-draft-field="baseUrl"
                    />
                  </label>
                  ${
                    !hasAgyKeyEffective(eff)
                      ? `<div class="warn-box full">提示：当前未填 API Key 且未检测到 <code>SWARM_AGY_API_KEY</code> / <code>GEMINI_API_KEY</code>；若该槽位被设为任务主节点，运行前需补齐密钥。</div>`
                      : ''
                  }`
                : ''
            }

            ${
              backend === 'claude'
                ? `<label class="form-field full">
                    <span>鉴权方式</span>
                    <select data-draft-field="__claudeAuthMode">
                      <option value="native" ${claudeAuthMode === 'native' ? 'selected' : ''}>原生 claude auth 订阅登录（无需填写密钥）</option>
                      <option value="apikey" ${claudeAuthMode === 'apikey' ? 'selected' : ''}>Anthropic API Key (apiKey)</option>
                      <option value="bearer" ${claudeAuthMode === 'bearer' ? 'selected' : ''}>第三方兼容中转 Bearer Token (authToken)</option>
                    </select>
                  </label>
                  ${
                    claudeAuthMode !== 'native'
                      ? `<label class="form-field full">
                          <span>${claudeAuthMode === 'bearer' ? 'Bearer Token (authToken)' : 'API Key (apiKey)'}</span>
                          <div class="key-input-wrap">
                            <input
                              type="${showKey ? 'text' : 'password'}"
                              value="${escapeHtml(claudeAuthMode === 'bearer' ? draft.authToken ?? '' : draft.apiKey ?? '')}"
                              placeholder="${draft.extends ? '留空继承父槽位密钥' : '留空则尝试读取 SWARM_CLAUDE_* 环境变量'}"
                              data-draft-field="${claudeAuthMode === 'bearer' ? 'authToken' : 'apiKey'}"
                            />
                            <button type="button" class="btn-ghost-sm" data-action="toggle-show-key">${showKey ? '隐藏' : '显示'}</button>
                          </div>
                        </label>
                        <label class="form-field full">
                          <span>Base URL（可选，中转端点）</span>
                          <input type="text" value="${escapeHtml(draft.baseUrl ?? '')}" placeholder="留空使用官方 Anthropic API" data-draft-field="baseUrl" />
                        </label>`
                      : ''
                  }
                  <div class="toggle-list full">
                    <label class="toggle-row">
                      <input type="checkbox" ${Boolean(eff.dangerouslySkipPermissions || eff.dangerouslyBypass) ? 'checked' : ''} data-draft-bool="dangerouslySkipPermissions" />
                      <div>
                        <strong>无头自动放行写权限 (dangerouslySkipPermissions)</strong>
                        <span>仅在写入任务生效；只读任务仍自动锁定 plan 模式并禁用写工具</span>
                      </div>
                    </label>
                    <label class="toggle-row">
                      <input type="checkbox" ${eff.disableMcp === true ? 'checked' : ''} data-draft-bool="disableMcp" />
                      <div>
                        <strong>禁用外部 MCP (--strict-mcp-config)</strong>
                        <span>加速无头启动并避免误触无关 MCP</span>
                      </div>
                    </label>
                  </div>`
                : ''
            }
          </div>

          ${
            issues.length > 0
              ? `<div class="issue-box">${issues.map((msg) => `<div>• ${escapeHtml(msg)}</div>`).join('')}</div>`
              : ''
          }
        </div>

        <div class="drawer-foot">
          ${
            !isNew
              ? `<button
                  class="btn btn-danger-ghost"
                  data-action="delete-agent"
                  ${canDelete ? '' : `disabled title="${escapeHtml(usedTasks.length > 0 ? `正在被 ${usedTasks.join('、')} 使用，请先在角色编排中替换` : `正在被 ${childAgents.join('、')} 继承`)}"`}
                >删除槽位</button>`
              : '<span></span>'
          }
          <div class="drawer-foot-right">
            <button class="btn btn-secondary" data-action="close-drawer">取消</button>
            <button class="btn btn-primary" data-action="commit-agent" ${issues.length > 0 ? 'disabled' : ''}>
              ${isNew ? '添加到模型池' : '应用更改'}
            </button>
          </div>
        </div>
      </aside>
    </div>
  `;
}

function renderJsonTab() {
  const clean = buildCleanProfilesJson();
  const displayObj = state.maskSecretsInJson ? maskConfigForPreview(clean) : clean;
  return `
    <div class="json-panel">
      <div class="json-head">
        <div>
          <h3>实时生成的 profiles.json</h3>
          <p class="muted-note">落盘路径：<code>${escapeHtml(state.profilesPath || 'skills/hybrid-swarm/profiles.json')}</code>（本文件已被 .gitignore 忽略，不会误提交）</p>
        </div>
        <div class="json-head-actions">
          <button class="btn btn-secondary" data-action="toggle-mask-json">
            ${state.maskSecretsInJson ? '显示明文密钥' : '脱敏隐藏密钥'}
          </button>
          <button class="btn btn-secondary" data-action="copy-json">
            ${state.maskSecretsInJson ? '复制（已脱敏）' : '复制完整 JSON'}
          </button>
        </div>
      </div>
      <pre class="json-code"><code>${highlightJson(displayObj)}</code></pre>
    </div>
  `;
}

function renderHelpTab() {
  const cmdFull = '/swarm 使用 hybrid-swarm 实现：<你的需求或 Issue>';
  const cmdQuick = '/swarm 使用 hybrid-swarm（跳过设计期）修复：<你的 Bug 描述>';
  const cmdDoctor = 'node "$env:USERPROFILE\\.gemini\\config\\plugins\\hybrid-swarm\\skills\\hybrid-swarm\\scripts\\swarm-worker.mjs" doctor';
  const cmdTasks = 'node "$env:USERPROFILE\\.gemini\\config\\plugins\\hybrid-swarm\\skills\\hybrid-swarm\\scripts\\swarm-worker.mjs" tasks';
  const cmdActive = 'node "$env:USERPROFILE\\.gemini\\config\\plugins\\hybrid-swarm\\skills\\hybrid-swarm\\scripts\\swarm-worker.mjs" active --tail 5';
  const cmdCleanup = 'node "$env:USERPROFILE\\.gemini\\config\\plugins\\hybrid-swarm\\skills\\hybrid-swarm\\scripts\\swarm-worker.mjs" cleanup --swarm-id <SWARM_ID> --purge-runs';

  const copyCard = (title, cmd, desc) => `
    <div class="cmd-card">
      <div class="cmd-card-top">
        <strong>${escapeHtml(title)}</strong>
        <button class="btn-ghost-sm" data-action="copy-text" data-text="${escapeHtml(cmd)}">复制</button>
      </div>
      <pre class="cmd-code">${escapeHtml(cmd)}</pre>
      ${desc ? `<div class="cmd-desc">${escapeHtml(desc)}</div>` : ''}
    </div>
  `;

  return `
    <div class="help-grid">
      <section class="help-card full">
        <h3>1. 快速调用与常用命令</h3>
        <div class="cmd-grid">
          ${copyCard('完整流水线（设计评审 → 测试清单 → 开发 → 回归 → 评审 → 合并）', cmdFull, '推荐用于新功能、多文件改动或复杂重构。')}
          ${copyCard('轻量修复（跳过设计评审期）', cmdQuick, '适合边界清晰的小 Bug 修复，直接进入开发与验证。')}
          ${copyCard('环境与配置自检 (doctor)', cmdDoctor, '检查外部 CLI、模型缓存、密钥及所有路由规则。')}
          ${copyCard('查看实时分工路由表 (tasks)', cmdTasks, '打印当前生效的 Markdown 分工表。')}
          ${copyCard('查看运行中 Worker 进度 (active)', cmdActive, '0-Token 查看运行耗时、当前步骤与最近 5 行日志。')}
          ${copyCard('清理单次 Swarm 临时会话 (cleanup)', cmdCleanup, '仅删除指定 swarm_id 产生的 Codex/Claude/agy 会话与日志。')}
        </div>
      </section>

      <section class="help-card">
        <h3>2. Coordinator 模型 vs 角色模型</h3>
        <p><code>profiles.json</code> 中<strong>没有单独的 coordinator 字段</strong>：你在 Antigravity 桌面版发起 <code>/swarm</code> 时，聊天输入框上方下拉框选中的模型就是 <strong>Coordinator</strong>（外部 CLI 的轻量代理壳 Worker 也会继承它）。</p>
        <ul class="help-list">
          <li><strong>省配额技巧</strong>：发起 <code>/swarm</code> 时桌面端选 <code>Hydrogen</code> 或 <code>Helium</code> 负责调度，重活交给下方角色编排的高阶模型。</li>
          <li><strong>严格按表执行</strong>：任何角色只要在「角色编排」里配置了 <code>Antigravity 原生</code> 模型且与 Coordinator 不同，Coordinator 会自动通过 <code>swarm(action="add", model=...)</code> 派生绑定该模型的专职 Worker（如 <code>architect</code> / <code>verifier</code> / <code>monitor</code>）。</li>
        </ul>
      </section>

      <section class="help-card">
        <h3>3. 编排硬约束（为什么这些选项会置灰？）</h3>
        <ul class="help-list">
          <li><strong><code>monitor</code> 仅限 Antigravity 原生</strong>：定时监控必须调用桌面内置的 <code>schedule</code> 定时器与 <code>swarm(action="status")</code> 消息板工具，外部 CLI 无此能力。</li>
          <li><strong><code>context_compact</code> 仅限外部 CLI</strong>：上下文压缩在 <code>swarm-worker.mjs</code> Node 子进程内同步执行（冷缓存续接前 / 中途容灾接力时），Node 脚本无法拉起桌面原生会话。若想用 Gemini Helium 做压缩，请配置为 <code>Antigravity CLI (agy)</code> 后端。</li>
          <li><strong>原生与外部 CLI 不可混排在同一容灾链</strong>：多 Agent 自动容灾（主节点失败自动切备节点）在 <code>swarm-worker.mjs</code> 内闭环完成，只能串联 <code>codex</code> / <code>agy</code> / <code>claude</code>；分配给原生模型的角色固定为单选。</li>
          <li><strong>读写与只读阶段防误配</strong>：只读评审角色（<code>plan_review</code> / <code>code_review</code> / <code>bug_triage</code> / <code>test_design</code>）锁定 <code>read-only</code>；开发/测试/修复写入角色禁止设为 <code>read-only</code>；<code>context_compact</code> 内部硬编码只读。</li>
          <li><strong>Codex 默认开启 <code>disableMcp</code></strong>：无头运行时自动屏蔽 <code>node_repl</code> 等全局插件与 MCP，强制走高速原生补丁编辑（单次 CLI 调试可用 <code>--enable-mcp</code> 临时恢复）。</li>
        </ul>
      </section>

      <section class="help-card">
        <h3>4. 沙箱（Sandbox）说明</h3>
        <table class="help-table">
          <thead><tr><th>模式</th><th>适用后端</th><th>行为说明</th></tr></thead>
          <tbody>
            <tr><td><code>read-only</code></td><td>Codex / Claude</td><td>严格只读（Claude 自动切 <code>plan</code> 模式并禁用 Edit/Write），适合方案评审、BUG 定位、Code Review。</td></tr>
            <tr><td><code>workspace-write</code></td><td>Codex / Claude</td><td>默认推荐：仅允许修改当前隔离 Git Worktree 内的文件并运行构建测试。</td></tr>
            <tr><td><code>danger-full-access</code></td><td>Codex / Claude</td><td>完全放开沙箱限制，仅在构建必须访问 Worktree 外部路径时使用。</td></tr>
            <tr><td><em>不使用 sandbox</em></td><td><code>agy</code> / 原生</td><td><code>agy</code> 无头模式与桌面原生不读取 <code>sandbox</code> 字段，界面已自动隐藏避免误导。</td></tr>
          </tbody>
        </table>
      </section>

      <section class="help-card">
        <h3>5. 续接策略（Continuity）说明</h3>
        <p>续接策略只在<strong>同一链路多次 <code>resume</code></strong> 时生效（例如 <code>fix_test_failure</code> / <code>fix_review_defect</code>）；<code>design_plan</code>、<code>test_design</code> 以及 <code>implement</code> 的每个 <code>Batch 1..N</code> 默认都是全新 <code>run</code>，不会叠加数千万 Token 历史。</p>
        <table class="help-table">
          <thead><tr><th>策略</th><th>生效规则</th></tr></thead>
          <tbody>
            <tr><td><code>auto</code>（推荐）</td><td>同 CLI + 同模型且距上轮结束 <code>≤ TTL</code>（默认 300s，热缓存有效）时直接原生 <code>resume</code>；否则自动经 <code>context_compact</code> 压缩后开干净新会话。</td></tr>
            <tr><td><code>compact</code></td><td>每次续接都先调用 <code>context_compact</code> 提炼摘要 + 实时 Git 状态，再开新会话。</td></tr>
            <tr><td><code>resume</code></td><td>同 CLI 始终原生 <code>resume</code>（仅跨不同 CLI 时自动压缩交接）。</td></tr>
            <tr><td><code>fresh</code></td><td>忽略前序会话，强制干净启动（如需针对单个角色覆盖，可点该行右侧 <code>⚙</code>）。</td></tr>
          </tbody>
        </table>
      </section>
    </div>
  `;
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  let body = '';
  if (state.loading) {
    body = '<div class="loading-box">正在读取 profiles.json 并探测本机 CLI 环境...</div>';
  } else if (state.tab === 'tasks') {
    body = renderTasksTab();
  } else if (state.tab === 'agents') {
    body = renderAgentsTab();
  } else if (state.tab === 'json') {
    body = renderJsonTab();
  } else {
    body = renderHelpTab();
  }

  root.innerHTML = `
    <div class="shell">
      ${renderHeader()}
      <main class="main">
        ${renderBanners()}
        ${body}
      </main>
      ${renderAgentDrawer()}
      <div id="toast-slot"></div>
    </div>
  `;
  renderToast();
}

function openNewAgent(initialBackend = 'codex', extendsId = '') {
  const defaultCodexModel = state.env?.codex?.models?.[0] || 'gpt-5.3-codex';
  const draft = extendsId
    ? { extends: extendsId, model: '' }
    : initialBackend === 'antigravity'
      ? { backend: 'antigravity', model: NATIVE_MODEL_PRESETS[0] }
      : initialBackend === 'codex'
        ? {
            backend: 'codex',
            model: defaultCodexModel,
            effort: 'high',
            sandbox: 'workspace-write',
            approvalPolicy: 'never',
            trust: true,
            skipGitRepoCheck: true,
            subagents: false,
            disableMcp: true,
            idleTimeoutSec: 600,
          }
        : initialBackend === 'agy'
          ? {
              backend: 'agy',
              modelProvider: 'gemini',
              model: 'gemini-2.5-flash',
              registerCustomModel: true,
              effort: 'high',
              apiKey: '',
              baseUrl: '',
              toolPermission: 'always-proceed',
              allowNonWorkspaceAccess: true,
              dangerouslySkipPermissions: true,
              idleTimeoutSec: 600,
            }
          : {
              backend: 'claude',
              model: 'sonnet',
              effort: 'high',
              sandbox: 'workspace-write',
              apiKey: '',
              baseUrl: '',
              dangerouslySkipPermissions: true,
              disableMcp: false,
              idleTimeoutSec: 600,
            };

  state.editingAgent = {
    originalId: null,
    draftId: extendsId ? `${extendsId}_sub` : '',
    draft,
    claudeAuthMode: extendsId ? inferClaudeAuthMode(draft, resolveAgentEffective(extendsId)) : 'native',
    showKey: false,
  };
  render();
}

function commitAgentDraft() {
  const ed = state.editingAgent;
  if (!ed) return;
  const issues = getAgentValidationIssues(ed.draftId, ed.draft, ed.originalId);
  if (issues.length > 0) return;

  const newId = ed.draftId.trim();
  const cleanDraft = { ...ed.draft };
  if (cleanDraft.extends) {
    delete cleanDraft.backend;
    for (const k of ['effort', 'apiKey', 'authToken', 'baseUrl', 'idleTimeoutSec']) {
      if (cleanDraft[k] === '' || cleanDraft[k] === undefined) delete cleanDraft[k];
    }
  } else {
    delete cleanDraft.extends;
  }

  if (cleanDraft.idleTimeoutSec !== undefined && cleanDraft.idleTimeoutSec !== '') {
    cleanDraft.idleTimeoutSec = Number(cleanDraft.idleTimeoutSec);
  } else {
    delete cleanDraft.idleTimeoutSec;
  }

  const effBackend = cleanDraft.extends ? getAgentBackend(cleanDraft.extends) : cleanDraft.backend;
  if (effBackend === 'claude') {
    const mode = ed.claudeAuthMode || 'native';
    if (mode === 'native') {
      delete cleanDraft.apiKey;
      delete cleanDraft.authToken;
      delete cleanDraft.authType;
      if (!cleanDraft.baseUrl) delete cleanDraft.baseUrl;
    } else if (mode === 'apikey') {
      delete cleanDraft.authToken;
      delete cleanDraft.authType;
    } else if (mode === 'bearer') {
      delete cleanDraft.apiKey;
      delete cleanDraft.authType;
    }
  }

  if (ed.originalId && ed.originalId !== newId) {
    delete state.config.agents[ed.originalId];
    for (const tcfg of Object.values(state.config.tasks || {})) {
      const list = getTaskAgents(tcfg);
      if (list.includes(ed.originalId)) {
        tcfg.agents = list.map((a) => (a === ed.originalId ? newId : a));
        delete tcfg.agent;
      }
    }
    for (const acfg of Object.values(state.config.agents || {})) {
      if (acfg.extends === ed.originalId) acfg.extends = newId;
    }
  }
  state.config.agents[newId] = cleanDraft;
  state.editingAgent = null;
  state.dirty = true;
  state.serverErrors = [];
  render();
  showToast(`已更新模型池槽位 "${newId}"（记得点击右上角保存落盘）`, 'success');
}

let fetchInFlight = false;

async function fetchLiveState() {
  if (fetchInFlight) return;
  fetchInFlight = true;
  state.loading = true;
  state.serverErrors = [];
  render();

  if (!mcpApp || !state.mcpConnected) {
    fetchInFlight = false;
    state.loading = false;
    render();
    return;
  }

  try {
    const res = await mcpApp.callServerTool({ name: 'get_state', arguments: {} });
    const sc = res?.structuredContent;
    if (sc) {
      state.profilesPath = sc.profilesPath || '';
      state.hasProfilesFile = Boolean(sc.hasProfilesFile);
      state.isNewFromExample = Boolean(sc.isNewFromExample);
      state.parseError = sc.parseError || null;
      if (sc.config && typeof sc.config === 'object') {
        state.config = structuredClone(sc.config);
      }
      if (sc.env) {
        state.env = structuredClone(sc.env);
      }
      state.dirty = false;
    }
  } catch (err) {
    state.parseError = `读取本地配置失败：${err?.message || err}`;
  } finally {
    fetchInFlight = false;
    state.loading = false;
    render();
  }
}

async function handleSaveConfig() {
  const errs = getAllConfigErrors();
  if (errs.length > 0) {
    showToast(errs[0], 'error');
    return;
  }
  const clean = buildCleanProfilesJson();

  if (!mcpApp || !state.mcpConnected) {
    state.config = clean;
    state.dirty = false;
    render();
    showToast('当前未连接 MCP 宿主，已更新本地预览状态', 'info');
    return;
  }

  state.saving = true;
  state.serverErrors = [];
  render();
  try {
    const res = await mcpApp.callServerTool({
      name: 'save_config',
      arguments: { config: clean },
    });
    const sc = res?.structuredContent;
    if (sc?.ok) {
      state.config = clean;
      state.hasProfilesFile = true;
      state.isNewFromExample = false;
      state.dirty = false;
      state.serverErrors = [];
      showToast(`已保存 profiles.json（${sc.agentCount} 个 Agent / ${sc.taskCount} 个角色）`, 'success');
    } else {
      state.serverErrors = sc?.errors || ['保存失败，请检查配置'];
      showToast(state.serverErrors[0], 'error');
    }
  } catch (err) {
    state.serverErrors = [`保存请求失败：${err?.message || err}`];
    showToast(state.serverErrors[0], 'error');
  } finally {
    state.saving = false;
    render();
  }
}

function copyToClipboard(text, successMsg) {
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(
      () => showToast(successMsg, 'success'),
      () => fallbackCopy(text, successMsg)
    );
  } else {
    fallbackCopy(text, successMsg);
  }
}

function fallbackCopy(text, successMsg) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    showToast(successMsg, 'success');
  } catch {
    showToast('当前沙箱不允许自动复制，请手动选中文本复制', 'info');
  } finally {
    ta.remove();
  }
}

document.addEventListener('click', (e) => {
  const target = e.target.closest('[data-action]');
  if (!target) {
    if (e.target.classList.contains('drawer-backdrop')) {
      state.editingAgent = null;
      render();
    }
    return;
  }

  const action = target.dataset.action;
  if (action === 'derive-agent') {
    e.stopPropagation();
    const aid = target.dataset.agent;
    const b = getAgentBackend(aid);
    if (b === 'antigravity') {
      openNewAgent('antigravity');
      state.editingAgent.draftId = `${aid}_copy`;
      state.editingAgent.draft.model = resolveAgentEffective(aid)?.model || '';
      render();
    } else {
      openNewAgent(b, aid);
    }
    return;
  }

  switch (action) {
    case 'switch-tab':
      state.tab = target.dataset.tab;
      state.addingBackupTask = null;
      state.continuityEditTask = null;
      render();
      break;
    case 'filter-backend':
      state.backendFilter = target.dataset.value;
      render();
      break;
    case 'set-continuity':
      state.config.contextContinuity = target.dataset.value;
      state.dirty = true;
      render();
      break;
    case 'open-backup':
      state.addingBackupTask = target.dataset.task;
      render();
      break;
    case 'cancel-backup':
      state.addingBackupTask = null;
      render();
      break;
    case 'move-backup-left': {
      const tid = target.dataset.task;
      const idx = Number(target.dataset.index);
      const list = getTaskAgents(state.config.tasks[tid]);
      if (idx > 0 && idx < list.length) {
        [list[idx - 1], list[idx]] = [list[idx], list[idx - 1]];
        state.config.tasks[tid].agents = list;
        state.dirty = true;
        render();
      }
      break;
    }
    case 'remove-backup': {
      const tid = target.dataset.task;
      const idx = Number(target.dataset.index);
      const list = getTaskAgents(state.config.tasks[tid]);
      list.splice(idx, 1);
      state.config.tasks[tid].agents = list;
      state.dirty = true;
      render();
      break;
    }
    case 'open-continuity-override':
      state.continuityEditTask = target.dataset.task;
      render();
      break;
    case 'clear-task-continuity':
      delete state.config.tasks[target.dataset.task].continuity;
      state.continuityEditTask = null;
      state.dirty = true;
      render();
      break;
    case 'new-agent':
      openNewAgent(state.backendFilter === 'all' ? 'codex' : state.backendFilter);
      break;
    case 'edit-agent': {
      const aid = target.dataset.agent;
      const draft = structuredClone(state.config.agents[aid]);
      const eff = resolveAgentEffective(aid);
      state.editingAgent = {
        originalId: aid,
        draftId: aid,
        draft,
        claudeAuthMode: inferClaudeAuthMode(draft, eff),
        showKey: false,
      };
      render();
      break;
    }
    case 'close-drawer':
      if (e.target.closest('[data-stop-prop="1"]') && target.classList.contains('drawer-backdrop')) return;
      state.editingAgent = null;
      render();
      break;
    case 'toggle-show-key':
      if (state.editingAgent) {
        state.editingAgent.showKey = !state.editingAgent.showKey;
        render();
      }
      break;
    case 'commit-agent':
      commitAgentDraft();
      break;
    case 'delete-agent': {
      const oid = state.editingAgent?.originalId;
      if (oid) {
        delete state.config.agents[oid];
        state.editingAgent = null;
        state.dirty = true;
        render();
        showToast(`已删除槽位 "${oid}"`, 'info');
      }
      break;
    }
    case 'toggle-mask-json':
      state.maskSecretsInJson = !state.maskSecretsInJson;
      render();
      break;
    case 'copy-json': {
      const clean = buildCleanProfilesJson();
      const payload = state.maskSecretsInJson ? maskConfigForPreview(clean) : clean;
      copyToClipboard(
        JSON.stringify(payload, null, 2),
        state.maskSecretsInJson ? '已复制脱敏后的 profiles.json' : '已复制完整 profiles.json'
      );
      break;
    }
    case 'copy-text':
      copyToClipboard(target.dataset.text || '', '已复制到剪贴板');
      break;
    case 'reload-state':
      fetchLiveState();
      break;
    case 'save-config':
      handleSaveConfig();
      break;
  }
});

document.addEventListener('change', (e) => {
  const el = e.target;
  const action = el.dataset.action;

  if (action === 'change-primary') {
    const tid = el.dataset.task;
    const newId = el.value;
    const tcfg = state.config.tasks[tid];
    const prevList = getTaskAgents(tcfg);

    if (!isExternalAgent(newId)) {
      const hadBackups = prevList.length > 1;
      tcfg.agents = [newId];
      delete tcfg.agent;
      if (state.addingBackupTask === tid) state.addingBackupTask = null;
      if (hadBackups) {
        showToast(`${tid} 已切为原生单选模式，原外部容灾备用已自动清空`, 'info');
      }
    } else {
      const remaining = prevList.slice(1).filter((id) => id !== newId && isExternalAgent(id));
      tcfg.agents = [newId, ...remaining];
      delete tcfg.agent;
      const b = getAgentBackend(newId);
      if (BACKEND_META[b]?.supportsSandbox) {
        if (READONLY_STAGE_TASKS.has(tid) || tid === compactorTaskName()) {
          tcfg.sandbox = 'read-only';
        } else if (WRITE_STAGE_TASKS.has(tid) && tcfg.sandbox === 'read-only') {
          tcfg.sandbox = 'workspace-write';
        }
      }
    }
    state.dirty = true;
    state.serverErrors = [];
    render();
    return;
  }

  if (action === 'pick-backup') {
    const tid = el.dataset.task;
    const bid = el.value;
    const tcfg = state.config.tasks[tid];
    const list = getTaskAgents(tcfg);
    if (bid && isExternalAgent(bid) && !list.includes(bid)) {
      list.push(bid);
      tcfg.agents = list;
      if (BACKEND_META[getAgentBackend(bid)]?.supportsSandbox) {
        if (READONLY_STAGE_TASKS.has(tid) || tid === compactorTaskName()) {
          tcfg.sandbox = 'read-only';
        } else if (WRITE_STAGE_TASKS.has(tid) && tcfg.sandbox === 'read-only') {
          tcfg.sandbox = 'workspace-write';
        }
      }
      state.dirty = true;
    }
    state.addingBackupTask = null;
    render();
    return;
  }

  if (action === 'task-sandbox') {
    state.config.tasks[el.dataset.task].sandbox = el.value;
    state.dirty = true;
    render();
    return;
  }

  if (action === 'task-continuity') {
    const tid = el.dataset.task;
    if (!el.value) delete state.config.tasks[tid].continuity;
    else state.config.tasks[tid].continuity = el.value;
    state.continuityEditTask = null;
    state.dirty = true;
    render();
    return;
  }

  if (action === 'task-interval') {
    state.config.tasks[el.dataset.task].intervalSec = Math.max(60, Number(el.value) || 300);
    state.dirty = true;
    render();
    return;
  }

  if (action === 'set-ttl') {
    const n = Number(el.value);
    state.config.compactCacheTtlSec = Number.isFinite(n) && n >= 0 ? n : 300;
    state.dirty = true;
    render();
    return;
  }

  if (el.dataset.draftField && state.editingAgent) {
    const f = el.dataset.draftField;
    if (f === '__claudeAuthMode') {
      state.editingAgent.claudeAuthMode = el.value;
      render();
      return;
    }
    if (f === 'backend') {
      const nextBackend = el.value;
      const defaultCodexModel = state.env?.codex?.models?.[0] || 'gpt-5.3-codex';
      state.editingAgent.draft =
        nextBackend === 'antigravity'
          ? { backend: 'antigravity', model: NATIVE_MODEL_PRESETS[0] }
          : nextBackend === 'codex'
            ? {
                backend: 'codex',
                model: defaultCodexModel,
                effort: 'high',
                sandbox: 'workspace-write',
                approvalPolicy: 'never',
                trust: true,
                skipGitRepoCheck: true,
                subagents: false,
                disableMcp: true,
                idleTimeoutSec: 600,
              }
            : nextBackend === 'agy'
              ? {
                  backend: 'agy',
                  modelProvider: 'gemini',
                  model: 'gemini-2.5-flash',
                  registerCustomModel: true,
                  effort: 'high',
                  apiKey: '',
                  baseUrl: '',
                  toolPermission: 'always-proceed',
                  allowNonWorkspaceAccess: true,
                  dangerouslySkipPermissions: true,
                  idleTimeoutSec: 600,
                }
              : {
                  backend: 'claude',
                  model: 'sonnet',
                  effort: 'high',
                  sandbox: 'workspace-write',
                  apiKey: '',
                  baseUrl: '',
                  dangerouslySkipPermissions: true,
                  disableMcp: false,
                  idleTimeoutSec: 600,
                };
      state.editingAgent.claudeAuthMode = 'native';
      render();
    } else if (f === 'extends') {
      if (el.value) {
        state.editingAgent.draft = {
          extends: el.value,
          model: state.editingAgent.draft.model || '',
        };
      } else {
        const eff = resolveAgentEffective(state.editingAgent.draftId || '__draft__', {
          ...state.config.agents,
          [state.editingAgent.draftId || '__draft__']: state.editingAgent.draft,
        });
        delete eff.extends;
        state.editingAgent.draft = eff;
      }
      render();
    } else if (f !== '__id') {
      state.editingAgent.draft[f] = el.value;
      render();
    }
    return;
  }

  if (el.dataset.draftBool && state.editingAgent) {
    state.editingAgent.draft[el.dataset.draftBool] = el.checked;
    render();
  }
});

document.addEventListener('input', (e) => {
  const el = e.target;
  if (!el.dataset.draftField || !state.editingAgent) return;
  const f = el.dataset.draftField;
  if (f === '__id') {
    state.editingAgent.draftId = el.value;
  } else if (['model', 'apiKey', 'authToken', 'baseUrl', 'idleTimeoutSec'].includes(f)) {
    state.editingAgent.draft[f] = el.value;
  } else {
    return;
  }
  const issues = getAgentValidationIssues(
    state.editingAgent.draftId,
    state.editingAgent.draft,
    state.editingAgent.originalId
  );
  const submitBtn = document.querySelector('[data-action="commit-agent"]');
  if (submitBtn) submitBtn.disabled = issues.length > 0;
  let box = document.querySelector('.issue-box');
  const drawerBody = document.querySelector('.drawer-body');
  if (issues.length > 0) {
    const html = issues.map((m) => `<div>• ${escapeHtml(m)}</div>`).join('');
    if (!box && drawerBody) {
      box = document.createElement('div');
      box.className = 'issue-box';
      drawerBody.appendChild(box);
    }
    if (box) box.innerHTML = html;
  } else if (box) {
    box.remove();
  }
});

async function boot() {
  render();
  try {
    mcpApp = new App({ name: 'Hybrid Swarm Config', version: '0.3.5' }, {});
    let initialLoaded = false;
    mcpApp.ontoolresult = () => {
      if (state.mcpConnected && initialLoaded && !state.dirty) {
        fetchLiveState();
      }
    };
    mcpApp.onhostcontextchanged = (ctx) => {
      if (ctx?.theme) applyDocumentTheme(ctx.theme);
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };
    await mcpApp.connect();
    state.mcpConnected = true;
    const ctx = mcpApp.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    await fetchLiveState();
    initialLoaded = true;
  } catch {
    state.mcpConnected = false;
    state.loading = false;
    render();
  }
}

boot();
