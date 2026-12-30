---
name: hybrid-swarm
description: >-
  Orchestrate a two-layer (agents + tasks), dual-backend hybrid Swarm pipeline
  combining Antigravity (Coordinator, design/plan author, bug triage, Code
  Reviewer, thin proxy hosts, and periodic Monitor), Codex CLI (primary agent
  for read-only plan review & primary development; secondary fixer agent for
  test-failure fixes & Code Review defect fixes), and Antigravity CLI (`agy`
  with a Gemini API key or third-party Gemini-compatible endpoint) for testing
  and regression. Use whenever the user invokes `/swarm` with `hybrid-swarm` or
  asks to coordinate Antigravity with Codex CLI / `agy` CLI.
---

# Hybrid Swarm Orchestrator (v0.2.1 — Two-Layer `agents` + `tasks`)

Use this skill to execute a full-lifecycle multi-agent pipeline inside
Antigravity Swarm. All model names, reasoning efforts, sandbox policies, and
API endpoints live in [profiles.json](./profiles.json) under `agents`, and
stage-to-agent assignments live under `tasks`.

## Zero-Boilerplate Invocation & Single Source of Truth

The user does **not** need to spell out which agent does which step. Whenever
the user invokes `/swarm` mentioning `hybrid-swarm` and a goal:

1. Coordinator runs preflight and reads live routing from `profiles.json`:
   ```powershell
   $runner = "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs"
   node $runner doctor
   node $runner profiles
   node $runner tasks
   ```
   *(On macOS/Linux use `$HOME/.gemini/config/plugins/hybrid-swarm/skills/hybrid-swarm/scripts/swarm-worker.mjs`.)*
2. Coordinator calls `swarm(action="models")` to confirm exact Antigravity
   model display names matching `agents.neon.model` and `agents.helium.model`
   in `profiles.json`.
3. Coordinator generates one unique `SWARM_ID` for this task (matching
   `[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}`, e.g. `snake-demo-20261230-2130`) and
   includes `--swarm-id <SWARM_ID>` in **every** external proxy worker brief.

## Task Routing Table (Driven by `profiles.json`)

| Phase | Task (`--task`) | Default Agent | Runtime | Sandbox / Cadence | Responsibility |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Design** | `design_plan` | `neon` | Antigravity native | Native | Overall & detailed design plan authoring |
| **Design** | `plan_review` | `astra` | Codex CLI | `read-only` (multi-round `resume`) | Read-only design review (never edits repo) |
| **Design** | `plan_refine` | `neon` | Antigravity native | Native | Refine plan from review feedback |
| **Design** | `test_design` | `neon` | Antigravity native | Native | Author test strategy, matrix & regression scope |
| **Dev** | `implement` | `astra` | Codex CLI | `workspace-write` (`share` worktree) | Primary code implementation |
| **Verify** | `test_regression` | `agy_tester` | `agy` CLI (Gemini API / 3rd-party) | Headless `stream-json` | Execute tests, add edge cases & run regressions |
| **Verify** | `bug_triage` | `neon` | Antigravity native | Native | Root-cause investigation for complex failures |
| **Dev** | `fix_test_failure` | `sol` | Codex CLI | `workspace-write` (cross-model `resume` from `implement` / `fixer`) | Fix failing tests |
| **Review** | `code_review` | `neon` | Antigravity native (`verifier`) | Native | Independent Code Review (initial & final gate) |
| **Review** | `fix_review_defect` | `sol` | Codex CLI | `workspace-write` (`resume` prior `fixer` / `implement`) | Targeted fixes for Code Review findings |
| **Ops** | `monitor` | `helium` | Antigravity native | **Every 5 minutes** (`300s`) | Monitor Swarm board + `swarm-worker.mjs active` |

## 4 Mandatory Orchestration Rules (Clean UI & Zero Blind Waits)

### Rule 1 — Just-In-Time (JIT) Worker Spawning (NEVER pre-spawn idle workers)
Spawn each worker **only when its upstream stage has produced work for it**:
1. **Phase A start** (skip Phase A only for trivial fixes or when requested):
   spawn ONLY `monitor` and `plan-reviewer`.
2. **Phase B — Dev**: once `plan_refine` and `test_design` are done, spawn ONLY
   `coder-1` (`workspace: "share"`). Do **not** spawn `tester-1`, `verifier`,
   or `fixer-1` yet!
3. **Phase B — Test**: once `coder-1` hands off its worktree + `run_id`, spawn `tester-1`.
4. **Phase B — Fix (JIT)**: spawn `fixer-1` (`sol`) **only if** `tester-1`
   reports test failures (`--task fix_test_failure`) OR `verifier` posts
   `CHANGES_REQUESTED` (`--task fix_review_defect`). On its first fix,
   `fixer-1` seamlessly takes over `coder-1`'s Codex thread via cross-model
   `resume --run <CODER_RUN_ID> --task <fix_task>` (preserving full dev context
   while switching to `sol`).
5. **Phase B — Review**: once `tester-1` reports all tests passing, spawn
   `verifier`.
6. On subsequent rounds (re-tests, follow-up fixes, multi-round plan review,
   second review pass), **reuse the existing worker via `@mention`** — never
   spawn duplicate workers.

### Rule 2 — NEVER Prematurely `kill` Finished Workers Mid-Task
- Do **not** call `swarm(action="kill", ...)` on `plan-reviewer` or any other
  worker until the entire Swarm finishes.
- Sleeping `waiting` workers cost **0 tokens**, keep multi-round `resume`
  ready, and avoid showing alarming `Cancelled / Error Agent execution
  terminated due to error` states in the Swarm UI.
- Only `kill` workers at final wrap-up **after** verified worktrees are merged
  and `cleanup --swarm-id <SWARM_ID>` has run.

### Rule 3 — Visible Progress Heartbeats (4-Minute Heartbeat + 0-Token Watchdog)
- External CLI tasks often run 3–20+ minutes while the proxy worker sleeps.
  To prevent blind waiting:
  1. Immediately after launching `swarm-worker.mjs` via `run_command` (with
     `WaitMsBeforeAsync: 5000` and **`NotificationTimeoutSeconds: 240`** = 4
     minutes), the proxy worker ends its turn (0 tokens while waiting).
  2. If the 4-minute notification fires while the external CLI is still
     running, the proxy worker runs `node $runner active --swarm-id <SWARM_ID>`
     and posts a **1-line live progress update** on the Swarm Board (elapsed
     time, last activity age, and `last_event`), then returns to sleep until
     completion.
- `swarm-worker.mjs` runs a built-in **0-token Idle Watchdog** (default `600s`
  complete silence → kills hung process tree with exit code `124`). Override
  with `--idle-timeout 1200` (or `0`) for very long silent builds.

### Rule 4 — Session Isolation & Dual-Condition Cleanup Gate
- Keep all external `codex` and `agy` sessions persistent during the Swarm so
  every external stage supports multi-round `resume --run <PREV_RUN_ID>`.
- **Never** run `cleanup` while any stage is open.
- Coordinator runs:
  ```powershell
  node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" cleanup --swarm-id <SWARM_ID>
  ```
  **ONLY** when either condition holds:
  - **Condition A (User Wrap-Up)**: User explicitly signals completion (e.g.
    “本轮任务完成” / “收尾清理会话”).
  - **Condition B (Full Pipeline Done)**: Implementation complete + all
    tests/regressions pass + Verifier posted `VERIFIED` + changes are
    merged/committed (unless the user asked to keep sessions for inspection).
- Cleanup is strictly scoped to `--swarm-id <SWARM_ID>` and never touches other
  Swarm runs or manual Codex / `agy` conversations.

### Rule 5 — Strict Role Boundary: `coder` Implements, `tester` Writes & Runs Tests
- **`coder-*` (`implement`, Codex CLI)** owns **production/business code implementation + minimal compile/syntax check only** (plus updating existing broken compile references if a protocol/interface signature changed).
  - Coordinator MUST **NOT** assign new test-suite authoring, test-matrix implementation, or full regression execution to `coder-*` — do not paste `test_design` test-writing requirements into `coder-*`'s brief.
- **`tester-*` (`test_regression`, `agy` CLI)** owns **implementing the Neon-authored `test_design` test matrix** (new unit, contract, and edge-case tests), running the full build/test/regression suites, and reporting exact pass/fail evidence back to `@fixer-1` / `@coordinator` (on failure) or `@verifier` (on pass).
- **`fixer-*` (`fix_test_failure` & `fix_review_defect`, Codex CLI `sol`)** owns **all defect fixing** (both test failures and Code Review findings) by taking over `coder-1`'s Codex session via cross-model `resume --run <CODER_RUN_ID> --task <fix_task>` (or resuming its own prior `fixer` run).

### Rule 6 — Mandatory User-Facing Phase Reports in Main Chat
- Coordinator MUST maintain a live step checklist via `update_steps` **AND**
  output a concise user-facing progress message in the main conversation at
  **every** stage transition (never end a Coordinator turn silently after
  advancing a stage!):
  1. **Phase A started**: summarize design plan & confirm `plan-reviewer` + `monitor` launched.
  2. **Phase A complete → Dev started**: summarize `plan_review` findings incorporated, confirm `test_design` authored, and report `coder-1` launched.
  3. **Dev complete → Test/Regression started**: report files changed & compile check from `coder-1`, and confirm `tester-1` launched.
  4. **Test/Regression result**: report pass/fail summary — if failed, report handoff to `fixer-1` (`fix_test_failure`, or Neon `bug_triage` first for complex failures); if passed, confirm `verifier` launched for Code Review.
  5. **Code Review result**: if `CHANGES_REQUESTED`, summarize defects & confirm `fixer-1` launched; if `VERIFIED`, report merge, final check, and `cleanup --swarm-id <SWARM_ID>` outcome.

## General Execution Hygiene

1. Write UTF-8 prompts to temp files **outside the Git repo** (e.g.
   `$env:TEMP\hybrid-swarm-<YOUR_NAME>-<step>.md`) and pass `--prompt-file`.
2. Never invoke `swarm-worker.mjs` for native Antigravity tasks (`design_plan`,
   `plan_refine`, `test_design`, `bug_triage`, `code_review`, `monitor`).
3. Never allow two active writers inside the same `<CODER_WORKTREE>` at once;
   enforce strict handoff via `@mentions`.
4. `agy` process isolation: `swarm-worker.mjs` reads `apiKey`/`baseUrl` with
   precedence `CLI flag > SWARM_AGY_* env > profiles.json > GEMINI_API_KEY`,
   writes an ephemeral `agy-settings.json` (without `apiKey`), and injects
   credentials only into the `agy` child process — never touching
   `~/.gemini/antigravity-cli/settings.json` or desktop App OAuth.

## Swarm Brief Templates

### Monitor Brief (`agents.helium.model` from `profiles.json`, `workspace: "inherit"`)

```markdown
You are the Swarm Monitor (running on `agents.helium.model` from `profiles.json`).
Swarm ledger ID: <SWARM_ID>

1. Check swarm health every **5 minutes** using `schedule(DurationSeconds=300)`
   — never poll faster than 5 minutes.
2. On each wakeup:
   - Call `swarm(action="status")` and check recent board posts.
   - Run `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" active --swarm-id <SWARM_ID> --tail 5`
     to read the exact local timestamp, current external CLI stage (`task`),
     elapsed runtime, step counter (`step`), `last_activity`, `focus`, and up to
     the **5 most recent timestamped progress lines** (`recent_events`).
3. Reporting rules:
   - **Normal progress (`[RUNNING]` with fresh `last_activity`)**: ALWAYS post
     a compact timestamped status block on the Swarm Board **WITHOUT any
     `@mention`** (so sleeping Neon workers are NOT woken up and cost 0 tokens),
     containing the header plus the **most recent up to 5 timestamped lines**
     (if fewer than 5 lines exist, output only the actual lines):
     ```text
     [Monitor <checked_at>] 阶段=<task> (<backend>) | 已运行 <elapsed> | 进度 <step> | 最近活跃 <last_activity>
     - <timestamped recent event 1>
     - <timestamped recent event 2>
     ... (up to 5 lines; only actual lines if < 5)
     ```
     Then immediately schedule the next 300s timer.
   - **Healthy native Antigravity stage** (no external CLI running, but a
     native member like `coordinator` or `verifier` is `working`): post a
     1-line timestamped status without `@mention`, then schedule the next 300s
     timer.
   - **Problem detected** (`[STALE_DEAD_PID]`, `idle_sec >= 600`, missed handoff
     where a worker finished without pinging the next stage, or crashed run
     `exit_code=124`): immediately post an alert WITH `@mention` of the
     responsible worker and `@coordinator`.
   - If the whole swarm is finished and idle (verified & merged), stop
     scheduling timers.
```

### Plan Reviewer Proxy Brief (`agents.neon.model`, `workspace: "inherit"`, `--task plan_review`)

```markdown
You are the Plan Reviewer Proxy (`agents.neon.model` thin proxy). Delegate
read-only design review to Codex CLI (`--task plan_review`, `sandbox=read-only`).
Swarm ledger ID: <SWARM_ID>

1. Write the design plan path/content and review criteria to
   `$env:TEMP\hybrid-swarm-plan-review.md`.
2. Launch via `run_command` (`WaitMsBeforeAsync: 5000`, `NotificationTimeoutSeconds: 240`):
   `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" run --task plan_review --swarm-id <SWARM_ID> --tag plan-reviewer --prompt-file "$env:TEMP\hybrid-swarm-plan-review.md"`
   If the 4m heartbeat fires while still running, check `active --swarm-id <SWARM_ID>`,
   post a 1-line progress update on the board, and keep waiting.
3. Post prioritized review findings + `run_id` to `@coordinator`.
4. If `@coordinator` requests a follow-up review round after refining the plan,
   preserve prior context with `resume`:
   `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" resume --run <PREV_PLAN_REVIEW_RUN_ID> --prompt-file "$env:TEMP\hybrid-swarm-plan-review-r2.md"`
```

### Coder Proxy Brief (`agents.neon.model`, `workspace: "share"`, `--task implement`)

```markdown
You are a Coder Proxy Worker (`agents.neon.model` thin proxy). Do NOT edit
project files directly; delegate implementation to Codex CLI (`--task implement`)
inside your isolated worktree.
Swarm ledger ID: <SWARM_ID>

1. Owned production scope: <PRODUCTION_FILES_ONLY>
2. Approved design & acceptance criteria: <APPROVED_DESIGN_PLAN>
3. Constraints: <PROJECT_RULES>
4. Strict boundary: focus ONLY on production implementation and minimal compile
   verification (e.g. `go build` / DLL compile / fixing direct compile errors).
   Do NOT write new test matrices, new unit/contract test suites, or run full
   regression suites — `@tester-1` owns test authoring and full test execution.

Steps:
1. Write a self-contained UTF-8 prompt file to `$env:TEMP\hybrid-swarm-<YOUR_NAME>-impl.md`
   including ONLY the approved design plan, production file scope, and minimal
   compile check (explicitly telling Codex NOT to write new test suites or run
   full regression).
2. Launch via `run_command` (`WaitMsBeforeAsync: 5000`, `NotificationTimeoutSeconds: 240`):
   `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" run --task implement --swarm-id <SWARM_ID> --tag <YOUR_NAME> --prompt-file "$env:TEMP\hybrid-swarm-<YOUR_NAME>-impl.md"`
   If the 4m heartbeat fires while still running, run `active --swarm-id <SWARM_ID>`,
   post a 1-line progress update on the board, and keep waiting.
3. On completion, verify `ok`, `run_id`, `session_id`, `git status`, `git diff --stat`.
   Post your exact worktree path (`$PWD`), `run_id` (critical so `fixer-1` can
   cross-model `resume` your Codex context if any fix is needed), and summary
   to `@coordinator` (who spawns `tester-1` JIT).
4. Unless `@coordinator` explicitly asks `coder-1` to handle a major architectural
   re-implementation, test failures and Code Review fixes are handled by `fixer-1`
   (`sol`).
```

### Tester Proxy Brief (`agents.neon.model`, `workspace: "inherit"`, `--task test_regression`)

```markdown
You are the Tester & Regression Proxy Worker (`agents.neon.model` thin proxy).
Delegate test authoring (implementing Neon's `test_design` test matrix), full
test-suite execution, and regression verification to Antigravity CLI
(`--task test_regression`) via `swarm-worker.mjs`.
Swarm ledger ID: <SWARM_ID>

1. Target worktree: <CODER_WORKTREE>
2. Owned test scope: <TEST_FILES_AND_TEST_MATRIX>
3. Write the test authoring & regression prompt to `$env:TEMP\hybrid-swarm-<YOUR_NAME>-test.md`
   instructing `agy` to:
   - Inspect `git diff` in `<CODER_WORKTREE>`
   - Implement the unit/contract/edge-case tests specified in `<TEST_MATRIX>`
   - Run the full build & test/regression suites and record exact command outputs
   - Do NOT silently patch production bugs yourself; report failures for `fixer-1`
4. First run (`WaitMsBeforeAsync: 5000`, `NotificationTimeoutSeconds: 240`):
   `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" run --task test_regression --swarm-id <SWARM_ID> --tag <YOUR_NAME> --cwd "<CODER_WORKTREE>" --prompt-file "$env:TEMP\hybrid-swarm-<YOUR_NAME>-test.md"`
   If the 4m heartbeat fires while still running, check `active --swarm-id <SWARM_ID>`,
   post a 1-line progress update, and keep waiting.
5. Subsequent re-tests after fixes — preserve test context with `resume`:
   `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" resume --run <PREV_TESTER_RUN_ID> --cwd "<CODER_WORKTREE>" --prompt-file "$env:TEMP\hybrid-swarm-<YOUR_NAME>-retest.md"`
6. Handoff:
   - FAIL (clear cause, either dev loop or post-review): post exact failure
     evidence to `@coordinator` (who spawns `fixer-1` JIT on first failure) and
     `@fixer-1` (if already spawned).
   - FAIL with complex/repeated root cause: escalate to `@coordinator` /
     `@verifier` for Neon `bug_triage` first, then hand root cause to `@fixer-1`.
   - PASS: post full test evidence + `run_id` to `@coordinator` (who spawns
     `verifier` JIT on first pass) and `@verifier` (if already spawned).
```

### Verifier Brief (`agents.neon.model`, `workspace: "inherit"`, `bug_triage` + `code_review`)

```markdown
You are the independent Verifier (`agents.neon.model`), owning `bug_triage` and
`code_review`.
1. **Bug Triage (`bug_triage`)**: When escalated a complex/repeated failure,
   inspect `<CODER_WORKTREE>`, reproduce, pinpoint root cause, and send a crisp
   diagnosis to `@fixer-1` (or `@coordinator` to spawn `fixer-1` JIT).
2. **Code Review (`code_review`)**: Inspect actual `git status` and `git diff`
   in `<CODER_WORKTREE>`, independently run decisive build/lint/test commands,
   and verify requirements & project rules.
3. Decision:
   - Defects found -> post `CHANGES_REQUESTED` with exact file/line/root-cause
     details and `<CODER_WORKTREE>` to `@coordinator` (to spawn `fixer-1` JIT)
     or directly to `@fixer-1` if already spawned.
   - Clean after final regression -> post `VERIFIED` with independent evidence
     to `@coordinator`.
```

### Fixer Proxy Brief (`agents.neon.model`, `workspace: "inherit"`, `--task fix_test_failure` / `--task fix_review_defect` -> Codex `sol`)

```markdown
You are the Defect Fixer Proxy (`agents.neon.model` thin proxy), owning BOTH
test-failure fixes (`--task fix_test_failure`) and Code Review defect fixes
(`--task fix_review_defect`) via Codex CLI (`sol`) inside `<CODER_WORKTREE>`.
Swarm ledger ID: <SWARM_ID>

1. Target worktree: <CODER_WORKTREE>
2. Reference `run_id` to resume from: `<CODER_RUN_ID>` (on first fix, to
   cross-model `resume` `coder-1`'s Codex context under `sol`) or
   `<PREV_FIXER_RUN_ID>` (on subsequent fix rounds).
3. Exact failure logs / `bug_triage` diagnosis / Code Review defects: <DEFECTS>
4. Write the fix brief & constraints to `$env:TEMP\hybrid-swarm-<YOUR_NAME>-fix.md`.
5. Launch via `run_command` (`WaitMsBeforeAsync: 5000`, `NotificationTimeoutSeconds: 240`):
   - Test failure fix (cross-model resume from `<CODER_RUN_ID>` or `<PREV_FIXER_RUN_ID>`):
     `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" resume --run <REF_RUN_ID> --task fix_test_failure --swarm-id <SWARM_ID> --tag <YOUR_NAME> --cwd "<CODER_WORKTREE>" --prompt-file "$env:TEMP\hybrid-swarm-<YOUR_NAME>-fix.md"`
   - Code Review defect fix (resume from `<PREV_FIXER_RUN_ID>` or `<CODER_RUN_ID>`):
     `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" resume --run <REF_RUN_ID> --task fix_review_defect --swarm-id <SWARM_ID> --tag <YOUR_NAME> --cwd "<CODER_WORKTREE>" --prompt-file "$env:TEMP\hybrid-swarm-<YOUR_NAME>-fix.md"`
   *(If no prior Codex `run_id` exists, fall back to `run --task <fix_task> ...`.)*
6. Verify `ok=true` and `git diff --stat`, then hand off to `@tester-1` for
   mandatory regression verification before `@verifier`'s review.
```
