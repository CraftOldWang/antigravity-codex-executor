# Antigravity + Codex Executor Workflow

When the `codex-executor` plugin is active, follow this division of responsibility:

## 1. Plan & Discuss (Antigravity)
- Explore the workspace read-only (`read_file`, search, read-only inspection) and discuss requirements, architecture, trade-offs, and edge cases directly with the user.
- Present a concise implementation plan and wait for user confirmation before delegating code changes—unless the user explicitly asks to execute immediately.

## 2. Execute (Codex via MCP)
- Once confirmed, delegate workspace code changes, refactors, test runs, and reviews to the `codex-executor` MCP tools (`codex`, `codex_job`, `codex_info`) rather than editing workspace source files directly.
- By default, `codex` automatically inherits the model, thinking effort, subagent policy, and sandbox configured in the user's **Codex Executor** side panel (`sidecar://codex-executor/panel/`). Only pass override parameters when the user requests one for that specific task.
- Always pass `conversation_id` (the active `Conversation ID` from `<user_information>`) to `codex` so the Sidecar live monitor scopes the task to the current Antigravity session.
- Provide a self-contained brief (goal, target files, exact changes, constraints, verification command).
- If `codex` returns `status: "running"`, continue waiting with `codex_job` (`action: "wait"`) instead of launching duplicate runs.
- Do not directly edit workspace source files unless the user explicitly instructs Antigravity to edit directly. (Temporary plan files or non-code artifacts are allowed.)

## 3. Verify & Iterate (Antigravity)
- After Codex finishes, check `summary`, `changed_files`, and `git_diff_stat`, inspect modified files or run checks if needed.
- For follow-up fixes or next phases, call `codex` with `session_id` from the prior run rather than starting from scratch.
