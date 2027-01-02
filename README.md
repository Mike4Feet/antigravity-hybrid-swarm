English | [简体中文](./README.zh-CN.md)

# Antigravity Hybrid Swarm

A zero-dependency **Antigravity Plugin** that connects **Antigravity Swarm** with external **Codex CLI**, **Claude Code CLI (`claude`)**, and **Antigravity CLI (`agy`)** workers, allowing different agents and LLMs to collaborate on a single task in isolated Git worktrees.

---

## Features

- **Built-in Visual Config Studio (Antigravity MCP App)**: Open **Hybrid Swarm** directly from Antigravity's left sidebar or side-pane `+` menu to manage Role Routing, Model Pool, Workflows, JSON Preview, and Quick Guide visually (no browser, zero `npm install`), with automatic CLI/model detection, built-in poka-yoke guardrails, and atomic `profiles.json` saving.
- **Three-Layer Table-Driven Config (`agents` + `tasks` + `workflows`)**:
  - Define CLI runtimes / LLMs once under `agents` (grouped by backend) and route each lifecycle stage under `tasks`.
  - Customize **Plan (`#plan`)**, **Dev (`#dev`)**, and **Bug Fix (`#fix`)** Small / Medium / Large (or custom) workflow pipelines and per-stage round caps (`×N` vs `∞`) under `workflows`, with 4-level `#tag` routing (no-tag auto, `#fix` category-auto, `#fix-s-a` anchored adaptive, and `#fix-s` strict lock).
- **Ordered Multi-Agent Failover (`tasks.<task>.agents: ["agentA", "agentB"]`)**:
  - **Startup Failover**: If `agentA` is unavailable at startup (HTTP 404, auth/quota limit, missing CLI), `swarm-worker.mjs` immediately switches to `agentB`.
  - **Mid-Run Failover with Compaction**: If `agentA` fails mid-run after making partial progress, `swarm-worker.mjs` automatically runs `tasks.context_compact` to summarize `agentA`'s partial progress and live Git changes, then hands off seamlessly to `agentB` in a fresh session.
  - Unauthorized ad-hoc `--agent` overrides outside `tasks.<task>.agents` are blocked automatically.
- **Smart Context Compaction (`contextContinuity: "auto" | "compact" | "resume"`)**:
  - Avoids massive cold-cache token spikes when resuming long-idle or cross-model/cross-CLI sessions.
  - In `"auto"` mode (default), warm same-CLI + same-model sessions within `compactCacheTtlSec` (`300s`) use native `resume`; when the cache has expired, sessions whose actual last-turn context is smaller than `compactMinTokens` (`40000`, `0` = always compact) also stay on native `resume`, while larger cold caches or cross-model / cross-CLI handoffs use a lightweight `context_compact` model (such as Gemini Helium / Flash) to distill prior lineage + live Git state into a compact fresh session.
- **Dependency-Ordered Batching & Strict `implement` Done Gate**:
  - For large multi-file tasks, `design_plan` splits work into `2–4` dependency-ordered, independently compilable batches (`Batch 1..N`), executed sequentially as fresh `run` invocations in the same worktree to prevent 20M+ cumulative-token context snowballs.
  - Each `implement` run enforces a strict **Done Gate**: run only the Coordinator-specified minimal compile/static-check command(s) and stop immediately on `exit 0`, leaving behavioral tests and full diff audits to `test_regression` and `code_review`.
- **Tri-Backend External CLI Support**:
  - **Codex CLI (`codex exec` / `codex exec resume`)**: Per-task `read-only` vs `workspace-write` sandboxes, full MCP isolation (`disableMcp: true` passes `--disable plugins` and disables configured `mcp_servers` so coding workers use fast native patch/shell tools instead of global REPL MCPs), and automatic recovery from transient stream reconnects (`Reconnecting... k/N`).
  - **Claude Code CLI (`claude -p --output-format stream-json --verbose`)**: Supports native `claude auth` login, Anthropic API keys, or third-party Anthropic-compatible gateways (`apiKey` / `authToken` / `baseUrl`), plus strict `read-only` plan mode.
  - **Antigravity CLI (`agy` headless `stream-json`)**: Ephemeral `--settings` + child `env` isolation for Gemini API keys or Gemini-compatible endpoints without touching Desktop App OAuth or `~/.gemini/antigravity-cli/settings.json`.
- **Live Progress, 0-Token Watchdog & Isolated Cleanup (`--swarm-id`)**:
  - `active --tail 5` streams real-time step counts, decoded command previews, and the latest 5 timestamped events for the 5-minute Monitor without waking sleeping workers.
  - Built-in Node.js Idle Watchdog terminates hung subprocess trees (`exit 124`) at 0 LLM token cost.
  - `cleanup --swarm-id <ID>` deletes only the temporary Codex / Claude / `agy` sessions tracked for that Swarm.

---

## Prerequisites

- **Antigravity App** (with built-in Swarm enabled)
- **Node.js >= 18** (no `npm install` required)
- One or more external CLIs referenced by your active `tasks` in `profiles.json` (unused CLIs are optional):
  - **Codex CLI** (`codex` on `PATH`)
  - **Claude Code CLI** (`claude` on `PATH`, signed in via `claude auth` or configured with `apiKey` / `baseUrl`)
  - **Antigravity CLI** (`agy` on `PATH`) + a Gemini API key or Gemini-compatible endpoint

---

## Installation & Configuration

### 1. Clone into Antigravity's global plugins directory

**Windows (PowerShell):**
```powershell
git clone https://github.com/Mike4Feet/antigravity-hybrid-swarm.git "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm"
```

**macOS / Linux:**
```bash
git clone https://github.com/Mike4Feet/antigravity-hybrid-swarm.git ~/.gemini/config/plugins/hybrid-swarm
```

### 2. Create your local `profiles.json` (git-ignored)

**Windows (PowerShell):**
```powershell
Copy-Item "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\profiles.example.json" `
          "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\profiles.json"
```

**macOS / Linux:**
```bash
cp ~/.gemini/config/plugins/hybrid-swarm/skills/hybrid-swarm/profiles.example.json \
   ~/.gemini/config/plugins/hybrid-swarm/skills/hybrid-swarm/profiles.json
```

### 3. Edit `skills/hybrid-swarm/profiles.json`

- **`contextContinuity`, `compactCacheTtlSec` & `compactMinTokens`**:
  - `"auto"` (recommended default): native `resume` while prompt cache is warm (`<= 300s`, same CLI & model); when cache is cold (`> 300s`), if the previous run's measured single-turn context size is below `compactMinTokens` (default `40000` tokens; set `0` to disable threshold), it still uses native `resume` instead of wasting a compaction call; otherwise compacts via `tasks.context_compact` into a clean session.
  - `"compact"`: always compact prior run lineage via `tasks.context_compact` into a fresh session.
  - `"resume"`: always use native CLI `resume` on the same CLI (auto-compacts only across different CLIs).
- **`agents` (Model Pool)**: Configure each profile's `backend`, `model`, `effort`, and optional `apiKey` / `baseUrl`, or derive sub-agents via `"extends": "<parent>"`:
  ```json
  "claude_opus": {
    "extends": "claude_sonnet",
    "model": "opus",
    "effort": "high"
  }
  ```
  - **`backend: "antigravity"` (Desktop Native)**: Runs inside Antigravity Desktop Swarm. `model` accepts either display names (e.g. `"Gemini Carbon (High)"`, `"Gemini Helium (Medium)"`) or model IDs (e.g. `"gemini-4-carbon-high"`, `"gemini-4-hydrogen-low"`).
  - **`backend: "codex"` | `"claude"` | `"agy"` (External CLIs)**:
    - `codex`: Keep `"disableMcp": true` (default in `profiles.example.json`; overridable per CLI call via `--enable-mcp`) to disable bundled plugin MCPs (`node_repl` / `cua_repl`) and configured `config.toml` MCP servers during headless coding/review runs.
    - `claude`: Leave `apiKey` / `baseUrl` empty to use native `claude auth` login, or fill `apiKey` (or `authToken`) and `baseUrl` (or `SWARM_CLAUDE_*` env) for Anthropic API / compatible gateways.
    - `agy`: Fill `apiKey` and optional `baseUrl` (without trailing `/v1beta`, or `SWARM_AGY_*` env) for Google AI Studio or Gemini-compatible gateways.
- **`tasks` (Routing & Failover Rules)**:
  ```json
  "implement": {
    "agents": ["astra", "claude_sonnet"],
    "phase": "dev",
    "sandbox": "workspace-write",
    "description": "Primary production code implementation"
  }
  ```
  - **Coordinator vs. Native Task Models**: There is no `coordinator` field in `profiles.json` — **the model selected in the Antigravity Desktop chat dropdown when starting `/swarm` acts as the Coordinator** (and thin External CLI proxy hosts inherit it, so selecting a fast/lightweight model like `Hydrogen` or `Helium` in the Desktop dropdown saves frontier quota on orchestration). Every `Antigravity (Native)` task in `profiles.json` still runs on its configured `agents.<profile>.model`: if the configured model differs from the Coordinator's model (e.g., Desktop Coordinator is `Hydrogen`, while `design_plan` and `code_review` are set to `carbon`), Coordinator automatically spawns native Swarm workers (`architect`, `verifier`, `monitor`) pinned via `model="<configured model>"`. (Tip: use a `low` / `medium` tier like `"gemini-4-hydrogen-low"` or `"Gemini Helium (Medium)"` for `monitor` to save quota.)
  - **No Mixing Native & External Profiles in Failover Arrays**: Multi-agent failover (`"agents": ["primary", "backup"]`) runs inside the `swarm-worker.mjs` Node.js process, which cannot spawn Desktop native conversations. Every profile in a multi-element `"agents"` list **must be an external CLI** (`codex`, `agy`, or `claude`); native `backend: "antigravity"` profiles must be used alone (e.g. `"agents": ["carbon"]`).
  - **`tasks.context_compact` Requires External CLI Profiles**: Because compaction runs synchronously inside `swarm-worker.mjs` before launching the next CLI session, `context_compact.agents` must only list external CLI profiles (e.g. `["agy_tester", "sol"]`). To use Gemini Helium/Hydrogen for compaction, configure it via `backend: "agy"` rather than `backend: "antigravity"`.
  - **`tasks.monitor` Requires Native Antigravity Profiles**: Because `monitor` relies on Antigravity's built-in `schedule` and `swarm(action="status")` board tools, `monitor.agents` must only use `backend: "antigravity"`.
  - **CLI-Only Task Fields**: Task `"sandbox"` applies only to `codex` / `claude` (`agy` runs headless without `sandbox`) and is safely ignored when a task routes to `backend: "antigravity"`.
- **`workflows` (Configurable Workflow Presets & Round Caps)**:
  - Ships with 9 built-in presets (`plan-s/m/l`, `dev-s/m/l`, `fix-s/m/l`; existing `profiles.json` files without `workflows` fall back to built-in defaults automatically). Toggle stages, add custom presets, or set round limits directly in the **Workflows** tab.
  - **Round Caps (`null` = `∞`, `1..99` = `×N`) & Compile-Green (`exit 0`) Merge Floor**:
    - `null` (`∞` in UI): iterate `plan_review`, `test_regression`, or `code_review` until zero defects remain.
    - Integer `N` (`×N` in UI): execute at most `N` rounds. When `×N` is reached, Hybrid Swarm avoids subjective circuit-breakers: as long as production code passes its **minimal compile / static-check gate (`exit 0`)**, it proceeds to merge/wrap-up and transparently reports any residual failing edge tests; merge is halted only if compilation itself fails (`exit != 0`).

### 4. Validate Your Setup

```powershell
$r = "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs"
node $r doctor  # Verify CLIs, models, API keys, extends inheritance, failover chains, and continuity
node $r tasks   # Print the live Markdown routing table
```

---

## Usage

In Antigravity, start `/swarm` using any of the **4 orthogonal `#tag` levels** to control workflow selection and dynamic tier-shifting:

| Tag Mode | Example | Tier Selection & Adaptive Shifting |
| :--- | :--- | :--- |
| **No tag (Full Auto)** | `/swarm Use hybrid-swarm to <feature or bug>` | Coordinator infers category (`plan`/`dev`/`fix`) and starting tier, and **dynamically upgrades/downgrades** mid-run if actual blast radius differs |
| **Category tag (`#plan` / `#dev` / `#fix`)** | `/swarm #fix <bug symptoms>`<br>`/swarm #dev <feature>` | Locks category (equivalent to `#fix-a`), auto-selects initial S/M/L tier, and allows **dynamic mid-run tier shifting** |
| **Anchored Adaptive (`#<id>-a`)** | `/swarm #fix-s-a <bug>`<br>`/swarm #dev-l-a <feature>` | Starts from your chosen `<id>` preset, but **dynamically shifts tier** if triage/implementation reveals a larger or smaller blast radius (completed stages never re-run) |
| **Strict Preset (`#<id>`)** | `/swarm #fix-s <known 1-file fix>`<br>`/swarm #dev-m <feature>` | **Strictly locks** to `<id>`'s configured stages and `×N` / `∞` round caps from start to finish |

### CLI Commands Reference

```powershell
$r = "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs"

node $r doctor                                 # Preflight health check
node $r profiles                               # Show agents model pool (API keys masked)
node $r tasks                                  # Print live Agent (CLI) + LLM + Continuity Markdown table
node $r active [--tail 5]                      # Show live running external CLI workers + last 5 events
node $r ledgers                                # List tracked Swarm session ledgers
node $r cleanup --swarm-id <ID> --dry-run      # Preview sessions belonging to <ID>
node $r cleanup --swarm-id <ID> --purge-runs   # Delete ONLY <ID>'s Codex/Claude/agy sessions + logs
```

---

## License

[MIT](./LICENSE)
