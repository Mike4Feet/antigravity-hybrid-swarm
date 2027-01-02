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

const AGENT_GROUPS = [
  { id: 'antigravity', label: 'Antigravity 桌面原生', accent: '#818cf8' },
  { id: 'codex', label: 'Codex CLI', accent: '#34d399' },
  { id: 'agy', label: 'Antigravity CLI (agy)', accent: '#38bdf8' },
  { id: 'claude', label: 'Claude Code CLI', accent: '#fb923c' },
];

const WORKFLOW_CATEGORIES = [
  {
    id: 'plan',
    label: '方案编写',
    tag: '#plan',
    accent: 'var(--phase-design)',
    desc: '聚焦需求分析、架构方案与可选的独立方案评审/测试清单，不修改仓库生产代码。',
  },
  {
    id: 'dev',
    label: '功能开发',
    tag: '#dev',
    accent: 'var(--phase-dev)',
    desc: '新功能实现、模块扩展或重构，按体量裁剪前置设计与测试/评审最大轮次。',
  },
  {
    id: 'fix',
    label: 'BUG 修复',
    tag: '#fix',
    accent: 'var(--phase-verify)',
    desc: '缺陷定位与定向修复，支持失败按需定位或前置必跑 bug_triage 根因排查。',
  },
];

const WORKFLOW_TIER_META = {
  s: { short: 'S', label: '小型 (S)', cls: 'tier-s' },
  m: { short: 'M', label: '中型 (M)', cls: 'tier-m' },
  l: { short: 'L', label: '大型 (L)', cls: 'tier-l' },
  custom: { short: '自定义', label: '自定义', cls: 'tier-custom' },
};

const WORKFLOW_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_WORKFLOW_IDS = new Set(['plan', 'dev', 'fix', 'auto', 'a']);
const VALID_WORKFLOW_CATEGORY_SET = new Set(['plan', 'dev', 'fix']);
const VALID_WORKFLOW_TIER_SET = new Set(['s', 'm', 'l', 'custom']);
const VALID_BUG_TRIAGE_SET = new Set(['off', 'on_demand', 'always']);
const PRESET_LIMIT_OPTIONS = [1, 2, 3, 4, 5, 8, 10];

const DEFAULT_WORKFLOWS = {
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
};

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

const READONLY_STAGE_TASKS = new Set(['plan_review', 'bug_triage', 'code_review']);
const DESIGN_DOC_TASKS = new Set(['design_plan', 'plan_refine', 'test_design']);
const WRITE_STAGE_TASKS = new Set(['implement', 'test_regression', 'fix_test_failure', 'fix_review_defect']);

const HELP_COPY = {
  env: {
    title: '本机环境探测',
    body: '打开面板时自动探测本机 CLI 版本、Codex 模型缓存及环境变量；不可用组合会在下拉框中自动置灰拦截。',
  },
  continuity: {
    title: '全局续接策略',
    body: '仅在同链路多轮 <code>resume</code>（如修复测试/评审缺陷）时生效；新开任务或分批 <code>implement</code> 默认独立会话。桌面发起 <code>/swarm</code> 时顶部选中的模型自动担任 Coordinator。',
  },
  ttl: {
    title: '热缓存 TTL（秒）',
    body: '同 CLI + 同模型且距上轮结束 ≤ TTL 时，Prompt Cache 仍然有效，直接原生 <code>resume</code> 省时省费。',
  },
  min_tokens: {
    title: '最小压缩阈值（tokens）',
    body: '缓存已过期（> TTL）但上一轮真实单次上下文 < 阈值时，直接原生 <code>resume</code> 不做无谓压缩；达到阈值或无法测得时再走 <code>context_compact</code>。设为 <code>0</code> 表示超时即压缩。',
  },
  native_lock: {
    title: '原生单选限制',
    body: '桌面原生会话由 Antigravity 控制面调度，不经过 <code>swarm-worker.mjs</code> 进程，因此不可与外部 CLI 混排在多 Agent 容灾链中。',
  },
  monitor_lock: {
    title: 'monitor 仅限原生',
    body: '定时巡检必须使用桌面内置的 <code>schedule</code> 定时器与 <code>swarm(action="status")</code> 消息板工具，外部 CLI 无此能力。',
  },
  compactor_readonly: {
    title: '内置只读压缩器',
    body: '<code>context_compact</code> 在 <code>swarm-worker.mjs</code> 子进程内同步执行，仅支持外部 CLI，且内部硬编码只读与零工具执行。',
  },
  readonly_lock: {
    title: '纯审查/排查只读锁定',
    body: '方案评审、BUG 定位与 Code Review 锁定 <code>read-only</code> 沙箱，防止误改代码；报告内容仍完整输出到 <code>last_message.txt</code>，不受长度限制。',
  },
  agy_readonly: {
    title: 'agy 无头只读说明',
    body: 'Antigravity CLI (<code>agy</code>) 无头模式不支持 <code>sandbox</code> 参数，只读阶段依赖提示词约束不改仓库。',
  },
  agy_headless: {
    title: 'agy 无头模式',
    body: 'Antigravity CLI (<code>agy</code>) 通过 <code>stream-json</code> 无头运行，不使用 <code>sandbox</code> 字段。',
  },
  sandbox_field: {
    title: '沙箱模式（Sandbox）',
    body: '<code>read-only</code> 不改仓库（方案/清单直接输出到回复）；<code>workspace-write</code> 允许写当前 Worktree（写入角色禁用 <code>read-only</code>）；<code>danger-full-access</code> 完全放开。',
  },
  extends_field: {
    title: '复用父槽位配置 (extends)',
    body: '可选：继承同后端另一个槽位的 API Key、Base URL 与默认参数，仅需单独填写新的模型名（model）。',
  },
  idle_timeout: {
    title: '静默超时（秒）',
    body: '子进程持续无任何 stdout/stderr 输出超过该秒数时，Watchdog 会强制终止并报错（设为 <code>0</code> 关闭）。',
  },
  codex_disable_mcp: {
    title: '禁用插件与全局 MCP',
    body: '推荐开启：自动屏蔽 <code>node_repl</code> 等全局插件与 MCP，强制走高速原生补丁编辑（单次 CLI 调试可用 <code>--enable-mcp</code> 恢复）。',
  },
  codex_subagents: {
    title: '允许 Codex 内部子代理',
    body: '推荐关闭：由 Hybrid Swarm 统一编排阶段、上下文和成本，避免 Codex 内部再递归开子任务。',
  },
  agy_api_key: {
    title: 'agy API Key',
    body: '可选：留空时自动读取环境变量 <code>SWARM_AGY_API_KEY</code> 或 <code>GEMINI_API_KEY</code>；保存后仅写入本地 <code>profiles.json</code>。',
  },
  agy_base_url: {
    title: 'agy Base URL',
    body: '可选：第三方兼容中转地址（末尾无需加 <code>/v1beta</code>）；留空使用官方 Gemini API。',
  },
  claude_auth_key: {
    title: 'Claude 鉴权密钥',
    body: '留空时将尝试继承父槽位或读取环境变量 <code>SWARM_CLAUDE_*</code> / <code>ANTHROPIC_*</code>。',
  },
  claude_base_url: {
    title: 'Claude Base URL',
    body: '可选：第三方兼容中转端点地址；留空使用官方 Anthropic API。',
  },
  claude_skip_perms: {
    title: '无头自动放行写权限',
    body: '仅在开发/测试/修复等写入任务生效；只读评审任务仍自动锁定 <code>plan</code> 模式并禁用写工具。',
  },
  claude_disable_mcp: {
    title: '禁用外部 MCP',
    body: '透传 <code>--strict-mcp-config</code>，加速无头启动并避免误触无关 MCP 工具。',
  },
  wf_tags: {
    title: '四级短标签与动态升降档',
    body: '① 不带标签：自动识别大类与档位，执行中可动态升降档；<br/>② <code>#plan</code> / <code>#dev</code> / <code>#fix</code>（或 <code>-a</code>）：锁大类，自动选档并允许动态升降档；<br/>③ <code>#fix-s-a</code>（<code>#&lt;id&gt;-a</code>）：按指定档位起跑，发现体量不符时可动态升降档；<br/>④ <code>#fix-s</code>（<code>#&lt;id&gt;</code>）：全程严格锁定该档位，绝不擅自越界。',
  },
  wf_limits: {
    title: '轮次上限（×N vs ∞）与编译绿灯底线',
    body: '<code>∞</code> 表示循环修复/评审直到无缺陷；<code>×N</code> 表示该环节最多执行 N 轮。达到 <code>×N</code> 上限时不做主观熔断：只要生产代码<strong>编译/静态检查通过（<code>exit 0</code>）</strong>即合并收尾并如实汇报残余未过项；仅当代码无法编译通过时才阻断合并。',
  },
  wf_triage: {
    title: 'BUG 根因定位模式 (bug_triage)',
    body: '<code>关</code>：不启动独立定位；<code>失败按需</code>：测试回归连续失败或报错复杂时才拉起定位；<code>前置必跑</code>：开局先做只读根因排查，再进入方案或开发。',
  },
};

function helpDot(helpKey, custom = null) {
  if (custom) {
    return `<button type="button" class="help-dot" data-action="toggle-help" data-help-title="${escapeHtml(custom.title)}" data-help-body="${escapeHtml(custom.body)}" aria-label="查看说明">?</button>`;
  }
  return `<button type="button" class="help-dot" data-action="toggle-help" data-help-key="${escapeHtml(helpKey)}" aria-label="查看说明">?</button>`;
}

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
  compactMinTokens: 40000,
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
    test_design: { agents: ['neon'], phase: 'design', sandbox: 'read-only', description: '输出最小变更测试清单' },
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
  workflows: structuredClone(DEFAULT_WORKFLOWS),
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
  editingWorkflow: null, // { originalId, draftId, draft }
  addingBackupTask: null,
  activePopover: null, // { key, title, body, anchorEl }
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

  errors.push(...getWorkflowsConfigErrors(state.config.workflows));
  return errors;
}

function normalizeBugTriageUi(val) {
  if (val === undefined || val === false) return 'off';
  if (val === true) return 'always';
  return typeof val === 'string' ? val.trim().toLowerCase() : '';
}

function validateWorkflowIdUi(wfId) {
  const id = String(wfId ?? '').trim();
  if (!id) {
    return '请填写工作流 ID（如 fix-s、dev-hotfix）';
  }
  if (id.length < 2 || id.length > 32 || !WORKFLOW_ID_RE.test(id)) {
    return `工作流 ID "${id}" 仅支持 2-32 位小写字母、数字和单连字符（如 fix-s、dev-hotfix）`;
  }
  if (RESERVED_WORKFLOW_IDS.has(id)) {
    return `工作流 ID "${id}" 为系统保留大类/关键字（plan / dev / fix / auto / a）`;
  }
  if (id.endsWith('-a') || id.endsWith('-auto')) {
    return `工作流 ID "${id}" 不能以 "-a" 或 "-auto" 结尾（该后缀专用于动态升降档标签 #<id>-a）`;
  }
  return null;
}

function parseWorkflowLimitInput(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === 'inf') return null;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (Number.isInteger(n) && n >= 1 && n <= 99) return n;
  return NaN;
}

function normalizeWorkflowUiEntry(raw = {}) {
  const stages = raw?.stages && typeof raw.stages === 'object' && !Array.isArray(raw.stages) ? raw.stages : {};
  const limits = raw?.limits && typeof raw.limits === 'object' && !Array.isArray(raw.limits) ? raw.limits : {};
  const bt = normalizeBugTriageUi(stages.bugTriage);
  const designPlan = Boolean(stages.designPlan);
  const implement = Boolean(stages.implement);
  const normLimit = (v) => {
    const parsed = parseWorkflowLimitInput(v);
    return Number.isNaN(parsed) ? v : parsed;
  };
  return {
    label: typeof raw?.label === 'string' ? raw.label.trim() : '',
    category: VALID_WORKFLOW_CATEGORY_SET.has(String(raw?.category || '').toLowerCase())
      ? String(raw.category).toLowerCase()
      : 'dev',
    tier: VALID_WORKFLOW_TIER_SET.has(String(raw?.tier || '').toLowerCase())
      ? String(raw.tier).toLowerCase()
      : 'custom',
    enabled: raw?.enabled !== false,
    when: typeof raw?.when === 'string' ? raw.when.trim() : '',
    stages: {
      bugTriage: VALID_BUG_TRIAGE_SET.has(bt) ? bt : 'off',
      designPlan,
      planReview: designPlan ? Boolean(stages.planReview) : false,
      testDesign: Boolean(stages.testDesign),
      implement,
      testRegression: implement ? Boolean(stages.testRegression) : false,
      codeReview: implement ? Boolean(stages.codeReview) : false,
      monitor: Boolean(stages.monitor),
    },
    limits: {
      planReview: normLimit(limits.planReview),
      testRegression: normLimit(limits.testRegression),
      codeReview: normLimit(limits.codeReview),
    },
  };
}

function getWorkflowsMap(cfg) {
  const raw = cfg?.workflows;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function ensureConfigWorkflows(cfg) {
  if (!cfg || typeof cfg !== 'object') return;
  if (cfg.workflows === undefined) {
    cfg.workflows = structuredClone(DEFAULT_WORKFLOWS);
  }
}

function getSingleWorkflowErrors(wfId, wf, { checkId = true } = {}) {
  const errs = [];
  if (checkId) {
    const idErr = validateWorkflowIdUi(wfId);
    if (idErr) errs.push(idErr);
  }
  if (!wf || typeof wf !== 'object' || Array.isArray(wf)) {
    errs.push(`工作流 "${wfId}" 配置必须是对象`);
    return errs;
  }
  if (typeof wf.label !== 'string' || !wf.label.trim()) {
    errs.push(`工作流 "${wfId}" 缺少名称`);
  }
  const cat = typeof wf.category === 'string' ? wf.category.trim().toLowerCase() : '';
  if (!VALID_WORKFLOW_CATEGORY_SET.has(cat)) {
    errs.push(`工作流 "${wfId}" 的所属大类无效（应为 plan / dev / fix）`);
  }
  if (wf.tier !== undefined && !VALID_WORKFLOW_TIER_SET.has(String(wf.tier).trim().toLowerCase())) {
    errs.push(`工作流 "${wfId}" 的档位标识无效（应为 s / m / l / custom）`);
  }
  if (!wf.stages || typeof wf.stages !== 'object' || Array.isArray(wf.stages)) {
    errs.push(`工作流 "${wfId}" 缺少 stages 阶段配置`);
    return errs;
  }
  const btMode = normalizeBugTriageUi(wf.stages.bugTriage);
  if (!VALID_BUG_TRIAGE_SET.has(btMode)) {
    errs.push(`工作流 "${wfId}" 的定位模式无效（应为 off / on_demand / always）`);
  }
  const hasDesign = wf.stages.designPlan === true;
  const hasImpl = wf.stages.implement === true;
  if (!hasDesign && !hasImpl && btMode !== 'always') {
    errs.push(`工作流 "${wfId}" 至少需开启「方案」、「开发」或「前置必跑定位」之一`);
  }
  if (wf.stages.planReview === true && !hasDesign) {
    errs.push(`工作流 "${wfId}" 开启了「方案评审」，必须同时开启「方案」阶段`);
  }
  if ((wf.stages.testRegression === true || wf.stages.codeReview === true) && !hasImpl) {
    errs.push(`工作流 "${wfId}" 开启了「测试回归」或「Code Review」，必须同时开启「开发」阶段`);
  }
  if (wf.limits !== undefined) {
    if (!wf.limits || typeof wf.limits !== 'object' || Array.isArray(wf.limits)) {
      errs.push(`工作流 "${wfId}" 的 limits 必须是对象`);
    } else {
      const limitLabels = {
        planReview: '方案评审上限',
        testRegression: '测试回归上限',
        codeReview: 'Code Review 上限',
      };
      for (const [lk, rawLim] of Object.entries(wf.limits)) {
        if (!limitLabels[lk]) {
          errs.push(`工作流 "${wfId}" 包含未知轮次字段 limits.${lk}`);
          continue;
        }
        if (rawLim === null || rawLim === undefined || rawLim === '') continue;
        const validInt = typeof rawLim === 'number' && Number.isInteger(rawLim) && rawLim >= 1 && rawLim <= 99;
        if (!validInt) {
          errs.push(`工作流 "${wfId}" 的${limitLabels[lk]}必须是 1-99 的正整数或留空（∞）`);
        }
      }
    }
  }
  return errs;
}

function getWorkflowsConfigErrors(workflows) {
  if (workflows === undefined) return [];
  if (!workflows || typeof workflows !== 'object' || Array.isArray(workflows)) {
    return ['顶层 "workflows" 必须是 JSON Object'];
  }
  const entries = Object.entries(workflows);
  if (entries.length === 0) {
    return ['至少需要保留 1 条工作流预设'];
  }
  const errs = [];
  let enabledCount = 0;
  for (const [wfId, wf] of entries) {
    errs.push(...getSingleWorkflowErrors(wfId, wf, { checkId: true }));
    if (wf && typeof wf === 'object' && wf.enabled !== false) {
      enabledCount++;
    }
  }
  if (enabledCount === 0) {
    errs.push('至少需要启用 1 条工作流');
  }
  return errs;
}

function getWorkflowDraftIssues(draftId, draft, originalId) {
  const issues = [];
  const trimmed = String(draftId ?? '').trim();
  const idErr = validateWorkflowIdUi(trimmed);
  if (idErr) {
    issues.push(idErr);
  } else if (trimmed !== originalId && state.config.workflows?.[trimmed]) {
    issues.push(`工作流 ID "${trimmed}" 已存在`);
  }
  issues.push(...getSingleWorkflowErrors(trimmed || '__draft__', draft, { checkId: false }));

  if (draft.enabled === false && originalId) {
    const otherEnabled = Object.entries(state.config.workflows || {}).filter(
      ([id, w]) => id !== originalId && w?.enabled !== false
    ).length;
    if (otherEnabled === 0) {
      issues.push('至少需要保留 1 条已启用的工作流');
    }
  }
  return issues;
}

function buildCleanProfilesJson() {
  const out = structuredClone(state.config);
  if (out.compactMinTokens === undefined) {
    out.compactMinTokens = 40000;
  }
  for (const [tid, tcfg] of Object.entries(out.tasks || {})) {
    const list = getTaskAgents(tcfg);
    tcfg.agents = list;
    delete tcfg.agent;
    delete tcfg.continuity;

    const backends = list.map((a) => getAgentBackend(a, out.agents));
    const hasSandboxBackend = backends.some((b) => BACKEND_META[b]?.supportsSandbox);

    if (tid === 'monitor') {
      delete tcfg.sandbox;
    } else if (tid === compactorTaskName()) {
      tcfg.sandbox = 'read-only';
    } else if (!hasSandboxBackend) {
      delete tcfg.sandbox;
    } else if (READONLY_STAGE_TASKS.has(tid)) {
      tcfg.sandbox = 'read-only';
    } else if (DESIGN_DOC_TASKS.has(tid) && !tcfg.sandbox) {
      tcfg.sandbox = 'read-only';
    } else if (WRITE_STAGE_TASKS.has(tid) && tcfg.sandbox === 'read-only') {
      tcfg.sandbox = 'workspace-write';
    }
  }
  if (out.workflows && typeof out.workflows === 'object' && !Array.isArray(out.workflows)) {
    const cleanWfs = {};
    for (const [wfId, wf] of Object.entries(out.workflows)) {
      cleanWfs[wfId] = normalizeWorkflowUiEntry(wf);
    }
    out.workflows = cleanWfs;
  } else {
    out.workflows = structuredClone(DEFAULT_WORKFLOWS);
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
        <span class="env-title">本机环境 ${helpDot('env')}</span>
        ${pill(true, '原生', '就绪')}
        ${pill(e.codex?.installed, 'Codex', codexDetail)}
        ${pill(e.agy?.installed, 'agy', e.agy?.installed ? e.agy.version : '未安装')}
        ${pill(e.claude?.installed, 'Claude', e.claude?.installed ? e.claude.version : '未安装')}
      </div>
    </div>
  `;
}

function renderHeader() {
  const agentCount = Object.keys(state.config.agents || {}).length;
  const taskCount = Object.keys(state.config.tasks || {}).length;
  const wfEntries = Object.values(getWorkflowsMap(state.config));
  const wfTotal = wfEntries.length;
  const wfEnabled = wfEntries.filter((w) => w?.enabled !== false).length;
  const wfBadge = wfEnabled === wfTotal ? String(wfTotal) : `${wfEnabled}/${wfTotal}`;
  const errs = getAllConfigErrors();
  const canSave = !state.loading && !state.saving && errs.length === 0;

  return `
    <header class="topbar">
      <div class="brand">
        <div class="brand-logo" aria-hidden="true">HS</div>
        <div class="brand-row">
          <span class="brand-title">Hybrid Swarm</span>
          <span class="file-chip ${state.hasProfilesFile ? 'live' : 'new'}">
            ${state.hasProfilesFile ? 'profiles.json' : '新建配置'}
          </span>
        </div>
      </div>

      <nav class="tabs" role="tablist">
        <button class="tab-btn ${state.tab === 'tasks' ? 'active' : ''}" data-action="switch-tab" data-tab="tasks">
          角色编排 <span class="tab-count">${taskCount}</span>
        </button>
        <button class="tab-btn ${state.tab === 'agents' ? 'active' : ''}" data-action="switch-tab" data-tab="agents">
          模型池 <span class="tab-count">${agentCount}</span>
        </button>
        <button class="tab-btn ${state.tab === 'workflows' ? 'active' : ''}" data-action="switch-tab" data-tab="workflows">
          工作流 <span class="tab-count">${wfBadge}</span>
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
  const minTokens = state.config.compactMinTokens ?? 40000;
  const compName = compactorTaskName();

  const continuityBar = `
    <section class="continuity-bar">
      <div class="continuity-left">
        <span class="field-label">续接策略 ${helpDot('continuity')}</span>
        <div class="seg-group">
          ${[
            ['auto', '自动 (auto)'],
            ['compact', '始终压缩'],
            ['resume', '原会话续接'],
          ]
            .map(
              ([val, lbl]) =>
                `<button class="seg-btn ${continuity === val ? 'active' : ''}" data-action="set-continuity" data-value="${val}">${lbl}</button>`
            )
            .join('')}
        </div>
        ${
          continuity === 'auto'
            ? `<label class="inline-num">
                <span>热缓存</span>
                <input type="number" min="0" max="3600" step="30" value="${escapeHtml(ttl)}" data-action="set-ttl" />
                <span>秒</span>
                ${helpDot('ttl')}
              </label>
              <label class="inline-num">
                <span>压缩阈值</span>
                <input type="number" class="num-wide" min="0" max="1000000" step="5000" value="${escapeHtml(minTokens)}" data-action="set-min-tokens" />
                <span>tokens</span>
                ${helpDot('min_tokens')}
              </label>`
            : ''
        }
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
            <span class="rule-lock-badge">
              🔒 原生专属 ${helpDot('monitor_lock')}
            </span>
          `;
        } else if (!primaryIsExternal) {
          failoverControlHtml = `
            <span class="rule-lock-badge">
              🔒 单选 ${helpDot('native_lock')}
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
              ${remainingExternal.length === 0 ? 'disabled title="已无更多可选的外部 CLI 槽位"' : 'title="添加外部 CLI 容灾备用"'}
            >
              + 容灾备用
            </button>
          `;
        }

        // Right-side task options: clean, compact, zero redundant controls
        const optsParts = [];
        if (isMonitor) {
          optsParts.push(`
            <label class="mini-field">
              <span>间隔</span>
              <div class="input-suffix">
                <input type="number" min="60" max="1800" step="30" value="${escapeHtml(tcfg.intervalSec ?? 300)}" data-action="task-interval" data-task="${escapeHtml(taskId)}" />
                <span>s</span>
              </div>
            </label>
          `);
        } else if (isCompactor) {
          optsParts.push(`<span class="status-badge">只读 ${helpDot('compactor_readonly')}</span>`);
        } else if (!primaryIsExternal) {
          optsParts.push('<span class="muted-note">桌面原生</span>');
        } else if (!hasSandboxBackend) {
          optsParts.push(
            allAgy && isReadonlyStage
              ? `<span class="status-badge warn">agy 只读 ${helpDot('agy_readonly')}</span>`
              : `<span class="status-badge">agy 无头 ${helpDot('agy_headless')}</span>`
          );
        } else if (isReadonlyStage) {
          optsParts.push(`<span class="status-badge lock">🔒 read-only ${helpDot('readonly_lock')}</span>`);
        } else {
          const defaultSb = DESIGN_DOC_TASKS.has(taskId) ? 'read-only' : primaryEff?.sandbox || 'workspace-write';
          const curSb = tcfg.sandbox || defaultSb;
          optsParts.push(`
            <label class="mini-field">
              <span>沙箱</span>
              <select class="select-mini" data-action="task-sandbox" data-task="${escapeHtml(taskId)}">
                <option value="read-only" ${curSb === 'read-only' ? 'selected' : ''} ${isWriteStage ? 'disabled' : ''}>read-only${isWriteStage ? '（禁用）' : ''}</option>
                <option value="workspace-write" ${curSb === 'workspace-write' ? 'selected' : ''}>workspace-write</option>
                <option value="danger-full-access" ${curSb === 'danger-full-access' ? 'selected' : ''}>full-access</option>
              </select>
              ${helpDot('sandbox_field')}
            </label>
          `);
        }

        const ruleBadges = [];
        if (isCompactor) ruleBadges.push('<span class="rule-pill ext">外部 CLI</span>');
        const taskHelpBtn = tcfg.description
          ? helpDot('', {
              title: `${TASK_TITLES[taskId] || taskId} (${taskId})`,
              body: escapeHtml(tcfg.description),
            })
          : '';

        return `
          <div class="task-row">
            <div class="task-info">
              <div class="task-title-line">
                <span class="task-name">${escapeHtml(TASK_TITLES[taskId] || taskId)}</span>
                <code class="task-id">${escapeHtml(taskId)}</code>
                ${ruleBadges.join('')}
                ${taskHelpBtn}
              </div>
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

function renderAgentCard(id, raw, cachedCodexSet) {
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
            <span class="tag ${meta.tagClass}">${escapeHtml(meta.short)}</span>
          </div>
          <div class="agent-model">${escapeHtml(eff?.model || '(未填写模型)')}</div>
        </div>
      </div>
      ${pills.length > 0 ? `<div class="attr-row">${pills.join('')}</div>` : ''}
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
}

function renderAgentsTab() {
  const filters = [
    ['all', '全部'],
    ['antigravity', 'Antigravity 原生'],
    ['codex', 'Codex CLI'],
    ['agy', 'Antigravity CLI (agy)'],
    ['claude', 'Claude Code CLI'],
  ];

  const allEntries = Object.entries(state.config.agents || {});
  const cachedCodexSet = new Set(state.env?.codex?.models || []);
  const knownGroupIds = new Set(AGENT_GROUPS.map((g) => g.id));

  const sections = [];
  for (const grp of AGENT_GROUPS) {
    if (state.backendFilter !== 'all' && state.backendFilter !== grp.id) continue;
    const grpEntries = allEntries.filter(([id]) => getAgentBackend(id) === grp.id);
    if (grpEntries.length === 0) continue;
    const meta = BACKEND_META[grp.id];
    const cardsHtml = grpEntries.map(([id, raw]) => renderAgentCard(id, raw, cachedCodexSet)).join('');
    sections.push(`
      <section class="phase-section">
        <div class="phase-header">
          <span class="phase-bar" style="background:${grp.accent}"></span>
          <h3>${escapeHtml(grp.label)}</h3>
          ${meta ? helpDot('', { title: meta.label, body: escapeHtml(meta.desc) }) : ''}
          <span class="phase-count">${grpEntries.length} 个槽位</span>
          <button class="btn-ghost-sm" data-action="new-agent-backend" data-backend="${escapeHtml(grp.id)}">+ 新增</button>
        </div>
        <div class="agent-group-body">
          <div class="agent-grid">${cardsHtml}</div>
        </div>
      </section>
    `);
  }

  if (state.backendFilter === 'all') {
    const otherEntries = allEntries.filter(([id]) => !knownGroupIds.has(getAgentBackend(id)));
    if (otherEntries.length > 0) {
      const cardsHtml = otherEntries.map(([id, raw]) => renderAgentCard(id, raw, cachedCodexSet)).join('');
      sections.push(`
        <section class="phase-section">
          <div class="phase-header">
            <span class="phase-bar" style="background:var(--phase-ops)"></span>
            <h3>其他后端</h3>
            <span class="phase-count">${otherEntries.length} 个槽位</span>
          </div>
          <div class="agent-group-body">
            <div class="agent-grid">${cardsHtml}</div>
          </div>
        </section>
      `);
    }
  }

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
    <div class="phases-wrap">
      ${sections.join('') || '<div class="empty-state">当前筛选下没有 Agent 槽位，点击右上角「+ 新增 Agent 槽位」创建。</div>'}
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
          <h3>${isNew ? '新增 Agent 槽位' : `编辑槽位 · ${escapeHtml(originalId)}`}</h3>
          <button class="icon-btn" data-action="close-drawer" aria-label="关闭">✕</button>
        </div>

        <div class="drawer-body">
          <div class="form-grid">
            <label class="form-field">
              <span>槽位 ID *</span>
              <input type="text" value="${escapeHtml(draftId)}" placeholder="例如 astra / carbon" data-draft-field="__id" />
            </label>

            <label class="form-field">
              <span class="label-with-help">执行后端 * ${helpDot('', { title: meta.label, body: escapeHtml(meta.desc) })}</span>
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
                    <span class="label-with-help">复用配置 (extends) ${helpDot('extends_field')}</span>
                    <select data-draft-field="extends">
                      <option value="">不复用（独立配置）</option>
                      ${parentCandidates
                        .map(
                          ([pid]) =>
                            `<option value="${escapeHtml(pid)}" ${draft.extends === pid ? 'selected' : ''}>复用 ${escapeHtml(pid)} (${escapeHtml(resolveAgentEffective(pid)?.model || '')})</option>`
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
                placeholder="${draft.extends ? `留空则继承: ${escapeHtml(eff.model || '')}` : '输入或选择模型'}"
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
                    <span class="label-with-help">静默超时 (秒) ${helpDot('idle_timeout')}</span>
                    <input type="number" min="0" max="3600" step="30" value="${escapeHtml(draft.idleTimeoutSec ?? (draft.extends ? '' : 600))}" placeholder="${draft.extends ? `继承 (${eff.idleTimeoutSec || 600}s)` : '600'}" data-draft-field="idleTimeoutSec" />
                  </label>`
                : ''
            }

            ${
              backend === 'codex'
                ? `<label class="form-field full">
                    <span class="label-with-help">默认沙箱 ${helpDot('sandbox_field')}</span>
                    <select data-draft-field="sandbox">
                      <option value="workspace-write" ${(eff.sandbox || 'workspace-write') === 'workspace-write' ? 'selected' : ''}>workspace-write（推荐）</option>
                      <option value="read-only" ${eff.sandbox === 'read-only' ? 'selected' : ''}>read-only（只读）</option>
                      <option value="danger-full-access" ${eff.sandbox === 'danger-full-access' ? 'selected' : ''}>danger-full-access（放开）</option>
                    </select>
                  </label>
                  <div class="toggle-list full">
                    <label class="toggle-row">
                      <input type="checkbox" ${eff.disableMcp === true ? 'checked' : ''} data-draft-bool="disableMcp" />
                      <span class="toggle-label">禁用插件与全局 MCP</span>
                      ${helpDot('codex_disable_mcp')}
                    </label>
                    <label class="toggle-row">
                      <input type="checkbox" ${eff.subagents === true ? 'checked' : ''} data-draft-bool="subagents" />
                      <span class="toggle-label">允许 Codex 内部子代理</span>
                      ${helpDot('codex_subagents')}
                    </label>
                  </div>`
                : ''
            }

            ${
              backend === 'agy'
                ? `<label class="form-field full">
                    <span class="label-with-help">API Key ${helpDot('agy_api_key')}</span>
                    <div class="key-input-wrap">
                      <input
                        type="${showKey ? 'text' : 'password'}"
                        value="${escapeHtml(draft.apiKey ?? '')}"
                        placeholder="${draft.extends && eff.apiKey ? '已继承父槽位密钥' : state.env?.envVars?.agyKeyEnv ? `已检测到 ${state.env.envVars.agyKeyEnv}` : '填入 API Key（可留空）'}"
                        data-draft-field="apiKey"
                      />
                      <button type="button" class="btn-ghost-sm" data-action="toggle-show-key">${showKey ? '隐藏' : '显示'}</button>
                    </div>
                  </label>
                  <label class="form-field full">
                    <span class="label-with-help">Base URL ${helpDot('agy_base_url')}</span>
                    <input
                      type="text"
                      value="${escapeHtml(draft.baseUrl ?? '')}"
                      placeholder="https://gateway.example.com（可选）"
                      data-draft-field="baseUrl"
                    />
                  </label>
                  ${
                    !hasAgyKeyEffective(eff)
                      ? `<div class="warn-box full">未检测到 API Key 或 <code>SWARM_AGY_API_KEY</code>，设为任务主节点前需补齐。</div>`
                      : ''
                  }`
                : ''
            }

            ${
              backend === 'claude'
                ? `<label class="form-field full">
                    <span>鉴权方式</span>
                    <select data-draft-field="__claudeAuthMode">
                      <option value="native" ${claudeAuthMode === 'native' ? 'selected' : ''}>原生 claude auth 登录</option>
                      <option value="apikey" ${claudeAuthMode === 'apikey' ? 'selected' : ''}>Anthropic API Key</option>
                      <option value="bearer" ${claudeAuthMode === 'bearer' ? 'selected' : ''}>Bearer Token 中转</option>
                    </select>
                  </label>
                  ${
                    claudeAuthMode !== 'native'
                      ? `<label class="form-field full">
                          <span class="label-with-help">${claudeAuthMode === 'bearer' ? 'Bearer Token' : 'API Key'} ${helpDot('claude_auth_key')}</span>
                          <div class="key-input-wrap">
                            <input
                              type="${showKey ? 'text' : 'password'}"
                              value="${escapeHtml(claudeAuthMode === 'bearer' ? draft.authToken ?? '' : draft.apiKey ?? '')}"
                              placeholder="${draft.extends ? '留空继承父槽位密钥' : '留空读取环境变量'}"
                              data-draft-field="${claudeAuthMode === 'bearer' ? 'authToken' : 'apiKey'}"
                            />
                            <button type="button" class="btn-ghost-sm" data-action="toggle-show-key">${showKey ? '隐藏' : '显示'}</button>
                          </div>
                        </label>
                        <label class="form-field full">
                          <span class="label-with-help">Base URL ${helpDot('claude_base_url')}</span>
                          <input type="text" value="${escapeHtml(draft.baseUrl ?? '')}" placeholder="留空使用官方 API" data-draft-field="baseUrl" />
                        </label>`
                      : ''
                  }
                  <div class="toggle-list full">
                    <label class="toggle-row">
                      <input type="checkbox" ${Boolean(eff.dangerouslySkipPermissions || eff.dangerouslyBypass) ? 'checked' : ''} data-draft-bool="dangerouslySkipPermissions" />
                      <span class="toggle-label">无头自动放行写权限</span>
                      ${helpDot('claude_skip_perms')}
                    </label>
                    <label class="toggle-row">
                      <input type="checkbox" ${eff.disableMcp === true ? 'checked' : ''} data-draft-bool="disableMcp" />
                      <span class="toggle-label">禁用外部 MCP</span>
                      ${helpDot('claude_disable_mcp')}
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

function renderLimitSelect(wfId, limitKey, currentVal, ariaLabel) {
  const isInf = currentVal === null || currentVal === undefined || currentVal === '';
  const numVal = !isInf && Number.isInteger(Number(currentVal)) ? Number(currentVal) : null;
  const opts = [...PRESET_LIMIT_OPTIONS];
  if (numVal !== null && !opts.includes(numVal)) {
    opts.push(numVal);
    opts.sort((a, b) => a - b);
  }
  return `
    <select
      class="wf-limit-select"
      data-action="wf-set-limit"
      data-wf="${escapeHtml(wfId)}"
      data-limit="${escapeHtml(limitKey)}"
      aria-label="${escapeHtml(ariaLabel)}"
      title="最大轮次：∞ 为直到无缺陷；×N 达上限后只要编译通过 (exit 0) 即放行收尾"
    >
      <option value="inf" ${isInf ? 'selected' : ''}>∞</option>
      ${opts.map((n) => `<option value="${n}" ${numVal === n ? 'selected' : ''}>×${n}</option>`).join('')}
    </select>
  `;
}

function renderWorkflowRow(wfId, rawWf, enabledCountTotal) {
  const wf = normalizeWorkflowUiEntry(rawWf);
  const s = wf.stages;
  const lim = wf.limits;
  const tierMeta = WORKFLOW_TIER_META[wf.tier] || WORKFLOW_TIER_META.custom;
  const isLastEnabled = wf.enabled && enabledCountTotal <= 1;

  const stageToggle = (stageKey, label, active, { disabled = false, disabledTip = '', limitKey = '' } = {}) => {
    const tip = disabled ? disabledTip : active ? `点击关闭「${label}」阶段` : `点击开启「${label}」阶段`;
    return `
      <span class="wf-stage-chip ${active ? 'on' : 'off'} ${disabled ? 'locked' : ''}">
        <button
          type="button"
          class="wf-stage-btn"
          data-action="wf-toggle-stage"
          data-wf="${escapeHtml(wfId)}"
          data-stage="${escapeHtml(stageKey)}"
          ${disabled ? 'disabled' : ''}
          title="${escapeHtml(tip)}"
        >
          <span class="wf-stage-dot"></span>
          <span>${escapeHtml(label)}</span>
        </button>
        ${active && limitKey ? renderLimitSelect(wfId, limitKey, lim[limitKey], `${label}最大轮次`) : ''}
      </span>
    `;
  };

  const btMode = s.bugTriage;
  const btCls = btMode === 'always' ? 'on' : btMode === 'on_demand' ? 'cond' : 'off';

  return `
    <div class="wf-row ${wf.enabled ? '' : 'is-disabled'}">
      <div class="wf-row-head">
        <div class="wf-meta">
          <label class="wf-enable-toggle" title="${isLastEnabled ? '至少需保留 1 条已启用的工作流' : wf.enabled ? '已启用（点击停用）' : '已停用（点击启用）'}">
            <input
              type="checkbox"
              ${wf.enabled ? 'checked' : ''}
              ${isLastEnabled ? 'disabled' : ''}
              data-action="wf-toggle-enable"
              data-wf="${escapeHtml(wfId)}"
            />
          </label>
          <span class="tier-badge ${tierMeta.cls}">${escapeHtml(tierMeta.short)}</span>
          <span class="wf-name">${escapeHtml(rawWf?.label || wfId)}</span>
          <button
            type="button"
            class="wf-tag-chip"
            data-action="copy-text"
            data-text="#${escapeHtml(wfId)}"
            title="点击复制严格锁定标签 #${escapeHtml(wfId)}"
          >#${escapeHtml(wfId)}</button>
          <button
            type="button"
            class="wf-tag-chip adaptive"
            data-action="copy-text"
            data-text="#${escapeHtml(wfId)}-a"
            title="点击复制动态升降档标签 #${escapeHtml(wfId)}-a"
          >#${escapeHtml(wfId)}-a</button>
        </div>
        <div class="wf-row-actions">
          <button type="button" class="icon-btn" data-action="edit-workflow" data-wf="${escapeHtml(wfId)}">编辑</button>
        </div>
      </div>

      ${wf.when ? `<div class="wf-when">自动匹配：${escapeHtml(wf.when)}</div>` : ''}

      <div class="wf-pipeline">
        <span class="wf-stage-chip ${btCls}">
          <span class="wf-triage-label">定位</span>
          <select
            class="wf-triage-select"
            data-action="wf-bug-triage"
            data-wf="${escapeHtml(wfId)}"
            aria-label="BUG 定位模式"
          >
            <option value="off" ${btMode === 'off' ? 'selected' : ''}>关</option>
            <option value="on_demand" ${btMode === 'on_demand' ? 'selected' : ''}>按需</option>
            <option value="always" ${btMode === 'always' ? 'selected' : ''}>必跑</option>
          </select>
        </span>
        <span class="wf-arrow" aria-hidden="true">→</span>
        ${stageToggle('designPlan', '方案', s.designPlan)}
        <span class="wf-arrow" aria-hidden="true">→</span>
        ${stageToggle('planReview', '方案评审', s.planReview, {
          disabled: !s.designPlan,
          disabledTip: '需先开启「方案」阶段',
          limitKey: 'planReview',
        })}
        <span class="wf-arrow" aria-hidden="true">→</span>
        ${stageToggle('testDesign', '测试清单', s.testDesign)}
        <span class="wf-arrow" aria-hidden="true">→</span>
        ${stageToggle('implement', '开发', s.implement)}
        <span class="wf-arrow" aria-hidden="true">→</span>
        ${stageToggle('testRegression', '测试回归', s.testRegression, {
          disabled: !s.implement,
          disabledTip: '需先开启「开发」阶段',
          limitKey: 'testRegression',
        })}
        <span class="wf-arrow" aria-hidden="true">→</span>
        ${stageToggle('codeReview', 'Code Review', s.codeReview, {
          disabled: !s.implement,
          disabledTip: '需先开启「开发」阶段',
          limitKey: 'codeReview',
        })}
        <span class="wf-divider" aria-hidden="true"></span>
        ${stageToggle('monitor', '监控', s.monitor)}
      </div>
    </div>
  `;
}

function renderWorkflowsTab() {
  const workflows = getWorkflowsMap(state.config);
  const allEntries = Object.entries(workflows);
  const enabledCountTotal = allEntries.filter(([, w]) => w?.enabled !== false).length;
  const tierRank = { s: 0, m: 1, l: 2, custom: 3 };

  const guideBar = `
    <section class="wf-guide-bar">
      <div class="wf-guide-left">
        <span class="field-label">调用标签 ${helpDot('wf_tags')}</span>
        <span class="wf-guide-item"><code>无标签</code> 全自动</span>
        <span class="wf-guide-item"><code>#plan</code> <code>#dev</code> <code>#fix</code> 锁大类+自动升降档</span>
        <span class="wf-guide-item"><code>#fix-s-a</code> 指定起跑+动态升降档</span>
        <span class="wf-guide-item"><code>#fix-s</code> 严格锁定</span>
        <span class="wf-guide-sep">|</span>
        <span class="field-label">轮次与定位 ${helpDot('wf_limits')} ${helpDot('wf_triage')}</span>
      </div>
      <div class="wf-guide-actions">
        <button type="button" class="btn btn-secondary" data-action="reset-workflows" title="恢复 9 条内置默认工作流预设">恢复默认预设</button>
        <button type="button" class="btn btn-primary" data-action="new-workflow" data-category="dev">+ 新增工作流</button>
      </div>
    </section>
  `;

  const knownCats = new Set(WORKFLOW_CATEGORIES.map((c) => c.id));
  const sections = WORKFLOW_CATEGORIES.map((cat) => {
    const catEntries = allEntries
      .filter(([, w]) => String(w?.category || '').toLowerCase() === cat.id)
      .sort(([, a], [, b]) => {
        const ta = tierRank[String(a?.tier || 'custom').toLowerCase()] ?? 9;
        const tb = tierRank[String(b?.tier || 'custom').toLowerCase()] ?? 9;
        return ta - tb;
      });
    const catEnabled = catEntries.filter(([, w]) => w?.enabled !== false).length;
    const rowsHtml =
      catEntries.length > 0
        ? catEntries.map(([id, w]) => renderWorkflowRow(id, w, enabledCountTotal)).join('')
        : `<div class="wf-empty">该大类下暂无工作流，点击右上角「+ 新增档位」创建。</div>`;

    return `
      <section class="phase-section">
        <div class="phase-header">
          <span class="phase-bar" style="background:${cat.accent}"></span>
          <h3>${escapeHtml(cat.label)}</h3>
          <button
            type="button"
            class="wf-cat-tag"
            data-action="copy-text"
            data-text="${escapeHtml(cat.tag)}"
            title="点击复制大类自动选档标签 ${escapeHtml(cat.tag)}"
          >${escapeHtml(cat.tag)}</button>
          ${helpDot('', { title: `${cat.label} (${cat.tag} / ${cat.tag}-a)`, body: escapeHtml(cat.desc) })}
          <span class="phase-count">已启用 ${catEnabled} / ${catEntries.length}</span>
          <button type="button" class="btn-ghost-sm" data-action="new-workflow" data-category="${escapeHtml(cat.id)}">+ 新增档位</button>
        </div>
        <div class="wf-list">${rowsHtml}</div>
      </section>
    `;
  });

  const uncategorized = allEntries.filter(([, w]) => !knownCats.has(String(w?.category || '').toLowerCase()));
  if (uncategorized.length > 0) {
    sections.push(`
      <section class="phase-section">
        <div class="phase-header">
          <span class="phase-bar" style="background:var(--phase-ops)"></span>
          <h3>未分类工作流（待修正大类）</h3>
          <span class="phase-count">${uncategorized.length} 条</span>
        </div>
        <div class="wf-list">
          ${uncategorized.map(([id, w]) => renderWorkflowRow(id, w, enabledCountTotal)).join('')}
        </div>
      </section>
    `);
  }

  return `
    ${guideBar}
    <div class="phases-wrap">${sections.join('')}</div>
  `;
}

function renderWorkflowDrawer() {
  const ed = state.editingWorkflow;
  if (!ed) return '';
  const { originalId, draftId, draft } = ed;
  const isNew = !originalId;
  const issues = getWorkflowDraftIssues(draftId, draft, originalId);

  const allEntries = Object.entries(getWorkflowsMap(state.config));
  const remainingEnabledIfDeleted = allEntries.filter(
    ([id, w]) => id !== originalId && w?.enabled !== false
  ).length;
  const canDelete = !isNew && allEntries.length > 1 && remainingEnabledIfDeleted >= 1;
  const trimmedId = String(draftId || '').trim();
  const previewTag = trimmedId ? `#${trimmedId}` : '#<id>';

  const fmtLimVal = (v) => (v === null || v === undefined ? '' : String(v));
  const st = draft.stages || {};
  const btMode = normalizeBugTriageUi(st.bugTriage);
  const stageCheck = (key, label, disabled = false) => `
    <label class="toggle-row ${disabled ? 'is-locked' : ''}">
      <input
        type="checkbox"
        ${st[key] === true ? 'checked' : ''}
        ${disabled ? 'disabled' : ''}
        data-wf-stage="${escapeHtml(key)}"
      />
      <span class="toggle-label">${escapeHtml(label)}</span>
    </label>
  `;

  return `
    <div class="drawer-backdrop" data-action="close-drawer">
      <aside class="drawer" role="dialog" aria-label="编辑工作流" data-stop-prop="1">
        <div class="drawer-head">
          <h3>${isNew ? '新增工作流预设' : `编辑工作流 · #${escapeHtml(originalId)}`}</h3>
          <button class="icon-btn" data-action="close-drawer" aria-label="关闭">✕</button>
        </div>

        <div class="drawer-body">
          <div class="form-grid">
            <label class="form-field">
              <span>工作流 ID *</span>
              <input
                type="text"
                value="${escapeHtml(draftId)}"
                placeholder="例如 fix-hotfix / dev-proto"
                data-wf-field="__id"
              />
            </label>

            <label class="form-field">
              <span>调用短标签预览</span>
              <input
                type="text"
                value="${escapeHtml(`${previewTag}（锁定）/ ${previewTag}-a（动态）`)}"
                data-wf-preview="tag"
                disabled
              />
            </label>

            <label class="form-field">
              <span>所属大类 *</span>
              <select data-wf-field="category">
                ${WORKFLOW_CATEGORIES.map(
                  (c) => `<option value="${c.id}" ${draft.category === c.id ? 'selected' : ''}>${escapeHtml(c.label)} (${c.tag})</option>`
                ).join('')}
              </select>
            </label>

            <label class="form-field">
              <span>档位标识</span>
              <select data-wf-field="tier">
                ${Object.entries(WORKFLOW_TIER_META)
                  .map(
                    ([k, m]) => `<option value="${k}" ${draft.tier === k ? 'selected' : ''}>${escapeHtml(m.label)}</option>`
                  )
                  .join('')}
              </select>
            </label>

            <label class="form-field full">
              <span>显示名称 (label) *</span>
              <input
                type="text"
                value="${escapeHtml(draft.label ?? '')}"
                placeholder="例如 小型（紧急热修）"
                data-wf-field="label"
              />
            </label>

            <label class="form-field full">
              <span>自动匹配场景说明 (when)</span>
              <input
                type="text"
                value="${escapeHtml(draft.when ?? '')}"
                placeholder="描述不带标签或动态升降档时何时命中该档位"
                data-wf-field="when"
              />
            </label>

            <label class="form-field full">
              <span class="label-with-help">BUG 根因定位模式 (bug_triage) ${helpDot('wf_triage')}</span>
              <select data-wf-field="bugTriage">
                <option value="off" ${btMode === 'off' ? 'selected' : ''}>关（不启动独立定位）</option>
                <option value="on_demand" ${btMode === 'on_demand' ? 'selected' : ''}>失败按需（测试回归失败复杂时才拉起）</option>
                <option value="always" ${btMode === 'always' ? 'selected' : ''}>前置必跑（开局先只读排查根因）</option>
              </select>
            </label>

            <div class="form-field full">
              <span>启用阶段</span>
              <div class="wf-drawer-stages">
                ${stageCheck('designPlan', '方案 (design_plan)')}
                ${stageCheck('planReview', '方案评审 (plan_review)', !st.designPlan)}
                ${stageCheck('testDesign', '测试清单 (test_design)')}
                ${stageCheck('implement', '开发 (implement)')}
                ${stageCheck('testRegression', '测试回归 (test_regression)', !st.implement)}
                ${stageCheck('codeReview', 'Code Review', !st.implement)}
                ${stageCheck('monitor', '定时监控 (monitor)')}
              </div>
            </div>

            <label class="form-field">
              <span class="label-with-help">方案评审轮次上限 ${helpDot('wf_limits')}</span>
              <input
                type="text"
                inputmode="numeric"
                value="${escapeHtml(fmtLimVal(draft.limits?.planReview))}"
                placeholder="留空 = ∞ 无上限"
                data-wf-limit="planReview"
              />
            </label>

            <label class="form-field">
              <span class="label-with-help">测试回归轮次上限 ${helpDot('wf_limits')}</span>
              <input
                type="text"
                inputmode="numeric"
                value="${escapeHtml(fmtLimVal(draft.limits?.testRegression))}"
                placeholder="留空 = ∞ 无上限"
                data-wf-limit="testRegression"
              />
            </label>

            <label class="form-field full">
              <span class="label-with-help">Code Review 轮次上限 ${helpDot('wf_limits')}</span>
              <input
                type="text"
                inputmode="numeric"
                value="${escapeHtml(fmtLimVal(draft.limits?.codeReview))}"
                placeholder="留空 = ∞ 无上限"
                data-wf-limit="codeReview"
              />
            </label>

            <div class="toggle-list full">
              <label class="toggle-row">
                <input type="checkbox" ${draft.enabled !== false ? 'checked' : ''} data-wf-bool="enabled" />
                <span class="toggle-label">启用该工作流（停用后不参与 <code>tasks</code> 路由表与自动选档）</span>
              </label>
            </div>
          </div>

          <div class="issues-slot">
            ${
              issues.length > 0
                ? `<div class="issue-box wf-issue-box">${issues.map((msg) => `<div>• ${escapeHtml(msg)}</div>`).join('')}</div>`
                : ''
            }
          </div>
        </div>

        <div class="drawer-foot">
          ${
            !isNew
              ? `<button
                  class="btn btn-danger-ghost"
                  data-action="delete-workflow"
                  ${canDelete ? '' : 'disabled title="至少需保留 1 条已启用的工作流"'}
                >删除工作流</button>`
              : '<span></span>'
          }
          <div class="drawer-foot-right">
            <button class="btn btn-secondary" data-action="close-drawer">取消</button>
            <button class="btn btn-primary" data-action="commit-workflow" ${issues.length > 0 ? 'disabled' : ''}>
              ${isNew ? '创建工作流' : '应用更改'}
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
  const pathText = state.profilesPath || 'skills/hybrid-swarm/profiles.json';
  return `
    <div class="json-panel">
      <div class="json-head">
        <div class="json-title-row">
          <h3>profiles.json 预览</h3>
          ${helpDot('', {
            title: '本地落盘路径',
            body: `保存到 <code>${escapeHtml(pathText)}</code>；该文件已被 <code>.gitignore</code> 忽略，不会误提交。`,
          })}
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
  const cmdAuto = '/swarm 使用 hybrid-swarm：<你的需求或 Bug 描述>';
  const cmdCatAuto = '/swarm #fix <Bug 现象描述（锁大类，自动选档并动态升降档）>';
  const cmdTierAuto = '/swarm #fix-s-a <Bug 描述（以小型起跑，体量不符时自动升降档）>';
  const cmdStrict = '/swarm #dev-m <功能需求（全程严格锁定 dev-m 档位与轮次）>';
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
          ${copyCard('全自动工作流（自动判别大类 + 动态升降档）', cmdAuto, '无需记忆标签，Coordinator 按需求体量自动匹配工作流并按实况升降档。')}
          ${copyCard('锁定大类 + 自动选档升降档 (#plan / #dev / #fix)', cmdCatAuto, '明确任务性质（如修 Bug），具体走 S/M/L 交由 Coordinator 动态判断。')}
          ${copyCard('指定起跑档位 + 允许动态升降档 (#<id>-a)', cmdTierAuto, '先按指定档位起跑；若定位或开发中发现体量超预期/极小，自动升降档。')}
          ${copyCard('严格锁定工作流档位 (#<id>)', cmdStrict, '全程严格按该工作流勾选的阶段与轮次上限执行，绝不擅自增减阶段。')}
          ${copyCard('环境与配置自检 (doctor)', cmdDoctor, '检查外部 CLI、模型缓存、密钥、角色路由及工作流配置合法性。')}
          ${copyCard('查看实时分工与工作流表 (tasks)', cmdTasks, '打印当前生效的角色分工表与已启用工作流预设表。')}
          ${copyCard('查看运行中 Worker 进度 (active)', cmdActive, '0-Token 查看运行耗时、当前步骤与最近 5 行日志。')}
          ${copyCard('清理单次 Swarm 临时会话 (cleanup)', cmdCleanup, '仅删除指定 swarm_id 产生的 Codex/Claude/agy 会话与日志。')}
        </div>
      </section>

      <section class="help-card full">
        <h3>2. 工作流四级短标签与轮次上限（×N vs ∞）</h3>
        <table class="help-table">
          <thead><tr><th>调用方式</th><th>档位决策模式</th><th>执行期动态升降档</th></tr></thead>
          <tbody>
            <tr><td>不带标签</td><td>Coordinator 自动识别大类（<code>plan</code>/<code>dev</code>/<code>fix</code>）与初始档位</td><td><strong>开启</strong>（在 Step 0 初扫、定位/方案出炉后、开发反馈范围变化时评估）</td></tr>
            <tr><td><code>#plan</code> / <code>#dev</code> / <code>#fix</code>（或 <code>#fix-a</code>）</td><td>锁定对应大类，Coordinator 自动选择初始 S/M/L 档位</td><td><strong>开启</strong>（仅在该大类已启用档位内动态升降）</td></tr>
            <tr><td><code>#&lt;id&gt;-a</code>（如 <code>#fix-s-a</code>、<code>#dev-l-a</code>）</td><td>以用户指定的 <code>&lt;id&gt;</code> 作为初始起跑档位</td><td><strong>开启</strong>（发现小 Bug 变跨模块大改或疑难 Bug 实为几行小修时自动换挡，已完成阶段不重跑）</td></tr>
            <tr><td><code>#&lt;id&gt;</code>（如 <code>#fix-s</code>、<code>#dev-l</code>）</td><td>严格绑定 <code>&lt;id&gt;</code></td><td><strong>关闭</strong>（全程严格遵守该工作流开关与轮次上限）</td></tr>
          </tbody>
        </table>
        <p><strong>轮次上限与编译绿灯放行底线：</strong><code>∞</code> 代表循环评审/测试修复直到零缺陷；设置具体次数 <code>×N</code> 时，跑满 N 轮后<strong>不搞主观熔断拦截</strong>——只要生产代码<strong>编译/最小静态检查通过（<code>exit 0</code>）</strong>即正常合并收尾，并在总结中透明列出残余未通过的边缘测试项；仅当代码连编译都无法通过（<code>exit != 0</code>）时才停止合并并汇报。</p>
      </section>

      <section class="help-card">
        <h3>3. Coordinator 模型 vs 角色模型</h3>
        <p><code>profiles.json</code> 中<strong>没有单独的 coordinator 字段</strong>：你在 Antigravity 桌面版发起 <code>/swarm</code> 时，聊天输入框上方下拉框选中的模型就是 <strong>Coordinator</strong>（外部 CLI 的轻量代理壳 Worker 也会继承它）。</p>
        <ul class="help-list">
          <li><strong>省配额技巧</strong>：发起 <code>/swarm</code> 时桌面端选 <code>Hydrogen</code> 或 <code>Helium</code> 负责调度，重活交给下方角色编排的高阶模型。</li>
          <li><strong>严格按表执行</strong>：任何角色只要在「角色编排」里配置了 <code>Antigravity 原生</code> 模型且与 Coordinator 不同，Coordinator 会自动通过 <code>swarm(action="add", model=...)</code> 派生绑定该模型的专职 Worker（如 <code>architect</code> / <code>verifier</code> / <code>monitor</code>）。</li>
        </ul>
      </section>

      <section class="help-card">
        <h3>4. 编排硬约束（为什么这些选项会置灰？）</h3>
        <ul class="help-list">
          <li><strong><code>monitor</code> 仅限 Antigravity 原生</strong>：定时监控必须调用桌面内置的 <code>schedule</code> 定时器与 <code>swarm(action="status")</code> 消息板工具，外部 CLI 无此能力。</li>
          <li><strong><code>context_compact</code> 仅限外部 CLI</strong>：上下文压缩在 <code>swarm-worker.mjs</code> Node 子进程内同步执行（冷缓存续接前 / 中途容灾接力时），Node 脚本无法拉起桌面原生会话。若想用 Gemini Helium 做压缩，请配置为 <code>Antigravity CLI (agy)</code> 后端。</li>
          <li><strong>原生与外部 CLI 不可混排在同一容灾链</strong>：多 Agent 自动容灾（主节点失败自动切备节点）在 <code>swarm-worker.mjs</code> 内闭环完成，只能串联 <code>codex</code> / <code>agy</code> / <code>claude</code>；分配给原生模型的角色固定为单选。</li>
          <li><strong>读写与只读阶段防误配</strong>：纯审查/排查角色（<code>plan_review</code> / <code>bug_triage</code> / <code>code_review</code>）锁定 <code>read-only</code>（报告完整输出到 <code>last_message.txt</code>）；设计文档角色（<code>design_plan</code> / <code>plan_refine</code> / <code>test_design</code>）默认推荐 <code>read-only</code> 并允许按需切 <code>workspace-write</code>；开发/测试/修复写入角色禁止设为 <code>read-only</code>；<code>context_compact</code> 内部硬编码只读。</li>
          <li><strong>Codex 默认开启 <code>disableMcp</code></strong>：无头运行时自动屏蔽 <code>node_repl</code> 等全局插件与 MCP，强制走高速原生补丁编辑（单次 CLI 调试可用 <code>--enable-mcp</code> 临时恢复）。</li>
        </ul>
      </section>

      <section class="help-card">
        <h3>5. 沙箱（Sandbox）说明</h3>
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
        <h3>6. 续接策略（Continuity）与压缩阈值</h3>
        <p>全局续接策略只在<strong>同一链路多次 <code>resume</code></strong> 时生效（例如 <code>fix_test_failure</code> / <code>fix_review_defect</code>）；<code>design_plan</code>、<code>test_design</code> 以及 <code>implement</code> 的每个 <code>Batch 1..N</code> 默认都是全新 <code>run</code>。</p>
        <table class="help-table">
          <thead><tr><th>策略</th><th>生效规则</th></tr></thead>
          <tbody>
            <tr><td><code>auto</code>（推荐）</td><td>同 CLI + 同模型且距上轮结束 <code>≤ TTL</code>（默认 300s）直接原生 <code>resume</code>；缓存过期时，若上一轮真实上下文 <code>&lt; compactMinTokens</code>（默认 40,000 tokens）也直接原生 <code>resume</code>，否则经 <code>context_compact</code> 压缩后开干净新会话（设为 <code>0</code> 表示超时即压缩）。</td></tr>
            <tr><td><code>compact</code></td><td>每次续接都先调用 <code>context_compact</code> 提炼摘要 + 实时 Git 状态，再开新会话。</td></tr>
            <tr><td><code>resume</code></td><td>同 CLI 始终原生 <code>resume</code>（仅跨不同 CLI 时自动压缩交接）。</td></tr>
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
  } else if (state.tab === 'workflows') {
    body = renderWorkflowsTab();
  } else if (state.tab === 'json') {
    body = renderJsonTab();
  } else {
    body = renderHelpTab();
  }

  state.activePopover = null;
  root.innerHTML = `
    <div class="shell">
      ${renderHeader()}
      <main class="main">
        ${renderBanners()}
        ${body}
      </main>
      ${renderAgentDrawer()}
      ${renderWorkflowDrawer()}
      <div id="help-popover-slot"></div>
      <div id="toast-slot"></div>
    </div>
  `;
  renderToast();
}

let popoverHideTimer = null;

function cancelPopoverHide() {
  if (popoverHideTimer) {
    clearTimeout(popoverHideTimer);
    popoverHideTimer = null;
  }
}

function schedulePopoverHide(delayMs = 130) {
  cancelPopoverHide();
  popoverHideTimer = setTimeout(() => {
    popoverHideTimer = null;
    closeHelpPopover();
  }, delayMs);
}

function closeHelpPopover() {
  cancelPopoverHide();
  if (!state.activePopover) return;
  if (state.activePopover.anchorEl) {
    state.activePopover.anchorEl.classList.remove('active');
    state.activePopover.anchorEl.setAttribute('aria-expanded', 'false');
  }
  state.activePopover = null;
  const slot = document.getElementById('help-popover-slot');
  if (slot) slot.innerHTML = '';
}

function showHelpPopover(btn) {
  cancelPopoverHide();
  if (state.activePopover && state.activePopover.anchorEl === btn) {
    return;
  }
  closeHelpPopover();

  const key = btn.dataset.helpKey || '';
  const preset = key ? HELP_COPY[key] : null;
  const title = preset ? preset.title : btn.dataset.helpTitle || '说明';
  const body = preset ? preset.body : btn.dataset.helpBody || '';

  const slot = document.getElementById('help-popover-slot');
  if (!slot) return;

  btn.classList.add('active');
  btn.setAttribute('aria-expanded', 'true');
  state.activePopover = { key, title, body, anchorEl: btn };

  slot.innerHTML = `
    <div class="help-popover" role="tooltip">
      <div class="help-popover-head">
        <strong>${escapeHtml(title)}</strong>
      </div>
      <div class="help-popover-body">${body}</div>
    </div>
  `;

  const pop = slot.querySelector('.help-popover');
  if (!pop) return;
  const rect = btn.getBoundingClientRect();
  const popRect = pop.getBoundingClientRect();
  const pad = 10;
  let left = rect.left + rect.width / 2 - popRect.width / 2;
  left = Math.max(pad, Math.min(left, window.innerWidth - popRect.width - pad));

  let top = rect.bottom + 8;
  if (top + popRect.height + pad > window.innerHeight) {
    top = Math.max(pad, rect.top - popRect.height - 8);
  }
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

function markDirtyInline() {
  if (state.dirty) return;
  state.dirty = true;
  const tag = document.querySelector('.saved-tag');
  if (tag) {
    tag.className = 'unsaved-dot';
    tag.textContent = '● 未保存';
  }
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

  state.editingWorkflow = null;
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

function openNewWorkflow(category = 'dev') {
  const cat = VALID_WORKFLOW_CATEGORY_SET.has(category) ? category : 'dev';
  const isPlan = cat === 'plan';
  const isFix = cat === 'fix';
  const draft = {
    label: '',
    category: cat,
    tier: 'custom',
    enabled: true,
    when: '',
    stages: {
      bugTriage: isFix ? 'on_demand' : 'off',
      designPlan: isPlan,
      planReview: false,
      testDesign: false,
      implement: !isPlan,
      testRegression: !isPlan,
      codeReview: !isPlan,
      monitor: false,
    },
    limits: {
      planReview: 1,
      testRegression: isPlan ? null : 2,
      codeReview: isPlan ? null : 1,
    },
  };
  state.editingAgent = null;
  state.editingWorkflow = {
    originalId: null,
    draftId: `${cat}-`,
    draft,
  };
  render();
}

function commitWorkflowDraft() {
  const ed = state.editingWorkflow;
  if (!ed) return;
  const issues = getWorkflowDraftIssues(ed.draftId, ed.draft, ed.originalId);
  if (issues.length > 0) return;

  ensureConfigWorkflows(state.config);
  const newId = ed.draftId.trim();
  const cleanEntry = normalizeWorkflowUiEntry(ed.draft);

  if (ed.originalId && ed.originalId !== newId) {
    const rebuilt = {};
    for (const [k, v] of Object.entries(state.config.workflows)) {
      if (k === ed.originalId) {
        rebuilt[newId] = cleanEntry;
      } else {
        rebuilt[k] = v;
      }
    }
    state.config.workflows = rebuilt;
  } else {
    state.config.workflows[newId] = cleanEntry;
  }

  state.editingWorkflow = null;
  state.dirty = true;
  state.serverErrors = [];
  render();
  showToast(`已更新工作流 "#${newId}"（记得点击右上角保存落盘）`, 'success');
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
        const nextCfg = structuredClone(sc.config);
        ensureConfigWorkflows(nextCfg);
        state.config = nextCfg;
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
      const wfCount = sc.workflowCount ?? Object.keys(clean.workflows || {}).length;
      showToast(`已保存 profiles.json（${sc.agentCount} 个 Agent / ${sc.taskCount} 个角色 / ${wfCount} 条工作流）`, 'success');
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

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (state.activePopover) {
      closeHelpPopover();
    } else if (state.editingAgent || state.editingWorkflow) {
      state.editingAgent = null;
      state.editingWorkflow = null;
      render();
    }
  }
});

window.addEventListener('resize', () => closeHelpPopover());
window.addEventListener('scroll', () => closeHelpPopover(), true);

document.addEventListener('mouseover', (e) => {
  const dot = e.target.closest?.('.help-dot');
  if (dot) {
    showHelpPopover(dot);
    return;
  }
  if (e.target.closest?.('.help-popover')) {
    cancelPopoverHide();
  }
});

document.addEventListener('mouseout', (e) => {
  const fromDot = e.target.closest?.('.help-dot');
  const fromPop = e.target.closest?.('.help-popover');
  if (!fromDot && !fromPop) return;
  const toEl = e.relatedTarget;
  if (toEl && (toEl.closest?.('.help-dot') || toEl.closest?.('.help-popover'))) {
    return;
  }
  schedulePopoverHide(130);
});

document.addEventListener('focusin', (e) => {
  const dot = e.target.closest?.('.help-dot');
  if (dot) showHelpPopover(dot);
});

document.addEventListener('focusout', (e) => {
  const dot = e.target.closest?.('.help-dot');
  if (dot) schedulePopoverHide(80);
});

document.addEventListener('click', (e) => {
  const target = e.target.closest('[data-action]');
  if (target?.dataset.action === 'toggle-help') {
    e.preventDefault();
    e.stopPropagation();
    if (state.activePopover && state.activePopover.anchorEl === target) {
      closeHelpPopover();
    } else {
      showHelpPopover(target);
    }
    return;
  }
  if (state.activePopover && !e.target.closest('.help-popover')) {
    closeHelpPopover();
  }

  if (!target) {
    if (e.target.classList.contains('drawer-backdrop')) {
      state.editingAgent = null;
      state.editingWorkflow = null;
      render();
    }
    return;
  }

  const action = target.dataset.action;
  switch (action) {
    case 'switch-tab':
      state.tab = target.dataset.tab;
      state.addingBackupTask = null;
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
    case 'new-agent':
      openNewAgent(state.backendFilter === 'all' ? 'codex' : state.backendFilter);
      break;
    case 'new-agent-backend':
      openNewAgent(target.dataset.backend || 'codex');
      break;
    case 'edit-agent': {
      const aid = target.dataset.agent;
      const draft = structuredClone(state.config.agents[aid]);
      const eff = resolveAgentEffective(aid);
      state.editingWorkflow = null;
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
      state.editingWorkflow = null;
      render();
      break;
    case 'new-workflow':
      openNewWorkflow(target.dataset.category || 'dev');
      break;
    case 'edit-workflow': {
      const wfId = target.dataset.wf;
      ensureConfigWorkflows(state.config);
      const rawWf = state.config.workflows[wfId];
      if (!rawWf) break;
      state.editingAgent = null;
      state.editingWorkflow = {
        originalId: wfId,
        draftId: wfId,
        draft: normalizeWorkflowUiEntry(rawWf),
      };
      render();
      break;
    }
    case 'commit-workflow':
      commitWorkflowDraft();
      break;
    case 'delete-workflow': {
      const oid = state.editingWorkflow?.originalId;
      if (oid && state.config.workflows?.[oid]) {
        const remainingEnabled = Object.entries(state.config.workflows).filter(
          ([id, w]) => id !== oid && w?.enabled !== false
        ).length;
        if (Object.keys(state.config.workflows).length > 1 && remainingEnabled >= 1) {
          delete state.config.workflows[oid];
          state.editingWorkflow = null;
          state.dirty = true;
          state.serverErrors = [];
          render();
          showToast(`已删除工作流 "#${oid}"`, 'info');
        }
      }
      break;
    }
    case 'reset-workflows':
      state.config.workflows = structuredClone(DEFAULT_WORKFLOWS);
      state.editingWorkflow = null;
      state.dirty = true;
      state.serverErrors = [];
      render();
      showToast('已恢复 9 项默认工作流预设（点击右上角保存落盘）', 'info');
      break;
    case 'wf-toggle-stage': {
      const wfId = target.dataset.wf;
      const stageKey = target.dataset.stage;
      ensureConfigWorkflows(state.config);
      const wf = state.config.workflows[wfId];
      if (!wf) break;
      const norm = normalizeWorkflowUiEntry(wf);
      const nextVal = !norm.stages[stageKey];
      norm.stages[stageKey] = nextVal;
      if (stageKey === 'designPlan' && !nextVal) {
        norm.stages.planReview = false;
      }
      if (stageKey === 'implement' && !nextVal) {
        norm.stages.testRegression = false;
        norm.stages.codeReview = false;
      }
      state.config.workflows[wfId] = norm;
      state.dirty = true;
      state.serverErrors = [];
      render();
      break;
    }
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
        } else if (DESIGN_DOC_TASKS.has(tid) && !tcfg.sandbox) {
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
        } else if (DESIGN_DOC_TASKS.has(tid) && !tcfg.sandbox) {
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

  if (action === 'task-interval') {
    const raw = String(el.value ?? '').trim();
    const n = raw === '' ? 300 : Number(raw);
    const clamped = Number.isFinite(n) && n >= 60 ? Math.round(n) : 300;
    state.config.tasks[el.dataset.task].intervalSec = clamped;
    el.value = String(clamped);
    markDirtyInline();
    return;
  }

  if (action === 'set-ttl') {
    const raw = String(el.value ?? '').trim();
    const n = raw === '' ? 300 : Number(raw);
    const clamped = Number.isFinite(n) && n >= 0 ? Math.round(n) : 300;
    state.config.compactCacheTtlSec = clamped;
    el.value = String(clamped);
    markDirtyInline();
    return;
  }

  if (action === 'set-min-tokens') {
    const raw = String(el.value ?? '').trim();
    const n = raw === '' ? 40000 : Number(raw);
    const clamped = Number.isFinite(n) && n >= 0 ? Math.round(n) : 40000;
    state.config.compactMinTokens = clamped;
    el.value = String(clamped);
    markDirtyInline();
    return;
  }

  if (action === 'wf-toggle-enable') {
    const wfId = el.dataset.wf;
    ensureConfigWorkflows(state.config);
    if (state.config.workflows[wfId]) {
      if (!el.checked) {
        const otherEnabled = Object.entries(state.config.workflows).filter(
          ([id, w]) => id !== wfId && w?.enabled !== false
        ).length;
        if (otherEnabled === 0) {
          el.checked = true;
          showToast('至少需要保留 1 条已启用的工作流', 'error');
          return;
        }
      }
      state.config.workflows[wfId].enabled = el.checked;
      state.dirty = true;
      state.serverErrors = [];
      render();
    }
    return;
  }

  if (action === 'wf-bug-triage') {
    const wfId = el.dataset.wf;
    ensureConfigWorkflows(state.config);
    if (state.config.workflows[wfId]) {
      const norm = normalizeWorkflowUiEntry(state.config.workflows[wfId]);
      norm.stages.bugTriage = VALID_BUG_TRIAGE_SET.has(el.value) ? el.value : 'off';
      state.config.workflows[wfId] = norm;
      state.dirty = true;
      state.serverErrors = [];
      render();
    }
    return;
  }

  if (action === 'wf-set-limit') {
    const wfId = el.dataset.wf;
    const lk = el.dataset.limit;
    ensureConfigWorkflows(state.config);
    if (state.config.workflows[wfId]) {
      const norm = normalizeWorkflowUiEntry(state.config.workflows[wfId]);
      const parsed = parseWorkflowLimitInput(el.value);
      norm.limits[lk] = Number.isNaN(parsed) ? null : parsed;
      state.config.workflows[wfId] = norm;
      state.dirty = true;
      state.serverErrors = [];
      render();
    }
    return;
  }

  if (el.dataset.wfField && state.editingWorkflow) {
    const f = el.dataset.wfField;
    if (f === 'category') {
      const isNew = !state.editingWorkflow.originalId;
      if (isNew) {
        const prevCat = state.editingWorkflow.draft.category;
        const newCat = el.value;
        if (state.editingWorkflow.draftId === `${prevCat}-`) {
          state.editingWorkflow.draftId = `${newCat}-`;
        }
        const isPlan = newCat === 'plan';
        const isFix = newCat === 'fix';
        state.editingWorkflow.draft.category = newCat;
        state.editingWorkflow.draft.stages = {
          bugTriage: isFix ? 'on_demand' : 'off',
          designPlan: isPlan,
          planReview: false,
          testDesign: false,
          implement: !isPlan,
          testRegression: !isPlan,
          codeReview: !isPlan,
          monitor: false,
        };
        state.editingWorkflow.draft.limits = {
          planReview: 1,
          testRegression: isPlan ? null : 2,
          codeReview: isPlan ? null : 1,
        };
      } else {
        state.editingWorkflow.draft[f] = el.value;
      }
      render();
    } else if (f === 'tier') {
      state.editingWorkflow.draft[f] = el.value;
      render();
    } else if (f === 'bugTriage') {
      state.editingWorkflow.draft.stages = state.editingWorkflow.draft.stages || {};
      state.editingWorkflow.draft.stages.bugTriage = VALID_BUG_TRIAGE_SET.has(el.value) ? el.value : 'off';
      render();
    }
    return;
  }

  if (el.dataset.wfStage && state.editingWorkflow) {
    const sk = el.dataset.wfStage;
    const checked = el.checked;
    const st = (state.editingWorkflow.draft.stages = state.editingWorkflow.draft.stages || {});
    st[sk] = checked;
    if (sk === 'designPlan' && !checked) {
      st.planReview = false;
    }
    if (sk === 'implement' && !checked) {
      st.testRegression = false;
      st.codeReview = false;
    }
    render();
    return;
  }

  if (el.dataset.wfBool && state.editingWorkflow) {
    state.editingWorkflow.draft[el.dataset.wfBool] = el.checked;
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
  const action = el.dataset.action;
  if (action === 'set-ttl') {
    const raw = String(el.value ?? '').trim();
    if (raw !== '') {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) {
        state.config.compactCacheTtlSec = Math.round(n);
        markDirtyInline();
      }
    }
    return;
  }
  if (action === 'set-min-tokens') {
    const raw = String(el.value ?? '').trim();
    if (raw !== '') {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) {
        state.config.compactMinTokens = Math.round(n);
        markDirtyInline();
      }
    }
    return;
  }
  if (action === 'task-interval') {
    const raw = String(el.value ?? '').trim();
    if (raw !== '') {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 60) {
        state.config.tasks[el.dataset.task].intervalSec = Math.round(n);
        markDirtyInline();
      }
    }
    return;
  }

  if ((el.dataset.wfField || el.dataset.wfLimit) && state.editingWorkflow) {
    const wfField = el.dataset.wfField;
    const wfLimit = el.dataset.wfLimit;
    if (wfField === '__id') {
      state.editingWorkflow.draftId = el.value;
      const previewInput = document.querySelector('[data-wf-preview="tag"]');
      if (previewInput) {
        const t = String(el.value || '').trim();
        const tag = t ? `#${t}` : '#<id>';
        previewInput.value = `${tag}（锁定）/ ${tag}-a（动态）`;
      }
    } else if (wfField === 'label' || wfField === 'when') {
      state.editingWorkflow.draft[wfField] = el.value;
    } else if (wfLimit) {
      const raw = String(el.value ?? '').trim();
      state.editingWorkflow.draft.limits = state.editingWorkflow.draft.limits || {};
      if (raw === '') {
        state.editingWorkflow.draft.limits[wfLimit] = null;
      } else if (/^\d+$/.test(raw)) {
        state.editingWorkflow.draft.limits[wfLimit] = Number(raw);
      } else {
        state.editingWorkflow.draft.limits[wfLimit] = raw;
      }
    }
    const issues = getWorkflowDraftIssues(
      state.editingWorkflow.draftId,
      state.editingWorkflow.draft,
      state.editingWorkflow.originalId
    );
    const submitBtn = document.querySelector('[data-action="commit-workflow"]');
    if (submitBtn) submitBtn.disabled = issues.length > 0;
    const slot = document.querySelector('.issues-slot');
    if (slot) {
      slot.innerHTML =
        issues.length > 0
          ? `<div class="issue-box wf-issue-box">${issues.map((m) => `<div>• ${escapeHtml(m)}</div>`).join('')}</div>`
          : '';
    }
    return;
  }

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

function applyThemeContext(ctx) {
  const theme =
    ctx?.theme ||
    (window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  document.documentElement.dataset.theme = theme;
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

async function boot() {
  applyThemeContext(null);
  render();
  try {
    mcpApp = new App({ name: 'Hybrid Swarm Config', version: '0.5.0' }, {});
    let initialLoaded = false;
    mcpApp.ontoolresult = () => {
      if (state.mcpConnected && initialLoaded && !state.dirty) {
        fetchLiveState();
      }
    };
    mcpApp.onhostcontextchanged = (ctx) => applyThemeContext(ctx);
    await mcpApp.connect();
    state.mcpConnected = true;
    applyThemeContext(mcpApp.getHostContext());
    await fetchLiveState();
    initialLoaded = true;
  } catch {
    state.mcpConnected = false;
    state.loading = false;
    render();
  }
}

boot();
