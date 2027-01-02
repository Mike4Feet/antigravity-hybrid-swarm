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

# Hybrid Swarm Orchestrator (v0.4.1)

Orchestrate a full-lifecycle multi-agent pipeline in Antigravity Swarm using
`profiles.json` as the single live source of truth for models, CLI backends,
and task routing.

## Step 0 — Preflight

1. Set the runner path:
   - PowerShell: `$runner = "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs"`
   - macOS / Linux: `runner="$HOME/.gemini/config/plugins/hybrid-swarm/skills/hybrid-swarm/scripts/swarm-worker.mjs"`
2. Validate config and load the live routing table:
   ```powershell
   node $runner doctor
   node $runner tasks
   ```
3. Call `swarm(action="models")` to match exact display names for every `Antigravity (Native)` row.
4. Pick one unique `SWARM_ID` (`[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}`, e.g. `feature-x-20270101-1200`) and pass `--swarm-id <SWARM_ID>` to all external CLI runs.

## Stage Contracts & Pipeline

- **Phase A (Design)** *(skip for trivial fixes or when requested)*: `design_plan` → `plan_review` → `plan_refine` → `test_design`
- **Phase B (Build & Verify)**: `implement` → `test_regression` → *(on fail: [`bug_triage` →] `fix_test_failure` → `test_regression`)* → `code_review` → *(on `CHANGES_REQUESTED`: `fix_review_defect` → `test_regression` → `code_review`)* → merge & `cleanup`

| Task (`--task`) | Inputs & Scope Boundary | Deliverable |
| :--- | :--- | :--- |
| `design_plan` | Affected source files, requirements, `AGENTS.md`. Keep **1 batch** for small/medium changes (~`<= 12` files and `<= 600–800` lines); for larger or multi-layer changes, split into **`2–4` dependency-ordered, independently compilable batches** (`Batch 1..N`), each naming its target files and minimal compile/static-check command(s) | Initial `design-plan.md` (ending with `Execution Batches`) |
| `plan_review` | `design-plan.md` + codebase (`read-only`). Owns all architecture, call-site, binary/IL feasibility, and batch-ordering / independent-compilability checks (including implementation watch-outs) | Structured review findings |
| `plan_refine` | Initial plan + `plan_review` findings (locking finalized `Execution Batches` and per-batch compile gates) | Finalized `design-plan.md` |
| `test_design` | **Fresh `run` (`read-only`)**. Read **only** finalized `design-plan.md`, workspace testing `SKILL.md` / `AGENTS.md`, and existing test entrypoints (skip production code and binary/IL re-verification) | Concise `test-design.md` (~80–150 lines) with **only** 3 sections: `1. Minimal Change-Scoped Checks`, `2. Single-Pass Verification Commands`, `3. Explicitly Skipped Full/Broad Suites` |
| `implement` | Assigned batch from finalized `design-plan.md` in isolated `workspace: "share"` worktree. **Done Gate**: implement production code for the assigned batch only, run **only** the prompt-specified minimal compile/static-check command(s), and **stop immediately on `exit 0`** (stage-prompt bounds override broader single-agent verification matrices in repo skills; extra build variants, ad-hoc check scripts, behavioral regression, and full-diff re-audits belong to `test_regression` and `code_review`) | Compiling production diff in `<WORKTREE>` |
| `test_regression` | `<WORKTREE>` + `test-design.md`. Author the minimal change-scoped tests and execute the single-pass verification commands without patching production code | Pass/fail evidence report |
| `bug_triage` | `<WORKTREE>` + complex/repeated failure logs (`read-only`) | Root-cause diagnosis (`file:line`, state/order cause) |
| `fix_test_failure` / `fix_review_defect` | `<WORKTREE>` + failure report, triage notes, or review findings (one active writer in `<WORKTREE>` at a time) | Targeted fix diff ready for `test_regression` |
| `code_review` | `<WORKTREE>` `git status` / `git diff`, changed files & direct callers, accepted plan/root-cause summary, `AGENTS.md`, and a 1-line `test_regression` pass summary (`read-only`; keep raw test scripts, test run logs, and binary/IL files out of inputs). **Scope**: regression tests have already passed and upstream diagnosis/plan conclusions are settled—audit only the production code diff for correctness, call order/state sync, resource cleanup, and `AGENTS.md` compliance | `VERIFIED` (production diff is sound; optional non-code remarks go under Notes) or `CHANGES_REQUESTED` (production-code defects only, with `file:line`) |

## Coordinator Checklist

1. **Table-Driven Model & CLI Dispatch**:
   - **`Antigravity (Native)` rows**: Do not call `swarm-worker.mjs`. Always honor the row's configured `LLM (Model)` (matched via `swarm(action="models")`):
     - Coordinator may execute `design_plan`, `plan_refine`, or `test_design` in its own turn **only when Coordinator's active model matches the row's `LLM (Model)`**.
     - Whenever Coordinator's active model **differs** from the row's `LLM (Model)` (e.g., Coordinator is `Hydrogen`/`Helium` while the row specifies `Carbon`/`Neon`), or for `monitor`, `bug_triage`, `code_review`, and native `test_regression`, delegate via `swarm(action="add", name="<worker>", model="<row LLM>", ...)` pinned to that row's exact model (`architect` for design/test-design, `verifier` for triage/review, `monitor` for monitoring) and reuse via `@mention`.
   - **External CLI rows (`Codex CLI`, `Claude Code CLI`, `Antigravity CLI (agy)`)**: Delegate through thin Swarm proxy workers (omitting `model` in `swarm(action="add")` so proxies inherit Coordinator's model) calling `swarm-worker.mjs` with `--task <TASK>` only (omit `--agent`; if `ok=false` after automatic failover, pause and report the error to the user).
2. **JIT Worker Lifecycle**: Spawn each worker only when its stage starts, reuse existing workers via `@mention` on later rounds, and leave completed workers sleeping in `waiting` (0 tokens) until final wrap-up (`kill` only after merging and session cleanup).
3. **Sequential Batches & Continuity (`run` vs `resume`)**:
   - **Multi-Batch `implement`**: When `design-plan.md` defines `Batch 1..N` (`N > 1`), run them sequentially in the **same `<WORKTREE>`** (reuse the same proxy worker via `@mention`). Execute each `Batch k` as a **fresh `run`** (`<REF_RUN_ID_OR_NONE> = NONE`, never cross-batch `resume`), passing only `Batch k`'s spec, its minimal compile gate, and a 3–5 line summary of completed `Batch 1..k-1`; advance to `test_regression` once after `Batch N` compiles.
   - **Same-Lineage Follow-ups**: Use `run` for initial stage runs and always for `test_design` and each new `implement` batch. Use `resume --run <LAST_RUN_ID> --task <TASK>` only for follow-up rounds in the same lineage (e.g., `fix_test_failure` / `fix_review_defect`; `swarm-worker.mjs` automatically selects warm-cache resume or `context_compact` handoff).
4. **Temp Prompts & 4m Heartbeats**: Write UTF-8 prompt files to `$env:TEMP\hybrid-swarm-<WORKER>-<TASK>.md` (outside the repo). Run `swarm-worker.mjs` with `WaitMsBeforeAsync: 5000` and `NotificationTimeoutSeconds: 240`; on a 4m wakeup while still running, check `active --swarm-id <SWARM_ID> --tail 5`, post a short board update without `@mention`, and continue waiting.
5. **Main-Chat Phase Updates**: At every stage transition (Phase A → Dev → Test → Triage/Fix → Code Review → Final Verified), update `update_steps` and write a concise progress summary to the user in the main chat.
6. **Session Cleanup Gate**: Run `node $runner cleanup --swarm-id <SWARM_ID>` once the user confirms wrap-up, or after `code_review` posts `VERIFIED` and `<WORKTREE>` is merged/committed (unless the user asked to keep sessions).

## Brief Templates

### 1. Monitor Brief (uses `tasks.monitor` LLM & `intervalSec`)

```markdown
You are the Swarm Monitor. Swarm ID: <SWARM_ID>. Interval: <INTERVAL_SEC>s (default 300).

1. Schedule one timer at a time via `schedule(DurationSeconds=<INTERVAL_SEC>)`.
2. On each wakeup, check `swarm(action="status")` and run:
   `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" active --swarm-id <SWARM_ID> --tail 5`
3. When `[RUNNING]` with fresh activity, post a status block **without any `@mention`** (up to 5 recent lines), then schedule the next timer:
   [Monitor <checked_at>] 阶段=<task> (<backend>) | 已运行 <elapsed> | 进度 <step> | 最近活跃 <last_activity>
   - <recent timestamped event>
   When a native stage is working normally, post 1 timestamped line without `@mention` and reschedule.
4. On `[STALE_DEAD_PID]`, `idle_sec >= 600`, `exit_code=124`, or a missed handoff, alert the responsible worker and `@coordinator` with `@mention`. Stop scheduling once the swarm finishes.
```

### 2. External CLI Proxy Worker Brief (for any external `--task`)

```markdown
You are External CLI Proxy Worker `<WORKER_NAME>`. Delegate execution via `swarm-worker.mjs` with `--task <TASK_NAME>` (omit `--agent`).

- Swarm ID: `<SWARM_ID>` | Task: `<TASK_NAME>` | CWD: `<TARGET_CWD>` (use `$PWD` when `workspace="share"`)
- Prior run (`--run`): `<REF_RUN_ID_OR_NONE>` (`run` when `NONE`, `test_design`, or a new `implement` batch; `resume --run <REF_RUN_ID>` only when continuing the same lineage)
- Scope & Done Gate: `<SCOPE_STAGE_CONTRACT_AND_STOP_ON_GREEN_GATE>`
- Inputs: `<SPEC_OR_ARTIFACT_PATHS>` | Handoff target: `<NEXT_RECIPIENT>`

1. Write a UTF-8 prompt file to `$env:TEMP\hybrid-swarm-<WORKER_NAME>-<TASK_NAME>.md` (outside the repo) following the task's Stage Contract:
   - For `implement`: include only the assigned batch spec, brief completed-batch context if `Batch > 1`, and exact minimal compile/static-check command(s), instructing the CLI to stop immediately once they exit `0`.
   - For `code_review`: open the prompt with *"Regression testing has already passed and upstream diagnosis/plan findings are settled. Focus exclusively on auditing the production code diff and its direct callers for correctness, call order/state sync, resource cleanup, and `AGENTS.md` compliance; return `VERIFIED` when the production diff is sound (optional remarks under Notes) or `CHANGES_REQUESTED` with `file:line` for production defects."* Include only `<WORKTREE>` diff/callers, settled plan/root-cause summary, `AGENTS.md`, and a 1-line test pass summary.
   - For report/document tasks (`design_plan`, `plan_review`, `plan_refine`, `test_design`, `bug_triage`, `code_review`): ask the CLI to output the complete Markdown report directly as its final response (`swarm-worker.mjs` automatically saves it to `runs/<run_id>/last_message.txt`), instead of writing extra temp files inside the child CLI.
2. Run via `run_command` (`WaitMsBeforeAsync: 5000`, `NotificationTimeoutSeconds: 240`):
   - Fresh (`<REF_RUN_ID_OR_NONE>` is `NONE`, `test_design`, or a new `implement` batch): `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" run --task <TASK_NAME> --swarm-id <SWARM_ID> --tag <WORKER_NAME> --cwd "<TARGET_CWD>" --prompt-file "$env:TEMP\hybrid-swarm-<WORKER_NAME>-<TASK_NAME>.md"`
   - Same-lineage continuation (`<REF_RUN_ID>` provided): `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" resume --run <REF_RUN_ID> --task <TASK_NAME> --swarm-id <SWARM_ID> --tag <WORKER_NAME> --cwd "<TARGET_CWD>" --prompt-file "$env:TEMP\hybrid-swarm-<WORKER_NAME>-<TASK_NAME>.md"`
   If the 4m notification fires while running, run `active --swarm-id <SWARM_ID> --tail 5`, post a short progress update without `@mention`, and keep waiting.
3. On exit: if `ok=false`, report the error to `@coordinator` and stop. If `ok=true`, check `git status` / `git diff --stat` and post `<TARGET_CWD>`, `run_id`, `session_id`, `last_message.txt` path (for report/document tasks), changed files, and summary to `<NEXT_RECIPIENT>` (and `@coordinator`).
```

- **Native Specialist Workers** *(when a row is `Antigravity (Native)` and uses a dedicated worker)*: Pin `swarm(action="add", model="<row LLM>")` to the exact model from `node $runner tasks`:
  - `architect` (`design_plan` / `plan_refine` / `test_design` when row model != Coordinator): Follow the Stage Contract above, write `design-plan.md` / `test-design.md` to your own `<Artifact Directory Path>` (or `$env:TEMP\hybrid-swarm-<SWARM_ID>-<doc>.md` without `ArtifactMetadata`), and post the exact absolute file path + concise summary to `@coordinator`.
  - `verifier` (`bug_triage` / `code_review`): For `bug_triage`, inspect logs/code as needed and post root-cause diagnosis to `@coordinator`. For `code_review`, treat passing `test_regression` results and upstream diagnosis/plan conclusions as settled, audit only the production `git diff` and direct callers against `AGENTS.md`, and post `VERIFIED` (optional non-code remarks under Notes) or `CHANGES_REQUESTED` (production-code defects with `file:line`) to `@coordinator`.
