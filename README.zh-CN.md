[English](./README.md) | 简体中文

# Antigravity Hybrid Swarm

一款零依赖的 **Antigravity 插件**，用于将 **Antigravity Swarm** 与外部 **Codex CLI**、**Claude Code CLI（`claude`）**、**Antigravity CLI（`agy`）** 打通，让不同 Agent（CLI）与大模型在隔离 Git Worktree 中按阶段协同完成研发闭环。

---

## 核心特性

- **内置可视化配置面板（Antigravity 原生 MCP App）**：在 Antigravity 左侧边栏或右侧辅助面板 `+` 菜单中直接打开 **Hybrid Swarm**，无需浏览器、零 `npm install`，自动静默探测本机 CLI 与 Codex 本地模型缓存，交互层直接防呆约束所有规则并原子保存 `profiles.json`（自带「使用说明」页签）。
- **两层表格驱动配置（`agents` + `tasks`）**：在 `agents` 中统一维护各槽位的 Agent（CLI）与 LLM 模型，在 `tasks` 中配置各阶段（方案编写、只读方案评审、最小测试清单、主力开发、定向测试、测试失败修复、Code Review、审查缺陷修复、上下文压缩、定时监控）的归属。换模型或调整分工只需在可视化配置面板保存或直接编辑 `profiles.json`。
- **有序多 Agent 自动容灾接力（`tasks.<task>.agents: ["agentA", "agentB"]`）**：
  - **启动即故障切换**：若 `agentA` 启动即不可用（如 404、鉴权/配额失败、CLI 未安装），`swarm-worker.mjs` 立即无缝切换到 `agentB`。
  - **中途中断压缩接力**：若 `agentA` 执行到一半中断，自动调用 `tasks.context_compact` 压缩 `agentA` 已完成的进展与当前 Git 修改状态，开启干净新会话交给 `agentB` 继续完成任务。
  - 代码层自动拦截不在 `tasks.<task>.agents` 白名单内的私自 `--agent` 越权切换。
- **智能上下文压缩续接（`contextContinuity: "auto" | "compact" | "resume"`）**：
  - 彻底解决间隔时间久导致缓存过期、或跨模型 / 跨 CLI `resume` 引发的数千万 Token 雪球消耗。
  - 默认 `"auto"` 模式下：同 CLI + 同模型且在 `compactCacheTtlSec`（默认 `300s`）热缓存期内直接走原生 `resume`；缓存过期后，若上一轮真实单次上下文小于 `compactMinTokens`（默认 `40000` tokens，`0` 表示超时即压缩）也直接原生 `resume`，达到阈值或跨模型 / 跨 CLI 接力时，自动用便宜快速的 `context_compact` 模型（如 Gemini Helium）将前序脉络与实时 Git 状态压缩为精简交接摘要并开启全新会话。
- **按依赖有序分批开发与严格 `implement` 停机门禁（Done Gate）**：
  - 对大体量多文件改动，`design_plan` 会拆分为 `2–4` 个按依赖排序且各自可独立编译通过的批次（`Batch 1..N`），在同一 Worktree 中按顺序各自以全新 `run` 执行，避免单轮两千万级累计输入 Token 雪球与推理延迟拉长。
  - `implement` 执行严格 **Done Gate**：仅运行阶段指令指定的最小编译/静态检查命令，`exit 0` 即刻停机交棒，不越界编写额外自测脚本或编译多套变体（统一交由 `test_regression` 与 `code_review` 负责）。
- **三外部 CLI 后端协同**：
  - **Codex CLI（`codex exec` / `codex exec resume`）**：按任务隔离 `read-only` 与 `workspace-write` 沙箱；支持完整 MCP 隔离（`disableMcp: true` 自动传入 `--disable plugins` 并逐项禁用 `config.toml` 中的 `mcp_servers`，防止模型被 `node_repl` 等全局 REPL 工具劫持而放弃原生补丁编辑），并自动容忍流式网络闪断重连（`Reconnecting... k/N`）。
  - **Claude Code CLI（`claude -p --output-format stream-json --verbose`）**：支持原生 `claude auth` 订阅登录、Anthropic API Key 及第三方兼容中转（`apiKey` / `authToken` / `baseUrl`），支持严格 `read-only` 只读模式。
  - **Antigravity CLI（`agy` 无头 `stream-json`）**：进程级临时 `--settings` 与子进程环境变量注入，独立走 Gemini API Key 或第三方兼容端点，不干扰桌面版 App 登录态，也不修改全局 `~/.gemini/antigravity-cli/settings.json`。
- **实时进度追踪、0-Token 看门狗与按任务会话清理（`--swarm-id`）**：
  - `active --tail 5` 实时输出已运行时间、步骤进度、解码后的命令预览及最近 5 条时间戳日志，供 5 分钟 Monitor 无打扰播报。
  - 内置纯 Node.js 静默看门狗，连续无输出超时后强杀卡死进程树（退出码 `124`）。
  - `cleanup --swarm-id <ID>` 仅精准删除该次 Swarm 产生的 Codex / Claude / `agy` 临时会话。

---

## 前置依赖

- **Antigravity App**（已启用内置 Swarm）
- **Node.js >= 18**（零第三方 npm 依赖，无需 `npm install`）
- 按你在 `profiles.json` 的 `tasks` 中实际启用的后端安装对应外部 CLI（未被主路由引用的 CLI 为可选项）：
  - **Codex CLI**（`codex` 已加入 `PATH`）
  - **Claude Code CLI**（`claude` 已加入 `PATH`，通过 `claude auth` 登录或配置 `apiKey` / `baseUrl`）
  - **Antigravity CLI**（`agy` 已加入 `PATH`）以及可用的 Gemini API Key 或 Gemini 兼容端点

---

## 安装与配置

### 1. 克隆到 Antigravity 全局插件目录

**Windows (PowerShell)：**
```powershell
git clone https://github.com/Mike4Feet/antigravity-hybrid-swarm.git "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm"
```

**macOS / Linux：**
```bash
git clone https://github.com/Mike4Feet/antigravity-hybrid-swarm.git ~/.gemini/config/plugins/hybrid-swarm
```

### 2. 复制生成本地私有 `profiles.json`（已被 `.gitignore` 自动忽略）

**Windows (PowerShell)：**
```powershell
Copy-Item "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\profiles.example.json" `
          "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\profiles.json"
```

**macOS / Linux：**
```bash
cp ~/.gemini/config/plugins/hybrid-swarm/skills/hybrid-swarm/profiles.example.json \
   ~/.gemini/config/plugins/hybrid-swarm/skills/hybrid-swarm/profiles.json
```

### 3. 编辑 `skills/hybrid-swarm/profiles.json`

- **`contextContinuity`、`compactCacheTtlSec` 与 `compactMinTokens`**：
  - `"auto"`（推荐默认）：同 CLI + 同模型且距上轮结束 `<= 300s`（缓存仍热）时走原生 `resume`；缓存过期后，若上一轮实测单次上下文体积 `< compactMinTokens`（默认 `40000` tokens，设为 `0` 关闭阈值）仍直接原生 `resume`，避免小上下文无谓压缩；否则自动调用 `tasks.context_compact` 压缩上下文并开启干净新会话。
  - `"compact"`：所有续接一律先经 `tasks.context_compact` 压缩后开新会话。
  - `"resume"`：同 CLI 一律走原生 `resume`（仅在跨不同 CLI 时自动压缩交接）。
- **`agents`（模型池）**：配置各槽位的 `backend`、`model`、`effort` 及可选的 `apiKey` / `baseUrl`，支持通过 `"extends": "<父槽位>"` 派生子槽位：
  ```json
  "claude_opus": {
    "extends": "claude_sonnet",
    "model": "opus",
    "effort": "high"
  }
  ```
  - **`backend: "antigravity"`（桌面原生内置）**：在 Antigravity 桌面版 Swarm 内直接运行，`model` 同时支持显示名称（如 `"Gemini Carbon (High)"`、`"Gemini Helium (Medium)"`）和模型 ID（如 `"gemini-4-carbon-high"`、`"gemini-4-hydrogen-low"`）。
  - **`backend: "codex"` | `"claude"` | `"agy"`（外部 CLI）**：
    - `codex`：建议保持 `"disableMcp": true`（`profiles.example.json` 默认开启；单次 CLI 调用可通过 `--enable-mcp` 临时恢复），在无头执行时禁用 Codex 内置插件 MCP（如 `node_repl` / `cua_repl`）及 `config.toml` 中的外部 MCP，确保代码修改走高速原生补丁与 Shell 工具。
    - `claude`：`apiKey` / `baseUrl` 留空时默认使用原生 `claude auth` 登录；也可直接填 `apiKey`（或 `authToken`）与 `baseUrl`（或 `SWARM_CLAUDE_*` 环境变量）走 Anthropic API / 第三方兼容中转。
    - `agy`：填写 `apiKey` 及可选 `baseUrl`（末尾不带 `/v1beta`，或设置 `SWARM_AGY_*` 环境变量）走 Google AI Studio 或第三方 Gemini 兼容中转。
- **`tasks`（任务路由与容灾规则）**：
  ```json
  "implement": {
    "agents": ["astra", "claude_sonnet"],
    "phase": "dev",
    "sandbox": "workspace-write",
    "description": "主力功能与代码开发（astra 故障或中断时自动经 context_compact 接力给 claude_sonnet）"
  }
  ```
  - **Coordinator 模型与原生任务模型解耦**：`profiles.json` 中没有单独的 `coordinator` 字段——**你在 Antigravity 桌面版发起 `/swarm` 时下拉框选中的模型即为 Coordinator**（外部 CLI 的轻量代理壳 Worker 也会继承该模型，因此桌面端选 `Hydrogen` 或 `Helium` 做调度可大幅节省高阶模型配额）。同时，`profiles.json` 中所有 `Antigravity (Native)` 任务仍严格按其配置的 `agents.<槽位>.model` 执行：当该行的目标模型与 Coordinator 自身模型不同时（例如桌面端选 `Hydrogen` 调度，但 `design_plan` / `code_review` 配了 `carbon`），Coordinator 会自动通过 `swarm(action="add", model="<目标模型>")` 派生绑定该模型的原生专职 Worker（如 `architect`、`verifier`、`monitor`），不会用自身模型顶替。（小贴士：`monitor` 建议使用 `"gemini-4-hydrogen-low"` 或 `"Gemini Helium (Medium)"` 等中低推理档位以节省配额。）
  - **多 Agent 容灾数组不可混入 `antigravity` 原生槽位**：`"agents": ["主力", "备用"]` 的故障切换是在 `swarm-worker.mjs`（Node.js 子进程）内自动执行的，Node 脚本无法在内部拉起桌面版原生会话。因此凡配置多个槽位的容灾数组，**所有元素都必须是外部 CLI**（`codex`、`agy`、`claude`）；`backend: "antigravity"` 原生槽位只能作为单元素路由（如 `"agents": ["carbon"]`）。
  - **`tasks.context_compact` 必须使用外部 CLI 槽位**：上下文压缩是在启动下一轮外部 CLI 前由 `swarm-worker.mjs` 同步调用的，`context_compact.agents` 只能配置外部 CLI 槽位（如 `["agy_tester", "sol"]`）。若希望用 Gemini Helium / Hydrogen 做压缩，请通过 `backend: "agy"` 配置而非 `backend: "antigravity"`。
  - **`tasks.monitor` 必须使用 `antigravity` 原生槽位**：定时监控依赖 Antigravity 内置的 `schedule` 定时器与 `swarm(action="status")` 消息板工具，`monitor.agents` 只能配置 `backend: "antigravity"`。
  - **CLI 专属字段自动忽略**：任务上的 `"sandbox"` 仅作用于 `codex` / `claude`（`agy` 无头模式不读取 `sandbox`）；当任务路由到 `backend: "antigravity"` 原生槽位时会自动安全忽略。

### 4. 自检配置

```powershell
$r = "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs"
node $r doctor  # 校验 CLI、模型、API Key、extends 继承、容灾链与上下文压缩配置
node $r tasks   # 实时打印含 Profile(s) 与 Continuity 的 Markdown 路由表
```

---

## 使用方法

`doctor` 通过后，在 Antigravity 中直接用一句 `/swarm` 即可启动：

- **完整流水线（方案设计评审 → 最小化测试清单 → 开发 → 定向测试 → Code Review → 修复 → 合并清理）**：
  ```text
  /swarm 使用 hybrid-swarm 实现：<你的需求或 Issue>
  ```
- **轻量小任务（跳过设计评审阶段）**：
  ```text
  /swarm 使用 hybrid-swarm（跳过设计期）修复：<你的 Bug 描述>
  ```

### 常用运维命令

```powershell
$r = "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs"

node $r doctor                                 # 环境、模型、Key、容灾链与压缩配置全量自检
node $r profiles                               # 查看模型池与上下文续接配置（API Key 自动脱敏）
node $r tasks                                  # 实时打印完整 Markdown 任务路由表
node $r active [--tail 5]                      # 查看运行中的外部 CLI 进度与最近 5 行时间戳日志
node $r ledgers                                # 查看所有追踪中的 Swarm 会话账本
node $r cleanup --swarm-id <ID> --dry-run      # 预览指定 Swarm 将清理的外部会话
node $r cleanup --swarm-id <ID> --purge-runs   # 仅删除指定 Swarm 的 Codex/Claude/agy 会话与日志
```

---

## 开源协议

[MIT](./LICENSE)
