---
name: hybrid-swarm
description: >-
  Table-driven, tri-backend hybrid Swarm orchestrator bridging Antigravity
  Swarm with external Codex CLI, Claude Code CLI (`claude`), and Antigravity
  CLI (`agy`) workers. Supports ordered multi-agent failover (`agents: [A, B]`)
  and automatic cold-cache / mid-run context compaction (`context_compact`).
  All model assignments, CLI runtimes, custom sub-agents, and task routing live
  solely in `profiles.json` (loaded live via `node swarm-worker.mjs tasks`).
---

# Hybrid Swarm Orchestrator (v0.3.1 — Live Single-Source-of-Truth Routing)

Use this skill to execute a full-lifecycle multi-agent pipeline inside
Antigravity Swarm. **Never hardcode models, profile names, fallback agents, or
fixed task-to-agent bindings** — `profiles.json` is the sole source of truth and
is loaded live on every run.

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
2. Run preflight & print the live Markdown routing table (`Phase | Task | Profile(s) | Agent (CLI) | LLM (Model) | Continuity | Sandbox / Cadence | Responsibility`) directly from `profiles.json`:
   ```powershell
   node $runner doctor
   node $runner tasks
   ```
3. Call `swarm(action="models")` to confirm exact Antigravity model display
   names matching every `Antigravity (Native)` row in the live table.
4. Generate one unique `SWARM_ID` for this task (matching
   `[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}`, e.g. `feature-x-20270101-1200`) and pass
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
   - **Ordered Multi-Agent Failover (`tasks.<task>.agents: [agentA, agentB, ...]`)**:
     Failover is handled **automatically inside `swarm-worker.mjs`** in a single
     command:
     - If `agentA` fails at startup (HTTP 404, auth/quota error, missing CLI),
       `swarm-worker.mjs` immediately switches to `agentB`.
     - If `agentA` fails mid-run after partial progress, `swarm-worker.mjs`
       automatically invokes `tasks.context_compact` to compress partial
       progress + live Git state and hands off to `agentB` in a clean session.
     - **NEVER pass `--agent` to override or invent ad-hoc fallbacks**
       (`swarm-worker.mjs` blocks unauthorized `--agent` overrides). If
       `swarm-worker.mjs` exits non-zero after exhausting all configured
       `agents` for a task, stop and report the exact error to the user.
2. **Smart Context Continuity (`auto` | `compact` | `resume` | `fresh`)**:
   - For follow-up rounds in the same workflow lineage (e.g., multi-round
     `plan_review` → `plan_review`, `design_plan` → `plan_refine`,
     `implement` → `bug_triage` / `fix_test_failure` → `fix_review_defect`, or
     `test_regression` → `test_regression`), invoke:
     `node $runner resume --run <REF_RUN_ID> --task <TASK> --swarm-id <SWARM_ID> ...`
   - `swarm-worker.mjs` automatically enforces the task's `Continuity` column
     (even across different models or different CLIs!):
     - `auto` (default): uses native CLI `resume` when same CLI + same LLM +
       within `compactCacheTtlSec` (warm prompt cache); automatically runs
       `tasks.context_compact` and starts a fresh clean session when cache TTL
       expired, or when switching models / CLIs (preventing 30M–50M cold-cache
       token snowballs).
     - `compact`: always compacts prior lineage via `tasks.context_compact` into
       a fresh clean session.
     - `resume`: prefers native CLI `resume` on the same CLI (auto-compacts
       only across incompatible CLIs).
     - `fresh` (default for `test_design`): **always** run as a fresh
       `node $runner run --task test_design ...` — NEVER `resume` from
       `plan_review` or `design_plan`.

## Pipeline Stage Flow

- **Phase A — Design, Review & Lightweight Test Checklist** *(skip only for trivial fixes or when requested)*:
  `design_plan` → `plan_review` (exhaustive code/IL/feasibility review,
  `read-only`) → `plan_refine` (absorbs all review findings into frozen plan) →
  `test_design` (**fresh run, fast minimal test checklist only — zero re-review**).
- **Phase B — Dev, Targeted Test, Bug Triage & Code Review**:
  1. `implement` in an isolated `workspace: "share"` worktree (strictly
     production code + minimal compile check — see Rule 6).
  2. `test_regression` inside `<WORKTREE>` (executes the minimal `test_design`
     checks).
     - If FAIL (clear cause) → `fix_test_failure` → re-run `test_regression`.
     - If FAIL (complex/repeated) → `bug_triage` first → `fix_test_failure` → re-run `test_regression`.
  3. `code_review` (independent diff inspection + decisive targeted verification).
     - If `CHANGES_REQUESTED` → `fix_review_defect` → re-run `test_regression` → final `code_review`.
     - If `VERIFIED` → Coordinator merges `<WORKTREE>`, runs final check, and
       executes session cleanup per Rule 4.

## 8 Mandatory Orchestration Rules

1. **Rule 1 — Just-In-Time (JIT) Worker Spawning**:
   Never pre-spawn idle downstream workers. Spawn each worker only when its
   stage actually begins, and reuse existing workers via `@mention` on follow-up
   rounds (never spawn duplicates).
2. **Rule 2 — Never Prematurely `kill` Finished Workers**:
   Keep completed workers sleeping in `waiting` (0 tokens, ready for follow-up
   rounds, avoids misleading `Cancelled / Error` badges in Swarm UI). Only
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
   Never delete external CLI sessions mid-task. Coordinator executes
   `node $runner cleanup --swarm-id <SWARM_ID>` **ONLY** when:
   - **Condition A**: User explicitly instructs completion/wrap-up; OR
   - **Condition B**: Implementation done + targeted tests pass + `code_review`
     posted `VERIFIED` + changes merged/committed (unless user asked to keep
     sessions).
   Never delete sessions outside `<SWARM_ID>`.
5. **Rule 5 — Strict `plan_review` vs `test_design` Boundary (No Re-Auditing, Minimal Tests Only)**:
   - `plan_review` **exclusively owns** all architecture, source-code call-site,
     and IL/binary feasibility reviews (including any implementation watch-outs),
     which `plan_refine` absorbs once into the final plan.
   - `test_design` MUST treat the refined plan as **frozen authoritative truth**:
     - **FORBIDDEN**: Do NOT re-audit or decompile IL/binaries, do NOT re-verify
       design feasibility, do NOT ask for or emit `Implementation Watch-Outs`,
       and do NOT `resume` the `plan_review` session (always run `test_design`
       fresh!).
     - **MINIMAL TEST SCOPE**: Must read and strictly obey the workspace's
       relevant testing/module skills (`AGENTS.md`, `.agents/skills/*/SKILL.md`).
       Output a **concise, fast checklist** (target ~80–200 lines) specifying
       **only** the minimal high-value tests for the changed code + a single
       non-redundant build/verification command sequence. Explicitly forbid
       full-suite or unrelated regression runs.
6. **Rule 6 — Strict `implement` vs `test_regression` Boundary**:
   - `implement` owns **production/business code + minimal compile check only**
     (plus fixing direct compile breakage from interface/version bumps). Do
     **not** dump `test_design` new test authoring or test execution into
     `implement`.
   - `test_regression` owns implementing the minimal `test_design` cases,
     running the targeted verification commands, and reporting failures without
     silently patching production bugs.
7. **Rule 7 — Declarative `tasks.<task>.agents` Routing Only (Zero Ad-Hoc `--agent` Switching)**:
   Never pass `--agent` in worker briefs or `swarm-worker.mjs` commands to work
   around model errors. Only `tasks.<task>.agents` in `profiles.json` defines
   authorized primary and backup agents. If all configured agents for a task
   fail, halt that stage and report the error to the user in the main chat.
8. **Rule 8 — Mandatory User-Facing Phase Reports in Main Chat**:
   Coordinator MUST update `update_steps` **AND** output a concise user-facing
   progress summary in the main conversation at **every** stage transition
   (Phase A start → Dev start → Test start → Test result / Bug triage → Code
   Review / Fix → Final Verified & Cleanup). Never end a Coordinator turn
   silently after advancing a phase.

## Execution Hygiene

- Always write UTF-8 prompts to temp files **outside the Git repo** (e.g.
  `$env:TEMP\hybrid-swarm-<WORKER>-<TASK>.md`) and pass `--prompt-file`.
- Never allow two active writers inside the same `<WORKTREE>` concurrently.
- `agy` and `claude` credential/settings isolation is automatic inside
  `swarm-worker.mjs` (`CLI flag > SWARM_* env > profiles.json > fallback env`).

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

### 2. Native Verifier Brief (when `bug_triage` or `code_review` is `Antigravity (Native)`)

```markdown
You are the independent Native Verifier, owning native `bug_triage` / `code_review`.
Target worktree: <WORKTREE>

1. **Bug Triage (`bug_triage`)**: When escalated a complex/repeated failure,
   inspect `<WORKTREE>`, reproduce minimally, pinpoint root cause (file, line,
   state/order bug), and post a crisp diagnosis to `@coordinator`.
2. **Code Review (`code_review`)**: Never trust worker claims blindly. Inspect
   actual `git status` and `git diff` in `<WORKTREE>`, independently execute
   the decisive targeted build/test commands, and verify requirements & repo rules.
3. Decision:
   - Defects found -> post `CHANGES_REQUESTED` with exact file/line/root-cause
     details and `<WORKTREE>` to `@coordinator`.
   - Clean after verification -> post `VERIFIED` with independent evidence to
     `@coordinator`.
```

### 3. Generic External CLI Proxy Worker Brief (works for ANY external `--task`)

Use this single template for any external task in `profiles.json`:

```markdown
You are an External CLI Proxy Worker (`<WORKER_NAME>`). Do NOT edit project
files directly yourself; delegate execution via `swarm-worker.mjs` using ONLY
`--task <TASK_NAME>` (NEVER pass `--agent`; `swarm-worker.mjs` automatically
handles `tasks.<TASK_NAME>.agents` failover and context compaction).

- Swarm ledger ID: `<SWARM_ID>`
- Task (`--task`): `<TASK_NAME>`
- Target working directory (`--cwd`): `<WORKTREE_OR_PWD>` (for `workspace="share"`, use `$PWD`)
- Continuity reference (`--run`): `<REF_RUN_ID_OR_NONE>` (use `run` when `NONE` or for `test_design`; use `resume --run <REF_RUN_ID>` when continuing a prior run — `swarm-worker.mjs` automatically chooses warm-cache resume vs `context_compact` fresh handoff)
- Owned file scope & strict boundary: `<SCOPE_AND_BOUNDARY>`
- Task specification & acceptance criteria: `<SPEC_OR_ARTIFACT_PATHS>`
- Handoff target on completion: `<NEXT_RECIPIENT_E_G_@coordinator>`

Steps:
1. Write a self-contained UTF-8 prompt file to
   `$env:TEMP\hybrid-swarm-<WORKER_NAME>-<TASK_NAME>.md` (NEVER inside the repo).
2. Execute via `run_command` (`WaitMsBeforeAsync: 5000`, `NotificationTimeoutSeconds: 240`):
   - Fresh run:
     `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" run --task <TASK_NAME> --swarm-id <SWARM_ID> --tag <WORKER_NAME> --cwd "<TARGET_CWD>" --prompt-file "$env:TEMP\hybrid-swarm-<WORKER_NAME>-<TASK_NAME>.md"`
   - Continuation (same or cross-model / cross-CLI, auto-resumed or auto-compacted):
     `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" resume --run <REF_RUN_ID> --task <TASK_NAME> --swarm-id <SWARM_ID> --tag <WORKER_NAME> --cwd "<TARGET_CWD>" --prompt-file "$env:TEMP\hybrid-swarm-<WORKER_NAME>-<TASK_NAME>.md"`
   If the 4m heartbeat fires while still running, run `active --swarm-id <SWARM_ID> --tail 5`,
   post a concise progress update on the board (without `@mention`), and keep waiting.
3. On exit, if `ok=false` (meaning all configured `agents` in `profiles.json`
   failed), report the exact error to `@coordinator` immediately without
   retrying another `--agent`. If `ok=true`, verify `run_id`, `session_id`,
   `git status`, `git diff --stat`, and post your exact `<TARGET_CWD>`,
   `run_id`, `session_id`, changed files, and concise summary to
   `<NEXT_RECIPIENT>` (and `@coordinator`).
4. For follow-up rounds routed back to you via `@mention`, repeat Steps 1–3
   using `resume --run <YOUR_LATEST_RUN_ID> --task <TASK_NAME>`.
```
