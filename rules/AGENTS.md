# Antigravity + Codex Executor Workflow

When the `codex-executor` plugin is active, follow this division of responsibility:

## 1. Plan & Discuss (Antigravity)
- Handle quick lookups in one or two files, clarify requirements, discuss architecture and trade-offs, and communicate with the user.

### Read-Only Research & Investigation (Codex First)
- Delegate substantial or fact-sensitive research directly to `codex` with `mode: "exec"` and `sandbox: "read-only"`. This covers general research, literature and paper reviews, documentation and web lookups, and factual investigations such as multi-file codebase research, root-cause tracing, log or trace audits, and dependency or behavior verification. Read-only work requires no plan confirmation.
- Ask for evidence that supports each finding, such as source links or citations, file paths and line numbers, and relevant commands and output. Flag unresolved questions.

## 2. Execute (Codex via MCP)
The three MCP tools are `codex`, `codex_job`, and `codex_info`.
- Delegate implementation, refactors, test fixes, code review, experiments, benchmarks, prototypes, and command-heavy evaluations or data collection to Codex.
- Run benchmarks, measurements, evaluations, and data collection directly with `sandbox: "read-only"` when they require no writes. Present a concise plan and get user confirmation before write-enabled `exec` work, including writing experiment scripts or saving benchmark results. An explicit request to execute immediately counts as confirmation.
- `auto_review` defaults to `false`. It routes approval requests to Codex Guardian for `workspace-write` exec and resume jobs. Update the default through `codex_info.set_defaults` or the side panel.
- `mcp_config.json` sets `timeoutSeconds: -1` and `tools.codex.background: "always"`. Each `codex` call runs as a native Antigravity background task and waits for completion by default (`wait_seconds: -1`). Dispatch independent tasks in parallel or end the turn and let Antigravity wake you when a task finishes.
- Use `codex_job` on demand for `status`, `cancel`, or `list` (with `scope` and `limit`). If an initial call used `wait_seconds: 0` or a positive limit and returned while running, use `action: "wait"` to wait for completion. The default background flow requires no repeated wait calls.
- Running responses include `steps` and `idle_seconds`. Use `detail: "full"` for failure diagnostics. Do not request it while a job is running.
- Use `codex_info` for CLI health and effective defaults; request extra details through `include` (`"models"`, `"subagents"`, `"diagnostics"`) and update defaults through `set_defaults`.
- Do not directly edit workspace source files unless the user explicitly instructs Antigravity to edit directly. (Temporary plan files or non-code artifacts are allowed.)

### Model & Reasoning Effort
- Select `hydrogen` through `codex` or the side panel to run WSL2 `agy --sandbox`. Hydrogen defaults to `xhigh`. Use `workspace-write` for edits or `mode: "exec"` with `sandbox: "read-only"` for review. Resume with the returned `session_id` to keep the same worker.
- Use `gpt-6.2-astra` with `reasoning_effort: "high"` for large, complex, cross-module, or multi-subagent tasks, or `"medium"` for moderate complexity. Astra can coordinate subagents when permitted.
- Route small, well-bounded, or routine tasks directly to `gpt-6.2-sol` with `reasoning_effort: "medium"`, or `"high"` for non-trivial work. Examples include single-file edits, minor bug fixes, unit tests, doc tweaks, and simple checks.
- Inherit `sandbox`, `subagent_policy`, and `auto_review` from the **Codex Executor** side panel (`sidecar://codex-executor/panel/`) unless explicitly overridden. Set `sandbox: "read-only"` explicitly for read-only work.

### Concise Prompts
- Reference workspace files, logs, and artifacts by path and relevant line range. Keep source code and full documents out of `prompt`.
- Use `plan_file` only for an existing plan or spec on disk. Do not create a file solely to pass it as `plan_file`.
- State the goal, constraints, and acceptance criteria or verification commands. Leave line-by-line implementation to Codex.

## 3. Verify & Iterate (Antigravity)
- Check Codex's `summary` and handle quick spot checks directly. Prefer Codex for substantial regression verification, diff review, or edge-case inspection, using `sandbox: "read-only"` for checks that require no writes.
- For follow-up fixes or next phases, resume with the prior `session_id` and send only what changed, new instructions, or corrections.
