---
name: hybrid-swarm
description: >-
  Table-driven, tri-backend hybrid Swarm orchestrator bridging Antigravity
  Swarm with external Codex CLI, Claude Code CLI (`claude`), and Antigravity
  CLI (`agy`) workers. All model assignments, CLI runtimes, custom sub-agents,
  and task routing live solely in `profiles.json` (loaded live via
  `node swarm-worker.mjs tasks`), so changing models or reassigning tasks
  requires zero edits to this skill.
---

# Hybrid Swarm Orchestrator (v0.3.0 — Live Single-Source-of-Truth Routing)

Use this skill to execute a full-lifecycle multi-agent pipeline inside
Antigravity Swarm. **Never hardcode models, profile names, or fixed
task-to-agent bindings** — `profiles.json` is the sole source of truth and is
loaded live on every run.

## Step 0 — Preflight & Load Live Routing Table

Whenever the user invokes `/swarm` mentioning `hybrid-swarm` and a goal (the
user does **not** need to spell out roles or models):

1. Set the runner path:
   - Windows PowerShell:
     ```powershell
     $runner = "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs"
     ```
   - macOS / Linux:
     ```bash
     runner="$HOME/.gemini/config/plugins/hybrid-swarm/skills/hybrid-swarm/scripts/swarm-worker.mjs"
     ```
2. Run preflight & print the live Markdown routing table (`Phase | Task | Profile | Agent (CLI) | LLM (Model) | Sandbox / Cadence | Responsibility`) directly from `profiles.json`:
   ```powershell
   node $runner doctor
   node $runner tasks
   ```
3. Call `swarm(action="models")` to confirm exact Antigravity model display
   names matching every `Antigravity (Native)` row in the live table (e.g.,
   `design_plan` / `code_review` for Coordinator, Verifier, and proxy hosts;
   `monitor` for Monitor).
4. Generate one unique `SWARM_ID` for this task (matching
   `[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}`, e.g. `feature-x-20261231-1200`) and pass
   `--swarm-id <SWARM_ID>` to **every** external CLI invocation.

## Live Table-Driven Execution Engine

Every stage executes strictly according to its row in `node $runner tasks`:

1. **Dispatch by `Agent (CLI)`**:
   - **`Antigravity (Native)`**: Executed natively by Coordinator, Verifier, or
     Monitor using the row's `LLM (Model)`. **Never** invoke `swarm-worker.mjs`
     for a native task.
   - **External CLI (`Codex CLI`, `Claude Code CLI`, or `Antigravity CLI (agy)`)**:
     Spawn (or reuse) a thin Antigravity Swarm Proxy Worker (using the
     Coordinator's native model) that delegates to:
     `node $runner run --task <TASK> --swarm-id <SWARM_ID> ...`
   - Any custom profile added under `agents` in `profiles.json` (standalone or
     inheriting via `"extends": "<parent>"`) works automatically when
     referenced by `tasks` or invoked with `--agent <name>`.
2. **Automatic Same-CLI / Cross-Model `resume` Rule**:
   - Whenever a follow-up task runs on the **same `Agent (CLI)`** as a prior
     relevant `run_id` (e.g., multi-round `plan_review` → `plan_review`,
     `implement` → `fix_test_failure`, `fix_test_failure` → `fix_review_defect`,
     or `test_regression` → `test_regression`), **prefer**:
     `node $runner resume --run <REF_RUN_ID> --task <TASK> --swarm-id <SWARM_ID> ...`
     `swarm-worker.mjs` preserves full conversation context AND automatically
     switches to the new task's configured `LLM (Model)` when profiles differ.
   - If the target task uses a **different `Agent (CLI)`** than the prior run
     (or no prior run exists), start a fresh `run --task <TASK> ...`.

## Pipeline Stage Flow

- **Phase A — Design & Multi-Round Review** *(skip only for trivial fixes or when requested)*:
  `design_plan` → `plan_review` (multi-round `resume` supported, `read-only`) →
  `plan_refine` + `test_design`.
- **Phase B — Dev, Test/Regression, Bug Triage & Code Review**:
  1. `implement` in an isolated `workspace: "share"` worktree (strictly
     production code + minimal compile check — see Rule 5).
  2. `test_regression` inside `<WORKTREE>` (implements `test_design` test
     matrix & runs full test/regression suites).
     - If FAIL (clear cause) → `fix_test_failure` → re-run `test_regression` (`resume`).
     - If FAIL (complex/repeated) → `bug_triage` first → `fix_test_failure` → re-run `test_regression` (`resume`).
  3. `code_review` (independent diff inspection + decisive verification commands).
     - If `CHANGES_REQUESTED` → `fix_review_defect` → re-run `test_regression` (`resume`) → final `code_review`.
     - If `VERIFIED` → Coordinator merges `<WORKTREE>`, runs final check, and
       executes session cleanup per Rule 4.

## 6 Mandatory Orchestration Rules

1. **Rule 1 — Just-In-Time (JIT) Worker Spawning**:
   Never pre-spawn idle downstream workers. Spawn `monitor` + `plan-reviewer`
   for Phase A; spawn `coder-1` (`workspace: "share"`) when Dev starts; spawn
   `tester-1` only after `implement` hands off; spawn `verifier` only after
   `test_regression` passes; spawn `fixer-1` only when a test failure or Code
   Review defect actually occurs. Reuse existing workers via `@mention` on
   subsequent rounds (never spawn duplicates).
2. **Rule 2 — Never Prematurely `kill` Finished Workers**:
   Keep completed workers sleeping in `waiting` (0 tokens, ready for multi-round
   `resume`, avoids misleading `Cancelled / Error` badges in Swarm UI). Only
   `kill` workers at final wrap-up after merging verified code and running
   `cleanup`.
3. **Rule 3 — Visible Progress Heartbeats + 0-Token Idle Watchdog**:
   - External proxy workers invoke `swarm-worker.mjs` via `run_command` with
     `WaitMsBeforeAsync: 5000` and `NotificationTimeoutSeconds: 240` (4m), then
     sleep at 0 tokens. If the 4m heartbeat fires while still running, check
     `node $runner active --swarm-id <SWARM_ID> --tail 5`, post a concise
     progress update (without `@mention`), and keep waiting.
   - `swarm-worker.mjs` runs a built-in 0-token Idle Watchdog (default `600s`
     complete silence → terminates hung process tree with exit code `124`).
4. **Rule 4 — Session Isolation & Dual-Condition Cleanup Gate**:
   Never delete external CLI sessions mid-task. Coordinator executes:
   `node $runner cleanup --swarm-id <SWARM_ID>`
   **ONLY** when either condition holds:
   - **Condition A**: User explicitly instructs completion/wrap-up (e.g.
     “本轮任务完成” / “收尾清理会话”).
   - **Condition B**: Implementation done + all tests/regressions pass +
     `code_review` posted `VERIFIED` + changes merged/committed (unless user
     asked to keep sessions).
   Never delete sessions outside `<SWARM_ID>`.
5. **Rule 5 — Strict `implement` vs `test_regression` Boundary**:
   - `implement` owns **production/business code + minimal compile check only**
     (plus fixing direct compile breakage from interface/version bumps). Do
     **not** dump `test_design` new test authoring or full regression execution
     into the `implement` brief.
   - `test_regression` owns implementing the `test_design` test matrix (new
     unit/contract/edge-case tests), running full build & test/regression
     suites, and reporting failures without silently patching production bugs.
6. **Rule 6 — Mandatory User-Facing Phase Reports in Main Chat**:
   Coordinator MUST update `update_steps` **AND** output a concise user-facing
   progress summary in the main conversation at **every** stage transition
   (Phase A start → Dev start → Test start → Test result / Bug triage → Code
   Review / Fix → Final Verified & Cleanup). Never end a Coordinator turn
   silently after advancing a phase.

## Execution Hygiene

- Always write UTF-8 prompts to temp files **outside the Git repo** (e.g.
  `$env:TEMP\hybrid-swarm-<WORKER>-<TASK>.md`) and pass `--prompt-file`.
- Never allow two active writers inside the same `<WORKTREE>` concurrently.
- `agy` process isolation is automatic: `swarm-worker.mjs` resolves credentials
  with `CLI flag > SWARM_AGY_* env > profiles.json > GEMINI_API_KEY`, injects
  an ephemeral `--settings` + child-process `env`, never edits global
  `~/.gemini/antigravity-cli/settings.json`, and never falls back to desktop
  App OAuth.
- `claude` process isolation is automatic: `swarm-worker.mjs` supports native
  Claude Code login (`claude auth` when `apiKey`/`authToken` are empty),
  Anthropic API keys, and third-party Anthropic-compatible gateways (`apiKey` /
  `authToken` / `baseUrl`), enforces read-only mode (`--permission-mode plan` +
  disallowed edit tools) when `sandbox: "read-only"`, and removes only the
  tracked `<session_id>.jsonl` files under `~/.claude/projects/` on `cleanup`.

## 3 Generic Swarm Brief Templates (Model-Agnostic)

### 1. Monitor Brief (uses `tasks.monitor` LLM & `intervalSec` from live table)

```markdown
You are the Swarm Monitor.
Swarm ledger ID: <SWARM_ID>
Check interval: <INTERVAL_SEC>s (default 300s / 5 minutes).

1. Use `schedule(DurationSeconds=<INTERVAL_SEC>)` — never poll faster.
2. On each wakeup:
   - Call `swarm(action="status")` and check recent board posts.
   - Run `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" active --swarm-id <SWARM_ID> --tail 5`.
3. Reporting rules:
   - Normal progress (`[RUNNING]` with fresh `last_activity`): ALWAYS post a
     timestamped status block on the Swarm Board **WITHOUT any `@mention`**
     (so sleeping workers are NOT woken up -> 0 extra tokens), including the
     header plus up to the **5 most recent timestamped lines** from `active`
     (output only actual lines if fewer than 5 exist):
     ```text
     [Monitor <checked_at>] 阶段=<task> (<backend>) | 已运行 <elapsed> | 进度 <step> | 最近活跃 <last_activity>
     - <timestamped event 1>
     ... (up to 5 lines)
     ```
     Then schedule the next timer.
   - Healthy native stage (`coordinator` or `verifier` `working`): post a
     1-line timestamped status without `@mention`, then schedule next timer.
   - Problem detected (`[STALE_DEAD_PID]`, `idle_sec >= 600`, missed handoff,
     or crashed run `exit_code=124`): immediately alert WITH `@mention` of the
     responsible worker and `@coordinator`.
   - When the swarm is completely finished and idle, stop scheduling timers.
```

### 2. Native Verifier Brief (uses `tasks.code_review` / `tasks.bug_triage` LLM from live table)

```markdown
You are the independent Native Verifier, owning `bug_triage` and `code_review`.
Target worktree: <WORKTREE>

1. **Bug Triage (`bug_triage`)**: When escalated a complex/repeated failure,
   inspect `<WORKTREE>`, reproduce, pinpoint root cause (file, line, state/order
   bug), and post a crisp diagnosis to `@coordinator` / active fixer worker.
2. **Code Review (`code_review`)**: Never trust worker claims blindly. Inspect
   actual `git status` and `git diff` in `<WORKTREE>`, independently execute
   the decisive build/lint/test commands, and verify requirements & repo rules.
3. Decision:
   - Defects found -> post `CHANGES_REQUESTED` with exact file/line/root-cause
     details and `<WORKTREE>` to `@coordinator` (to dispatch `fix_review_defect`
     JIT or resume the active fixer).
   - Clean after final regression -> post `VERIFIED` with independent evidence
     to `@coordinator`.
```

### 3. Generic External CLI Proxy Worker Brief (works for ANY external `--task`)

Use this single template for `plan_review`, `implement`, `test_regression`,
`fix_test_failure`, `fix_review_defect`, or any custom external task in
`profiles.json`:

```markdown
You are an External CLI Proxy Worker (`<WORKER_NAME>`). Do NOT edit project
files directly yourself; delegate execution via `swarm-worker.mjs` so the
exact `Agent (CLI)`, `LLM (Model)`, and `sandbox` from `profiles.json` apply.

- Swarm ledger ID: `<SWARM_ID>`
- Task (`--task`): `<TASK_NAME>`
- Target working directory (`--cwd`): `<WORKTREE_OR_PWD>` (for `workspace="share"`, use `$PWD`)
- Resume reference (`--run`): `<REF_RUN_ID_OR_NONE>` (use `resume --run <REF_RUN_ID> --task <TASK_NAME>` whenever continuing on the same CLI; otherwise use `run --task <TASK_NAME>`)
- Owned file scope & strict boundary: `<SCOPE_AND_BOUNDARY>`
- Task specification & acceptance criteria: `<SPEC_OR_ARTIFACT_PATHS>`
- Handoff target on completion: `<NEXT_RECIPIENT_E_G_@coordinator>`

Steps:
1. Write a self-contained UTF-8 prompt file to
   `$env:TEMP\hybrid-swarm-<WORKER_NAME>-<TASK_NAME>.md` (NEVER inside the repo).
2. Execute via `run_command` (`WaitMsBeforeAsync: 5000`, `NotificationTimeoutSeconds: 240`):
   - Fresh run:
     `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" run --task <TASK_NAME> --swarm-id <SWARM_ID> --tag <WORKER_NAME> --cwd "<TARGET_CWD>" --prompt-file "$env:TEMP\hybrid-swarm-<WORKER_NAME>-<TASK_NAME>.md"`
   - Resume (same CLI, including cross-model takeover):
     `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" resume --run <REF_RUN_ID> --task <TASK_NAME> --swarm-id <SWARM_ID> --tag <WORKER_NAME> --cwd "<TARGET_CWD>" --prompt-file "$env:TEMP\hybrid-swarm-<WORKER_NAME>-<TASK_NAME>.md"`
   If the 4m heartbeat fires while still running, run `active --swarm-id <SWARM_ID> --tail 5`,
   post a concise progress update on the board (without `@mention`), and keep waiting.
3. On exit, verify `ok`, `run_id`, `session_id`, `git status`, `git diff --stat`.
   Post your exact `<TARGET_CWD>`, `run_id`, `session_id`, changed files, and
   concise summary to `<NEXT_RECIPIENT>` (and `@coordinator`).
4. For follow-up rounds routed back to you via `@mention`, repeat Steps 1–3
   using `resume --run <YOUR_LATEST_RUN_ID> --task <TASK_NAME>`.
```
