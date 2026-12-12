---
name: codex-executor
description: >-
  Delegate read-only general research, literature and paper reviews, documentation and web lookups, and factual investigations to the local OpenAI Codex CLI. Also use it for implementation, refactoring, test fixes, code review, experiments, benchmarks, prototypes, and command-heavy evaluations or data collection.
---

# Codex Executor Skill

Use the `codex-executor` MCP tools for evidence-based research and investigation, from paper and documentation reviews to codebase verification, root-cause analysis, and log or trace audits. Delegate implementation and command-heavy work using the execution rules below. Live events stream to the **Codex Executor** side panel.

## The three MCP tools

- **`codex`** runs `mode: "exec"` (new task or resume via `session_id`) and `mode: "review"` (`review_target` can be `"uncommitted"`, `"base:<branch>"`, or `"commit:<sha>"`). `auto_review` defaults to `false` and enables Codex Guardian only for `workspace-write` exec and resume jobs.
- **`codex_job`** supports `status`, `list` (with `scope` and `limit`), and `wait` after an early return. Use `codex_job(action="steer", job_id="...", prompt="...")` to update a running turn without restarting it. Steering returns immediately. Use `cancel` for graceful `turn/interrupt`. Managed worktrees and explicit profiles use the CLI fallback with process cancellation and no steering.
- **`codex_info`** checks CLI health and reports defaults in `effective_defaults`. Request extra sections with `include: ["models", "subagents", "diagnostics"]`. Use `set_defaults` to save panel defaults, including `auto_review`, `subagent_model`, and `subagent_reasoning_effort`.

`mcp_config.json` sets `timeoutSeconds: -1` and `tools.codex.background: "always"`. A `codex` call runs as a native Antigravity background task and waits for completion by default (`wait_seconds: -1`). Dispatch independent calls in parallel or end the turn and let Antigravity wake you on completion. The default flow requires no wait polling.

Concise running responses show `steps`, `idle_seconds`, and the latest agent message when available. Finished responses show the summary or an error. Use `codex_job` with `detail: "full"` for failure diagnostics. Do not request it while a job is running. The Sidecar retains its full disk snapshots.

## Model & Reasoning Effort

- Use `gpt-6.2-sol` for routine tasks with `reasoning_effort: "medium"`, or `"high"` for work that needs deeper analysis.
- Use `gpt-6.3-astra` for complex work across modules or work that requires coordinating multiple subagents. Choose `"medium"` or `"high"` based on complexity. Use `"max"`, `"ultra"`, or `"persistent"` when the model supports the level and the task needs it.
- For permitted delegation, pair `model: "gpt-6.3-astra"` with `subagent_policy: "prefer"`, `subagent_model: "gpt-6.2-sol"`, and `subagent_reasoning_effort: "medium"` or `"high"`. The `auto`, `prefer`, and `default` policies pass these overrides through the native `agents.default_subagent_model` and `agents.default_subagent_reasoning_effort` settings.
- Call `codex_info` with `include: ["models"]` to inspect `models.model_capabilities[slug]` from `~/.codex/models_cache.json`. Each entry contains `default_effort`, `levels` with `effort` and `description`, and `visibility`. Both effort fields accept safe custom identifiers.
- Omit effort and subagent settings to inherit the panel values. Pass `""` for either effort field or `subagent_model` to let Codex choose. Set `sandbox: "read-only"` explicitly for read-only work.

## Concise Prompts

- Reference workspace files, logs, and artifacts by path and relevant line range. Keep source code and full documents out of `prompt`.
- Use `plan_file` only for an existing plan or spec on disk. Do not create a file solely to pass it as `plan_file`.
- State the goal, constraints, and acceptance criteria or verification commands. Leave line-by-line implementation to Codex.
- When resuming with `session_id`, send only what changed, new instructions, or corrections.

## Read-Only Research & Investigation Brief

Delegate substantial or fact-sensitive research directly with `sandbox: "read-only"`. The same applies to benchmarks, measurements, evaluations, and data collection that require no writes. Read-only work requires no plan confirmation. Ask for source links or citations, file paths and line numbers, or relevant commands and output as applicable.

```json
{
  "mode": "exec",
  "sandbox": "read-only",
  "prompt": "Compare the documented timeout with observed behavior. Do not edit files. Cite the relevant documentation and include exact file paths, line numbers, commands run, and relevant output. Flag any remaining uncertainty."
}
```

## Write-Enabled Execution Brief

Present a concise plan and get user confirmation before write-enabled `exec` work, including experiment scripts, benchmarks, prototypes, or data collection that writes files. An explicit request to execute immediately counts as confirmation.

```markdown
## Goal
<1-2 sentences describing the exact outcome>

## Files & Context
- `<path/to/file>`: <why it matters>

## Constraints & Acceptance Criteria
- Preserve unrelated code/comments.
- Run `<test command>` and report exact results.
```
