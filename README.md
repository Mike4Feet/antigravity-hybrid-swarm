# Antigravity Hybrid Swarm (`hybrid-swarm`)

A zero-dependency **Antigravity Plugin** that turns **Antigravity Swarm** into a **multi-backend, multi-model engineering pipeline** — combining **Antigravity** (Coordinator, Architect, Independent Code Reviewer, Monitor) with external **Codex CLI** and **Antigravity CLI (`agy`)** workers running in isolated Git worktrees.

---

## Why This Plugin?

Native Antigravity Swarm gives you isolated Git worktrees (`workspace: "share"`), a shared message board, and reactive background task wakeup — while external CLIs like **Codex CLI** or a separately authenticated **Antigravity CLI (`agy`)** let you bring different frontier models or custom Gemini-compatible APIs into the same workflow.

**Hybrid Swarm** bridges them cleanly without brittle synchronous MCP timeouts:

- **Two-Layer Decoupled Config (`agents` + `tasks`)**:
  - Change a model, reasoning effort, or API endpoint **once** in `agents` — every task referencing it updates automatically.
  - Reassign any lifecycle stage (`plan_review`, `implement`, `test_regression`, `fix_review_defect`, etc.) in **one line** under `tasks`.
  - Enforce **per-task sandbox isolation** (e.g., `plan_review` runs strictly `read-only` while `implement` runs `workspace-write`).
- **Process-Isolated `agy` Auth (Zero Account Conflict)**:
  - Keep your **Antigravity Desktop App** signed in with your official Google account while your `agy` testing worker routes through a separate **Gemini API key or custom Gemini-compatible endpoint**.
  - Dynamically injects an ephemeral `--settings` file and child-process `env` — never touches `~/.gemini/antigravity-cli/settings.json` and never falls back to your official OAuth account.
  - API keys are passed in memory only and masked across all logs and run artifacts.
- **Full Multi-Turn & Cross-Model Context (`resume --run`)**:
  - Both Codex (`codex exec resume`) and `agy` (`--conversation`) preserve full conversation memory and prompt cache across multi-round plan reviews, test-failure fixes, and post-review regressions.
  - `fixer-1` (`sol`) can seamlessly take over `coder-1`'s (`astra`) Codex session via cross-model `resume --run <CODER_RUN_ID> --task fix_test_failure|fix_review_defect`, keeping full development context while offloading fixes to the secondary model.
- **Zero-Token Idle Watchdog + Live Progress Tracking (`active`)**:
  - Built-in Node.js watchdog monitors stdout/stderr activity with **0 LLM tokens**, killing genuinely hung process trees (`exit 124`) without false-killing long builds/tests.
  - `active` command reports real-time elapsed time, last activity age, and latest tool/command event for both Proxy Worker heartbeats and the 5-minute Monitor.
- **Just-In-Time (JIT) Spawning & Isolated Session Cleanup (`--swarm-id`)**:
  - Workers spawn only when upstream stages produce work (clean Swarm UI, no premature idle workers).
  - Every external CLI session opened by a Swarm is atomically tracked under `--swarm-id <SWARM_ID>` so final `cleanup --swarm-id <SWARM_ID>` deletes **only** that task's temporary Codex/`agy` sessions without ever touching unrelated or manual chats.

---

## Default Pipeline Architecture

```text
Phase A — Design & Multi-Round Plan Review (optional for tiny tasks)
  Coordinator (Antigravity Neon)  ──► design_plan
        │
        ▼
  plan-reviewer (Codex CLI, read-only, multi-round resume) ──► plan_review
        │
        ▼
  Coordinator (Antigravity Neon)  ──► plan_refine + test_design

Phase B — JIT Dev, Test/Regression, Bug Triage & Code Review
  coder-1 (Codex CLI `astra`, workspace="share") ──► implement (production code + compile check only)
        │
        ▼
  tester-1 (agy CLI + Gemini/3rd-party API) ──► test_regression (implements test_design & runs suites)
        ├─ FAIL (clear)   ──► fixer-1 (Codex CLI `sol`, cross-model `resume`) ──► tester-1 (`resume`)
        ├─ FAIL (complex) ──► Neon `bug_triage` ──► fixer-1 (`sol`, `resume`) ──► tester-1 (`resume`)
        ▼ PASS
  verifier (Antigravity Neon) ──► Independent Code Review (`code_review`)
        ├─ CHANGES_REQUESTED ──► fixer-1 (Codex CLI `sol`, `resume`) ──► tester-1 (`resume`) ──► verifier
        ▼ VERIFIED
  Coordinator merges verified worktree & runs `cleanup --swarm-id <SWARM_ID>`

Ops (Background)
  monitor (Antigravity Helium) posts last 5 timestamped progress lines via `active --tail 5` every 5 minutes (no `@mention` on healthy heartbeats -> 0 extra Neon tokens)
```

---

## Prerequisites

- **Antigravity App** (with built-in Swarm enabled)
- **Node.js >= 18** (zero external npm dependencies)
- **Codex CLI** (`codex` available on `PATH`, logged in / configured)
- **Antigravity CLI** (`agy` available on `PATH`) + a Gemini API key (or Gemini-compatible endpoint) for the `agy_tester` role

---

## Installation

1. Clone this repository into your Antigravity global plugins directory as `hybrid-swarm`:

   **Windows (PowerShell):**
   ```powershell
   git clone https://github.com/Mike4Feet/antigravity-hybrid-swarm.git "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm"
   ```

   **macOS / Linux:**
   ```bash
   git clone https://github.com/Mike4Feet/antigravity-hybrid-swarm.git ~/.gemini/config/plugins/hybrid-swarm
   ```

2. Copy the example configuration to your local private `profiles.json` (automatically git-ignored):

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

3. Edit `skills/hybrid-swarm/profiles.json`:
   - Set your preferred Codex model slugs under `agents.astra.model` and `agents.sol.model` (run `codex` or inspect `~/.codex/models_cache.json` for slugs available in your setup).
   - Set `agents.agy_tester.model`, `apiKey`, and `baseUrl` (leave `baseUrl` empty for Google AI Studio, or provide your Gemini-compatible root URL without trailing `/v1beta`).
   - *Alternative*: leave `apiKey` / `baseUrl` empty in `profiles.json` and set `SWARM_AGY_API_KEY` / `SWARM_AGY_BASE_URL` environment variables instead. Precedence is:
     `CLI flags > SWARM_AGY_* env > profiles.json > GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL`.

4. Verify your setup:

   ```powershell
   $r = "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs"
   node $r doctor
   node $r profiles
   node $r tasks
   ```

Antigravity automatically discovers global plugins on disk — no manual build step is required.

---

## Usage

Once `doctor` exits `0`, just invoke `/swarm` in Antigravity with a single sentence — Coordinator automatically reads your `profiles.json` and orchestrates the full pipeline:

- **Full pipeline (with design review)**:
  > `/swarm Use hybrid-swarm to implement <your feature or issue>`
- **Skip design phase (for small bug fixes)**:
  > `/swarm Use hybrid-swarm (skip design phase) to fix <bug description>`

### Useful Runner Commands

```powershell
$r = "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs"

node $r doctor                                 # Check binaries, models, API key & task routing
node $r profiles                               # Show agents model pool (API keys masked)
node $r tasks                                  # Show phase-grouped task routing table
node $r active                                 # Show live running external CLI workers & last event
node $r ledgers                                # List tracked Swarm session ledgers
node $r cleanup --swarm-id <ID> --dry-run      # Preview external CLI sessions to delete
node $r cleanup --swarm-id <ID> --purge-runs   # Delete ONLY this Swarm's Codex/agy sessions + logs
```

---

## Security & Privacy Notes

- `skills/*/profiles.json` is listed in `.gitignore` so your personal API keys, endpoints, and custom model slugs are never committed.
- `swarm-worker.mjs` never writes your API key into `agy-settings.json`, `result.json`, `events.jsonl`, or terminal logs.
- `cleanup` strictly validates UUIDs and `--swarm-id` format (blocking path traversal and refusing broad unscoped deletion).

## License

MIT
