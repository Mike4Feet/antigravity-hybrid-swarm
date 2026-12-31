English | [简体中文](./README.zh-CN.md)

# Antigravity Hybrid Swarm

A zero-dependency **Antigravity Plugin** that connects **Antigravity Swarm** with external **Codex CLI**, **Claude Code CLI (`claude`)**, and **Antigravity CLI (`agy`)** workers, allowing different agents and LLMs to collaborate on a single task in isolated Git worktrees.

---

## Features

- **Two-Layer Table-Driven Config (`agents` + `tasks`)**: Define your CLI runtimes / LLMs once under `agents` and route each lifecycle stage (`design_plan`, `plan_review`, `test_design`, `implement`, `test_regression`, `fix_test_failure`, `code_review`, `fix_review_defect`, `context_compact`, `monitor`) under `tasks`. Changing models or reassigning tasks only requires editing `profiles.json`.
- **Ordered Multi-Agent Failover (`tasks.<task>.agents: ["agentA", "agentB"]`)**:
  - **Startup Failover**: If `agentA` is unavailable at startup (HTTP 404, auth/quota limit, missing CLI), `swarm-worker.mjs` immediately switches to `agentB`.
  - **Mid-Run Failover with Compaction**: If `agentA` fails mid-run after making partial progress, `swarm-worker.mjs` automatically runs `tasks.context_compact` to summarize `agentA`'s partial progress and live Git changes, then hands off seamlessly to `agentB` in a fresh session.
  - Unauthorized ad-hoc `--agent` overrides outside `tasks.<task>.agents` are blocked automatically.
- **Smart Context Compaction (`contextContinuity: "auto" | "compact" | "resume"`)**:
  - Avoids massive cold-cache token spikes when resuming long-idle or cross-model/cross-CLI sessions.
  - In `"auto"` mode (default), warm same-CLI + same-model sessions within `compactCacheTtlSec` (`300s`) use native `resume`, while expired caches or cross-model / cross-CLI handoffs use a lightweight `context_compact` model (such as Gemini Helium / Flash) to distill prior lineage + live Git state into a compact fresh session.
- **Tri-Backend External CLI Support**:
  - **Codex CLI (`codex exec` / `codex exec resume`)**: Per-task `read-only` vs `workspace-write` sandboxes.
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

- **`contextContinuity` & `compactCacheTtlSec`**:
  - `"auto"` (recommended default): native `resume` while prompt cache is warm (`<= 300s`, same CLI & model); otherwise compacts via `tasks.context_compact` into a clean session.
  - `"compact"`: always compact prior run lineage via `tasks.context_compact` into a fresh session.
  - `"resume"`: always use native CLI `resume` on the same CLI (auto-compacts only across different CLIs).
  - Individual tasks can override this with `"continuity": "auto" | "compact" | "resume" | "fresh"`.
- **`agents`**: Configure each profile's `backend`, `model`, `effort`, and optional `apiKey` / `baseUrl`, or derive sub-agents via `"extends": "<parent>"`:
  ```json
  "claude_opus": {
    "extends": "claude_sonnet",
    "model": "opus",
    "effort": "high"
  }
  ```
- **`tasks`**: Route each stage to an ordered `"agents": ["primary", "backup"]` list:
  ```json
  "implement": {
    "agents": ["astra", "claude_sonnet"],
    "phase": "dev",
    "sandbox": "workspace-write",
    "description": "Primary production code implementation"
  }
  ```

### 4. Validate Your Setup

```powershell
$r = "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs"
node $r doctor  # Verify CLIs, models, API keys, extends inheritance, failover chains, and continuity
node $r tasks   # Print the live Markdown routing table
```

---

## Usage

In Antigravity, start a Swarm with a single prompt — Coordinator automatically reads your live `profiles.json` and orchestrates the pipeline:

- **Full pipeline (design review → minimal test checklist → dev → targeted test → code review → fix → merge & cleanup)**:
  ```text
  /swarm Use hybrid-swarm to implement <your feature or issue>
  ```
- **Skip design phase (for small bug fixes)**:
  ```text
  /swarm Use hybrid-swarm (skip design phase) to fix <bug description>
  ```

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
