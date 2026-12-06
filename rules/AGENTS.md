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
- **`gpt-6.2-sol` (Default):** Use for routine or well-bounded tasks (single-file edits, minor fixes, unit tests, doc tweaks, simple checks). Default to `reasoning_effort: "medium"`, or `"high"` for non-trivial work.
- **`gpt-6.2-astra`:** Use for difficult tasks requiring decomposition, cross-module changes, or multi-subagent coordination (`reasoning_effort: "high"`, or `"medium"` for moderate complexity). Can coordinate subagents when permitted.

## 4. Execution & Prompts
- **Async flow:** `codex` runs in the background and waits by default (`wait_seconds: -1`). Dispatch independent tasks in parallel or end the turn; do not poll.
- **Job control (`codex_job`):** Use on demand for `status`, `cancel`, or `list`; only call `action: "wait"` if a prior call returned early with a non-default `wait_seconds`. Never pass `detail: "full"` while running (use for failure diagnostics only).
- **Iteration:** Resume with the prior `session_id` and send only deltas, corrections, or next-phase instructions.
- **Concise prompts:** Reference files and logs by path and line range—do not paste full code or docs into `prompt`. State the goal, constraints, and acceptance/verification criteria; leave line-by-line implementation to Codex. Use `plan_file` only for an existing file on disk (never create one solely to pass it).