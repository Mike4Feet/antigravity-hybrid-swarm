English | [简体中文](./README.zh-CN.md)

# Antigravity Hybrid Swarm

A zero-dependency **Antigravity Plugin** that connects **Antigravity Swarm** with external **Codex CLI**, **Claude Code CLI (`claude`)**, and **Antigravity CLI (`agy`)** workers, allowing different agents and LLMs to collaborate on a single task in isolated Git worktrees.

---

## Features

- **Two-Layer Table-Driven Config (`agents` + `tasks`)**: Define your CLI runtimes / LLMs once under `agents` and route each lifecycle stage (`design_plan`, `plan_review`, `implement`, `test_regression`, `fix_test_failure`, `code_review`, `fix_review_defect`, `monitor`) under `tasks`. Changing a model or reassigning a stage only requires editing `profiles.json`.
- **Tri-Backend External CLI Support**:
  - **Codex CLI (`codex exec` / `codex exec resume`)**: Per-task sandbox isolation (`read-only` for plan review, `workspace-write` for coding/fixes) and cross-model `resume` (e.g., primary coding model hands off its full session context to a secondary fixing model).
  - **Claude Code CLI (`claude -p --output-format stream-json --verbose`)**: Supports native Claude subscription login (`claude auth`), direct Anthropic API keys, or third-party Anthropic-compatible proxies (`apiKey` / `authToken` / `baseUrl`), per-task `read-only` plan mode vs `workspace-write` mode, and cross-model `--resume`.
  - **Antigravity CLI (`agy` headless `stream-json`)**: Process-isolated `--settings` + environment injection so testing workers can use a separate Gemini API key or third-party Gemini-compatible endpoint without touching your Desktop App OAuth account or global `~/.gemini/antigravity-cli/settings.json`.
- **Live Progress & 0-Token Watchdog**:
  - `active --tail 5` streams real-time step counts, decoded command previews, and the latest 5 timestamped progress lines for the 5-minute Monitor without waking sleeping workers.
  - Built-in Node.js Idle Watchdog kills genuinely hung subprocess trees (`exit 124`) with 0 LLM token overhead.
- **Isolated Session Cleanup (`--swarm-id`)**: Every external CLI session opened by a Swarm is tracked in a per-task ledger so `cleanup --swarm-id <ID>` removes only that Swarm's temporary Codex / Claude Code / `agy` sessions without touching unrelated or manual chats.

---

## Prerequisites

- **Antigravity App** (with built-in Swarm enabled)
- **Node.js >= 18** (no `npm install` required)
- One or more external CLIs referenced by your active `tasks` in `profiles.json` (unused CLIs are optional and will not fail `doctor`):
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

- **`agents`**: Configure the exact LLM slug and reasoning `effort` for each profile (`neon`, `helium`, `astra`, `sol`, `agy_tester`, `claude_sonnet`), or add your own custom sub-agents (standalone or inheriting an existing profile via `"extends": "<parent>"`):
  ```json
  "claude_opus": {
    "extends": "claude_sonnet",
    "model": "opus",
    "effort": "high"
  }
  ```
  - **`claude` profiles**: Leave `apiKey` and `baseUrl` empty to use your native Claude Code subscription login (`claude auth`), or set `apiKey` (or `authToken`) and optional `baseUrl` directly in `profiles.json` for Anthropic API / third-party Anthropic-compatible gateways. Env overrides (`SWARM_CLAUDE_API_KEY`, `SWARM_CLAUDE_AUTH_TOKEN`, `SWARM_CLAUDE_BASE_URL`, or fallback `ANTHROPIC_*`) are also supported automatically.
  - **`agy` profiles**: Fill `apiKey` and `baseUrl` directly in `profiles.json` (takes effect immediately, no App restart needed), or leave them empty and set `SWARM_AGY_API_KEY` / `SWARM_AGY_BASE_URL` (or fallback `GEMINI_API_KEY` / `GOOGLE_GEMINI_BASE_URL`). Leave `baseUrl` blank for the official Google Gemini API, or set your Gemini-compatible proxy root URL (without trailing `/v1beta`).
  - Precedence for both `agy` and `claude`: `CLI flags > SWARM_* env > profiles.json > generic fallback env`.
- **`tasks`**: Map any lifecycle stage (or custom task) to any profile under `agents`. For example, set `"implement": { "agent": "claude_sonnet", ... }` to run coding with Claude Code CLI.

### 4. Validate Your Setup

```powershell
$r = "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs"
node $r doctor  # Verify CLIs, models, API key, extends inheritance, and task references
node $r tasks   # Print the live Agent (CLI) + LLM Markdown routing table
```

---

## Usage

In Antigravity, start a Swarm with a single prompt — Coordinator automatically reads your live `profiles.json` and orchestrates the full pipeline:

- **Full pipeline (design review → dev → test/regression → code review → fix → merge & cleanup)**:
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
node $r tasks                                  # Print live Agent (CLI) + LLM Markdown routing table
node $r active [--tail 5]                      # Show live running external CLI workers + last 5 events
node $r ledgers                                # List tracked Swarm session ledgers
node $r cleanup --swarm-id <ID> --dry-run      # Preview sessions belonging to <ID>
node $r cleanup --swarm-id <ID> --purge-runs   # Delete ONLY <ID>'s Codex/Claude/agy sessions + logs
```

---

## License

[MIT](./LICENSE)
