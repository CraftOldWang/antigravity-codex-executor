---
name: codex-executor
description: >-
  Delegate code implementation, refactoring, test fixing, and code review to local OpenAI Codex CLI via the 3 consolidated `codex-executor` MCP tools (`codex`, `codex_job`, `codex_info`).
---

# Codex Executor Skill

Use the 3 `codex-executor` MCP tools (`codex`, `codex_job`, `codex_info`) to run Codex cleanly while streaming live events to the **Codex Executor** side panel.

## Tools Quick Guide

- **`codex`**: Unified entrypoint for `mode: "exec"` (new task or resume via `session_id`) and `mode: "review"` (`review_target`: `"uncommitted"`, `"base:<branch>"`, `"commit:<sha>"`). Always pass `conversation_id` (your current `Conversation ID` from `<user_information>`) so the Sidecar monitor filters to the current session. Inherits `model`, `reasoning_effort`, `subagent_policy`, `max_threads`, and `sandbox` from the side panel unless overridden per call.
- **`codex_job`**: Manage long-running jobs (`action: "wait" | "status" | "cancel"`). If `codex` returns `status: "running"`, call `codex_job` with `action: "wait"` instead of starting a new run.
- **`codex_info`**: Check Codex CLI health, discover available models & local subagents, and read or update side-panel defaults (`set_defaults`).

## Handoff Brief Template

Always provide a self-contained prompt (or `plan_file` for long plans):

```markdown
## Goal
<1-2 sentences describing the exact outcome>

## Files & Context
- `<path/to/file>`: <why it matters>

## Exact Changes
1. ...

## Constraints & Verification
- Preserve unrelated code/comments.
- Run `<test command>` and report exact results.
```
