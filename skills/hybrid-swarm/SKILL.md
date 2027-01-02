---
name: hybrid-swarm
description: >-
  Table-driven, tri-backend hybrid Swarm orchestrator bridging Antigravity
  Swarm with external Codex CLI, Claude Code CLI (`claude`), and Antigravity
  CLI (`agy`) workers. Supports configurable S/M/L workflows (`#plan`, `#dev`,
  `#fix`, `#<id>`, `#<id>-a`) with round caps (`×N` / `∞`), ordered multi-agent
  failover (`agents: [A, B]`), and automatic cold-cache / mid-run context
  compaction (`context_compact`). All models, tasks, and workflows live in
  `profiles.json` (loaded live via `node swarm-worker.mjs tasks`).
---

# Hybrid Swarm Orchestrator (v0.5.0)

Orchestrate a configurable multi-agent pipeline in Antigravity Swarm using
`profiles.json` as the single live source of truth for models, CLI backends,
task routing, and workflow presets.

## Step 0 — Preflight & Workflow Selection

1. Set the runner path:
   - PowerShell: `$runner = "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs"`
   - macOS / Linux: `runner="$HOME/.gemini/config/plugins/hybrid-swarm/skills/hybrid-swarm/scripts/swarm-worker.mjs"`
2. Validate config and load the live `Task Routing` + `Workflow Presets` tables:
   ```powershell
   node $runner doctor
   node $runner tasks
   ```
3. Resolve the active workflow from the `Workflow Presets` table using **4-level `#tag` priority**:
   - **`#<id>` (Strict, e.g. `#fix-s`, `#dev-l`, `#plan-m`)**: Bind to workflow `<id>`, `adaptive = false` (execute `<id>`'s configured stages and round caps verbatim).
   - **`#<id>-a` or `#<id>-auto` (Anchored Adaptive, e.g. `#fix-s-a`, `#dev-l-a`)**: Start at workflow `<id>`, `adaptive = true` (may shift tier within `<id>`'s category at the checkpoints below).
   - If an explicitly requested `#<id>` (or `#<id>-a`) is missing or disabled in `Workflow Presets`, pause and ask the user while listing available enabled tags rather than silently substituting another preset.
   - **`#plan` / `#dev` / `#fix` (or `#plan-a` / `#dev-a` / `#fix-a`) (Category Adaptive)**: Lock category, `adaptive = true`; pick the initial enabled tier matching `Auto-Match Rule`.
   - **No tag (Full Adaptive)**: `adaptive = true`; infer category (`plan` / `dev` / `fix`) and initial enabled tier from the prompt + `Auto-Match Rule` (after at most `1–3` quick target file/symbol lookups when needed).
   - Echo 1 line in main chat: `[Workflow] #<id> (<Name> · <strict|adaptive>) | <active pipeline summary>`.
4. Call `swarm(action="models")` to match exact display names for active `Antigravity (Native)` rows.
5. Pick one unique `SWARM_ID` (`[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}`, e.g. `fix-auth-20270102-1530`) and pass `--swarm-id <SWARM_ID>` to all external CLI runs.

## Dynamic Tier-Shift & Round Caps (`×N` vs `∞`)

- **3 Adaptive Checkpoints (`adaptive = true` only)**:
  1. **Step 0 Quick Scan**: Shift before launching stages if initial target inspection contradicts the starting tier (e.g., `#fix-s-a` with unknown root cause → `fix-m` for upfront `bug_triage`; `#dev-s-a` spanning `> 3` files/interfaces → `dev-m`).
  2. **Post-`bug_triage` / Post-`design_plan` Blast Radius**: Evaluate the 1-line `Blast Radius` reported by `bug_triage` or `design_plan` (e.g., `#fix-l-a` pinpointing a 1-file localized fix → downgrade to `fix-s` and jump straight to `implement`; `#fix-m-a` uncovering a cross-module state-machine/concurrency flaw → upgrade to `fix-l` and run `design_plan` + `plan_review` first).
  3. **Mid-Build Escalation**: Shift up if `implement` reports scope materially exceeding a no-plan tier, or if a `tier=s` run hits an opaque Round-1 `test_regression` failure needing `bug_triage`.
  - **Shift Invariants**: Never re-run already completed stages; apply the new workflow's remaining stages, round caps (counting rounds already executed), and `Monitor` flag (spawn `monitor` if shifting from `Off` to `On`). Announce `[Workflow Shift] #<old> → #<new> (<reason>)` in main chat.
- **Active Stage Gating & Round Cap Rules (`∞` = until clean; `×N` = max `N` rounds, compile-green `exit 0` floor)**:
  - Run **only** stages enabled in the active workflow (`Monitor: On` spawns `monitor`; `plan-*` workflows with `implement` off deliver finalized Markdown docs without creating a code `<WORKTREE>`).
  - **`bug_triage`**: `always` runs upfront (read-only on repo CWD) before `design_plan` / `implement`; `on_demand` runs on `<WORKTREE>` only when `test_regression` fails with a complex or repeated error; `off` skips it.
  - **`plan_review` (`×N`)**: Run at most `N` rounds of `plan_review` → `plan_refine`. On a clean review, freeze `design-plan.md` and advance immediately; after Round `N`'s `plan_refine`, freeze `design-plan.md` and advance without Round `N+1` re-review.
  - **`test_regression` (`×N`)**: `N` is the workflow's **total budget of `test_regression` runs** (e.g., `×2` = Test 1 fails → 1 `fix_test_failure` → Test 2). When all checks pass, advance immediately. When Round `N` finishes with residual test failures, **do not run another blind fix and do not circuit-break**: if the production code passes its minimal compile/static gate (`exit 0`), advance to `code_review` / merge and list residual failing items transparently in the final report; if compilation fails (`exit != 0`), run 1 compile-only fix to restore `exit 0` (halt merge only if compilation still fails `exit != 0`).
  - **`code_review` (`×N`)**: On `VERIFIED`, advance to merge/cleanup. On `CHANGES_REQUESTED` at Round `< N`, run `fix_review_defect`, verify via `test_regression` if `test_regression` is enabled and still has remaining round budget (`∞` or runs executed `<` its limit; otherwise verify minimal compile/static gate `exit 0`), and run `code_review` Round `k+1`. On `CHANGES_REQUESTED` at final Round `N`, run `fix_review_defect`, verify minimal compile/static gate `exit 0` (halt merge if compilation fails `exit != 0`), and proceed to merge/cleanup without Round `N+1` re-review.

## Stage Contracts

| Task (`--task`) | Inputs & Scope Boundary | Deliverable |
| :--- | :--- | :--- |
| `bug_triage` | Repo CWD (when upfront `always`) or `<WORKTREE>` (when `on_demand`) + symptoms/failure logs (`read-only`) | Root-cause diagnosis (`file:line`, state/order cause, and 1-line `Blast Radius`) |
| `design_plan` | Affected source files, requirements, `AGENTS.md` (+ `bug_triage` notes if any). Keep **1 batch** for small/medium changes (~`<= 12` files and `<= 600–800` lines); for larger or multi-layer changes, split into **`2–4` dependency-ordered, independently compilable batches** (`Batch 1..N`), each naming its target files and minimal compile/static-check command(s) | Initial `design-plan.md` (with 1-line `Blast Radius` and `Execution Batches`) |
| `plan_review` | `design-plan.md` + codebase (`read-only`). Owns architecture, call-site, binary/IL feasibility, and batch-ordering / independent-compilability checks | Structured review findings |
| `plan_refine` | Initial plan + `plan_review` findings (locking finalized `Execution Batches` and per-batch compile gates) | Finalized `design-plan.md` |
| `test_design` | **Fresh `run` (`read-only`)**. Read **only** finalized `design-plan.md`, workspace testing `SKILL.md` / `AGENTS.md`, and existing test entrypoints (skip production code and binary/IL re-verification) | Concise `test-design.md` (~80–150 lines) with **only** 3 sections: `1. Minimal Change-Scoped Checks`, `2. Single-Pass Verification Commands`, `3. Explicitly Skipped Full/Broad Suites` |
| `implement` | Assigned batch from `design-plan.md` (or direct task + triage notes when `design_plan` is skipped) in isolated `workspace: "share"` worktree. **Done Gate**: implement production code for the assigned batch only, run **only** the prompt-specified minimal compile/static-check command(s), and **stop immediately on `exit 0`** (stage-prompt bounds override broader single-agent verification matrices in repo skills; behavioral regression and full-diff audits belong to `test_regression` and `code_review`) | Compiling production diff in `<WORKTREE>` (+ note if scope exceeded expectations) |
| `test_regression` | `<WORKTREE>` + `test-design.md` (or production diff + task/triage summary + repo testing `SKILL.md` when `test_design` is skipped). Author minimal change-scoped tests and execute single-pass verification commands without patching production code | Pass/fail + compile-gate evidence report |
| `fix_test_failure` / `fix_review_defect` | `<WORKTREE>` + failure report, triage notes, or review findings (one active writer in `<WORKTREE>` at a time) | Targeted fix diff passing minimal compile gate (`exit 0`) |
| `code_review` | `<WORKTREE>` `git status` / `git diff`, changed files & direct callers, accepted plan/root-cause summary, `AGENTS.md`, and a 1-line `test_regression` status summary (`read-only`; keep raw test scripts, test run logs, and binary/IL files out of inputs). **Scope**: testing stage is complete and upstream diagnosis/plan conclusions are settled—audit only the production code diff for correctness, call order/state sync, resource cleanup, and `AGENTS.md` compliance | `VERIFIED` (production diff is sound; optional non-code remarks go under Notes) or `CHANGES_REQUESTED` (production-code defects only, with `file:line`) |

## Coordinator Checklist

1. **Table-Driven Model & CLI Dispatch**:
   - **`Antigravity (Native)` rows**: Do not call `swarm-worker.mjs`. Always honor the row's configured `LLM (Model)` (matched via `swarm(action="models")`):
     - Coordinator may execute `design_plan`, `plan_refine`, or `test_design` in its own turn **only when Coordinator's active model matches the row's `LLM (Model)`**.
     - Whenever Coordinator's active model **differs** from the row's `LLM (Model)` (e.g., Coordinator is `Hydrogen`/`Helium` while the row specifies `Carbon`/`Neon`), or for `monitor`, `bug_triage`, `code_review`, and native `test_regression`, delegate via `swarm(action="add", name="<worker>", model="<row LLM>", ...)` pinned to that row's exact model (`architect` for design/test-design, `verifier` for triage/review, `monitor` for monitoring) and reuse via `@mention`.
   - **External CLI rows (`Codex CLI`, `Claude Code CLI`, `Antigravity CLI (agy)`)**: Delegate through thin Swarm proxy workers (omitting `model` in `swarm(action="add")` so proxies inherit Coordinator's model) calling `swarm-worker.mjs` with `--task <TASK>` only (omit `--agent`; if `ok=false` after automatic failover, pause and report the error to the user).
2. **JIT Worker Lifecycle**: Spawn each worker only when its active workflow stage starts, reuse existing workers via `@mention` on later rounds, and leave completed workers sleeping in `waiting` (0 tokens) until final wrap-up (`kill` only after merging and session cleanup).
3. **Sequential Batches & Continuity (`run` vs `resume`)**:
   - **Multi-Batch `implement`**: When `design-plan.md` defines `Batch 1..N` (`N > 1`), run them sequentially in the **same `<WORKTREE>`** (reuse the same proxy worker via `@mention`). Execute each `Batch k` as a **fresh `run`** (`<REF_RUN_ID_OR_NONE> = NONE`, never cross-batch `resume`), passing only `Batch k`'s spec, its minimal compile gate, and a 3–5 line summary of completed `Batch 1..k-1`; advance to `test_regression` once after `Batch N` compiles.
   - **Same-Lineage Follow-ups**: Use `run` for initial stage runs and always for `test_design` and each new `implement` batch. Use `resume --run <LAST_RUN_ID> --task <TASK>` only for follow-up rounds in the same lineage (e.g., `fix_test_failure` / `fix_review_defect`; `swarm-worker.mjs` automatically selects warm-cache resume or `context_compact` handoff).
4. **Temp Prompts & 4m Heartbeats**: Write UTF-8 prompt files to `$env:TEMP\hybrid-swarm-<WORKER>-<TASK>.md` (outside the repo). Run `swarm-worker.mjs` with `WaitMsBeforeAsync: 5000` and `NotificationTimeoutSeconds: 240`; on a 4m wakeup while still running, check `active --swarm-id <SWARM_ID> --tail 5`, post a short board update without `@mention`, and continue waiting.
5. **Main-Chat Phase Updates**: At workflow selection, any dynamic tier shift, and every stage transition, update `update_steps` and write a concise progress summary to the user in the main chat.
6. **Session Cleanup Gate**: Run `node $runner cleanup --swarm-id <SWARM_ID>` once the user confirms wrap-up, or after the active workflow completes and `<WORKTREE>` is merged/committed (unless the user asked to keep sessions).

## Brief Templates

### 1. Monitor Brief (when active workflow sets `Monitor: On`; uses `tasks.monitor` LLM & `intervalSec`)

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
   - For `implement`: include only the assigned batch/fix spec, brief completed-batch context if `Batch > 1`, and exact minimal compile/static-check command(s), instructing the CLI to stop immediately once they exit `0`.
   - For `code_review`: open the prompt with *"Testing stage is complete (<1-line test/compile status summary>) and upstream diagnosis/plan findings are settled. Focus exclusively on auditing the production code diff and its direct callers for correctness, call order/state sync, resource cleanup, and `AGENTS.md` compliance; return `VERIFIED` when the production diff is sound (optional remarks under Notes) or `CHANGES_REQUESTED` with `file:line` for production defects."* Include only `<WORKTREE>` diff/callers, settled plan/root-cause summary, `AGENTS.md`, and the 1-line test/compile status summary.
   - For report/document tasks (`design_plan`, `plan_review`, `plan_refine`, `test_design`, `bug_triage`, `code_review`): ask the CLI to output the complete Markdown report directly as its final response (`swarm-worker.mjs` automatically saves it to `runs/<run_id>/last_message.txt`), instead of writing extra temp files inside the child CLI.
2. Run via `run_command` (`WaitMsBeforeAsync: 5000`, `NotificationTimeoutSeconds: 240`):
   - Fresh (`<REF_RUN_ID_OR_NONE>` is `NONE`, `test_design`, or a new `implement` batch): `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" run --task <TASK_NAME> --swarm-id <SWARM_ID> --tag <WORKER_NAME> --cwd "<TARGET_CWD>" --prompt-file "$env:TEMP\hybrid-swarm-<WORKER_NAME>-<TASK_NAME>.md"`
   - Same-lineage continuation (`<REF_RUN_ID>` provided): `node "$env:USERPROFILE\.gemini\config\plugins\hybrid-swarm\skills\hybrid-swarm\scripts\swarm-worker.mjs" resume --run <REF_RUN_ID> --task <TASK_NAME> --swarm-id <SWARM_ID> --tag <WORKER_NAME> --cwd "<TARGET_CWD>" --prompt-file "$env:TEMP\hybrid-swarm-<WORKER_NAME>-<TASK_NAME>.md"`
   If the 4m notification fires while running, run `active --swarm-id <SWARM_ID> --tail 5`, post a short progress update without `@mention`, and keep waiting.
3. On exit: if `ok=false`, report the error to `@coordinator` and stop. If `ok=true`, check `git status` / `git diff --stat` and post `<TARGET_CWD>`, `run_id`, `session_id`, `last_message.txt` path (for report/document tasks), changed files, and summary to `<NEXT_RECIPIENT>` (and `@coordinator`).
```

- **Native Specialist Workers** *(when a row is `Antigravity (Native)` and uses a dedicated worker)*: Pin `swarm(action="add", model="<row LLM>")` to the exact model from `node $runner tasks`:
  - `architect` (`design_plan` / `plan_refine` / `test_design` when row model != Coordinator): Follow the Stage Contract above, write `design-plan.md` / `test-design.md` to your own `<Artifact Directory Path>` (or `$env:TEMP\hybrid-swarm-<SWARM_ID>-<doc>.md` without `ArtifactMetadata`), and post the exact absolute file path + concise summary (including 1-line `Blast Radius` for `design_plan`) to `@coordinator`.
  - `verifier` (`bug_triage` / `code_review`): For `bug_triage`, inspect logs/code read-only and post root-cause diagnosis + 1-line `Blast Radius` to `@coordinator`. For `code_review`, treat completed `test_regression` status and upstream diagnosis/plan conclusions as settled, audit only the production `git diff` and direct callers against `AGENTS.md`, and post `VERIFIED` (optional non-code remarks under Notes) or `CHANGES_REQUESTED` (production-code defects with `file:line`) to `@coordinator`.
