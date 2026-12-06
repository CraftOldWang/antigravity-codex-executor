---
name: codex-executor
description: >-
  Delegate read-only general research, literature and paper reviews, documentation and web lookups, and factual investigations to the local OpenAI Codex CLI. Also use it for implementation, refactoring, test fixes, code review, experiments, benchmarks, prototypes, and command-heavy evaluations or data collection.
---

# Codex Executor Skill

Use the `codex-executor` MCP tools for evidence-based research and investigation, from paper and documentation reviews to codebase verification, root-cause analysis, and log or trace audits. Delegate implementation and command-heavy work using the execution rules below. Live events stream to the **Codex Executor** side panel.

## The three MCP tools

- **`codex`** runs `mode: "exec"` (new task or resume via `session_id`) and `mode: "review"` (`review_target` can be `"uncommitted"`, `"base:<branch>"`, or `"commit:<sha>"`). `auto_review` defaults to `false` and enables Codex Guardian only for `workspace-write` exec and resume jobs.
- **`codex_job`** checks or cancels a job with `action: "status"` or `"cancel"`. Use `action: "list"` with `scope: "current"` or `"all"` and `limit` to find recent jobs. Use `action: "wait"` if the initial call returned while running because it used `wait_seconds: 0` or a positive limit.
- **`codex_info`**: Check CLI health and effective defaults. Request extra sections with `include: ["models", "subagents", "diagnostics"]` and update side-panel defaults with `set_defaults`, including the optional `auto_review` boolean.

`mcp_config.json` sets `timeoutSeconds: -1` and `tools.codex.background: "always"`. A `codex` call runs as a native Antigravity background task and waits for completion by default (`wait_seconds: -1`). Dispatch independent calls in parallel or end the turn and let Antigravity wake you on completion. The default flow requires no wait polling.

Concise running responses show `steps`, `idle_seconds`, and the latest agent message when available. Finished responses show the summary or an error. Use `codex_job` with `detail: "full"` for failure diagnostics. Do not request it while a job is running. The Sidecar retains its full disk snapshots.

## Model & Reasoning Effort

- Select `hydrogen` to run WSL2 `agy --sandbox` through `codex`. Hydrogen defaults to `xhigh`. For a review, use `mode: "exec"` with `sandbox: "read-only"`. Pass the returned `session_id` to continue on the same worker.

- Use `gpt-6.2-astra` with `reasoning_effort: "high"` for large, complex, cross-module, or multi-subagent tasks, or `"medium"` for moderate complexity. Astra can coordinate subagents when permitted.
- Route small, well-bounded, or routine tasks directly to `gpt-6.2-sol` with `reasoning_effort: "medium"`, or `"high"` for non-trivial work. Examples include single-file edits, minor bug fixes, unit tests, doc tweaks, and simple checks.
- Inherit `sandbox`, `subagent_policy`, `max_threads`, and `auto_review` from the side panel unless explicitly overridden. Set `sandbox: "read-only"` explicitly for read-only work.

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
