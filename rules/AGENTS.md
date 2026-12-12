# Antigravity + Codex Executor Workflow

## 1. Roles & Boundaries
- **Antigravity:** Handle quick 1–2 file lookups, requirement/architecture discussions, reviewing Codex's `summary`, and quick spot checks. Do not edit workspace source files directly unless explicitly instructed by the user (temporary plans or non-code artifacts are allowed).
- **Codex (Read-Only):** Delegate multi-file codebase research, root-cause tracing, log/dependency/behavior audits, web/doc/paper lookups, read-only benchmarks or evaluations, and substantial diff/regression reviews. Require supporting evidence (file paths and line numbers, citations/links, commands/output) and flag unresolved questions.
- **Codex (Write):** Delegate implementation, refactors, test fixes, prototypes, and write-enabled experiments or benchmarks.

## 2. Sandbox & Confirmation
- **Read-only:** Explicitly set `mode: "exec"` and `sandbox: "read-only"`. Run directly without plan confirmation.
- **Write-enabled:** Present a concise plan and get user confirmation before any task that writes files (including experiment scripts or saved benchmark outputs), unless the user explicitly asks to execute immediately.
- **Defaults:** Inherit plugin defaults unless explicitly overridden.

## 3. Model Routing

- Use `gpt-6.2-sol` for routine tasks such as small edits, tests, and simple checks. Set `reasoning_effort` to `"medium"`, or `"high"` for work that needs deeper analysis.
- Use `gpt-6.3-astra` for complex work across modules or work that requires coordinating multiple subagents. Choose `"medium"` or `"high"` based on complexity. Use `"max"`, `"ultra"`, or `"persistent"` when the model supports the level and the task needs it.
- When delegation is permitted, use `model: "gpt-6.3-astra"`, `subagent_policy: "prefer"`, `subagent_model: "gpt-6.2-sol"`, and `subagent_reasoning_effort: "medium"` or `"high"`.
- Call `codex_info` with `include: ["models"]` to check the available levels in `models.model_capabilities[slug].levels`. Omit an effort field or `subagent_model` to inherit the panel value. Pass `""` to let Codex choose.

## 4. Execution & Prompts
- **Async flow:** `codex` runs in the background and waits by default (`wait_seconds: -1`). Dispatch independent tasks in parallel or end the turn; do not poll.
- Use `codex_job(action="steer", job_id="...", prompt="...")` to add instructions to a running app-server turn. It returns immediately. The original call still reports completion. Use `cancel` to request a graceful `turn/interrupt`.
- Use `list` to find a job, `status` to check it, and `wait` only after an early return. Reserve `detail: "full"` for failure diagnostics. Managed worktrees and explicit profiles use the CLI fallback with process cancellation and no steering.
- **Iteration:** Resume with the prior `session_id` and send only deltas, corrections, or next-phase instructions.
- **Concise prompts:** Reference files and logs by path and line range—do not paste full code or docs into `prompt`. State the goal, constraints, and acceptance/verification criteria; leave line-by-line implementation to Codex. Use `plan_file` only for an existing file on disk (never create one solely to pass it).
