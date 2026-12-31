[English](./README.md) | 简体中文

# Antigravity Hybrid Swarm

一款零依赖的 **Antigravity 插件**，用于将 **Antigravity Swarm** 与外部 **Codex CLI**、**Claude Code CLI（`claude`）**、**Antigravity CLI（`agy`）** 打通，让不同 Agent（CLI）与大模型在隔离 Git Worktree 中按阶段协同完成研发闭环。

---

## 核心特性

- **两层表格驱动配置（`agents` + `tasks`）**：在 `agents` 中统一维护各槽位的 Agent（CLI）与 LLM 模型，在 `tasks` 中配置每个研发阶段（方案编写、只读方案评审、主力开发、测试回归、测试失败修复、Code Review、审查缺陷修复、定时监控）的归属。换模型或调整分工只需改 `profiles.json`，无需手动修改 Skill 正文。
- **三外部 CLI 后端协同**：
  - **Codex CLI（`codex exec` / `codex exec resume`）**：按任务隔离沙箱权限（方案评审强制 `read-only`，开发与修复为 `workspace-write`），支持同 CLI 跨模型 `resume`（修复模型可直接无缝接管主力开发模型的完整会话上下文）。
  - **Claude Code CLI（`claude -p --output-format stream-json --verbose`）**：支持原生 Claude 订阅登录（`claude auth`）、Anthropic API Key 以及第三方 Anthropic 兼容中转（`apiKey` / `authToken` / `baseUrl`），支持 `read-only` 只读评审与 `workspace-write` 开发隔离，以及同 CLI 跨模型 `--resume`。
  - **Antigravity CLI（`agy` 无头 `stream-json`）**：采用进程级临时 `--settings` 与子进程环境变量注入，让测试 Worker 独立走 Gemini API Key 或第三方 Gemini 兼容端点，完全不干扰桌面版 Antigravity App 的官方账号登录，也不修改全局 `~/.gemini/antigravity-cli/settings.json`。
- **实时进度追踪与 0-Token 看门狗**：
  - `active --tail 5` 实时输出已运行时间、步骤进度、解码后的命令预览及最近 5 条带精确时间戳的进展日志，供 5 分钟 Monitor 定时播报（正常心跳不带 `@mention`，不唤醒休眠中的主模型，零额外消耗）。
  - 内置纯 Node.js 静默看门狗，仅在连续无任何输出超时后强杀卡死进程树（退出码 `124`），不消耗 LLM 额度。
- **按任务精准隔离清理外部会话（`--swarm-id`）**：自动为每轮 Swarm 建立独立账本，任务结束后通过 `cleanup --swarm-id <ID>` 仅删除本次任务产生的 Codex / Claude Code / `agy` 临时会话，绝不误删其他任务或你日常手动对话。

---

## 前置依赖

- **Antigravity App**（已启用内置 Swarm）
- **Node.js >= 18**（零第三方 npm 依赖，无需 `npm install`）
- 按你在 `profiles.json` 的 `tasks` 中实际启用的后端安装对应外部 CLI（未被任何任务引用的 CLI 为可选项，不会导致 `doctor` 报错）：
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

- **`agents`（模型池）**：填入各槽位实际可用的模型名与推理强度 `effort`（内置 `neon`、`helium`、`astra`、`sol`、`agy_tester`、`claude_sonnet`），也支持自由新增自定义子 Agent（完整定义，或通过 `"extends": "<父槽位>"` 继承已有槽位的 `backend` / `apiKey` / `baseUrl` 等配置，只覆盖差异字段）：
  ```json
  "claude_opus": {
    "extends": "claude_sonnet",
    "model": "opus",
    "effort": "high"
  }
  ```
  - **`claude` 槽位**：`apiKey` 和 `baseUrl` 留空时默认使用 Claude Code 原生账号登录（`claude auth`）；如需走 Anthropic API 或第三方 Anthropic 兼容中转，直接在 `profiles.json` 中填写 `apiKey`（或 `authToken`）和 `baseUrl` 即可生效。同时也自动支持环境变量覆盖（`SWARM_CLAUDE_API_KEY`、`SWARM_CLAUDE_AUTH_TOKEN`、`SWARM_CLAUDE_BASE_URL` 或兜底 `ANTHROPIC_*`）。
  - **`agy` 槽位**：可直接把 `apiKey` 和 `baseUrl` 填在 `profiles.json` 中（保存即刻生效，无需重启 Antigravity），或留空改用环境变量 `SWARM_AGY_API_KEY` / `SWARM_AGY_BASE_URL`（兜底 `GEMINI_API_KEY` / `GOOGLE_GEMINI_BASE_URL`）。官方 Google AI Studio 时 `baseUrl` 留空；第三方 Gemini 兼容中转填根地址（末尾无需带 `/v1beta`）。
  - 读取优先级（`agy` 与 `claude` 一致）：`命令行参数 > SWARM_* 环境变量 > profiles.json > 通用兜底环境变量`。
- **`tasks`（任务路由表）**：按需调整每个阶段（或新增自定义任务）指派给 `agents` 中的任意槽位。例如将 `implement` 的 `agent` 改为 `"claude_sonnet"` 即可用 Claude Code CLI 承担主力开发。

### 4. 自检配置

```powershell
$r = "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs"
node $r doctor  # 校验 CLI、模型、API Key、extends 继承与任务路由完整性
node $r tasks   # 实时打印 Agent (CLI) 与 LLM 的 Markdown 路由表
```

---

## 使用方法

`doctor` 通过后，在 Antigravity 中直接用一句 `/swarm` 即可启动——Coordinator 会自动读取你最新的 `profiles.json` 完成全流程编排，无需手写每个角色的分配：

- **完整两阶段流水线（方案设计评审 → 开发 → 测试回归 → Code Review → 修复 → 合并清理）**：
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

node $r doctor                                 # 环境、模型、Key、继承与路由全量自检
node $r profiles                               # 查看模型池配置（API Key 自动脱敏）
node $r tasks                                  # 实时打印 Agent (CLI) + LLM 的 Markdown 路由表
node $r active [--tail 5]                      # 查看运行中的外部 CLI 进度与最近 5 行时间戳日志
node $r ledgers                                # 查看所有追踪中的 Swarm 会话账本
node $r cleanup --swarm-id <ID> --dry-run      # 预览指定 Swarm 将清理的外部会话
node $r cleanup --swarm-id <ID> --purge-runs   # 仅删除指定 Swarm 的 Codex/Claude/agy 会话与日志
```

---

## 开源协议

[MIT](./LICENSE)
