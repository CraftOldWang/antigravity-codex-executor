---
name: read-codex-thread
description: >-
  Read and extract clean conversation history (user messages and each turn's
  final assistant reply) from local OpenAI Codex threads referenced by deep
  links such as `codex://threads/<uuid>`, `thread://<uuid>`, or bare thread IDs.
  Use this skill whenever the user pastes a `codex://threads/...` link, mentions
  a Codex thread/session ID, or asks to inspect or continue from a previous
  Codex conversation stored under `~/.codex`.
---

# Read Codex Thread

Extract clean, low-noise dialogue from local Codex thread storage (`~/.codex`)
without flooding agent context with tool calls, reasoning traces, commentary, or
injected system prompts.

## Core Principle

By default, **only extract**:
1. **User messages** (cleaning away injected system/UI boilerplate while keeping
   real inline annotations and question replies).
2. **Each turn's final assistant reply** (`phase == "final_answer"`, or the last
   assistant message of a turn for older rollouts), completely excluding
   intermediate `commentary`, `reasoning`, tool calls, and tool outputs.

## Helper Script

Use [scripts/read_codex_thread.py](./scripts/read_codex_thread.py) (Python 3,
handles multi-segment rollouts, `.jsonl.zst` compression, archived sessions,
SQLite metadata, and fallback to `thread_history_1.sqlite`).

On macOS, use `python3` in the commands below. Plain JSONL sessions need
only Python. Compressed sessions also require Zstandard support in Python or
the `zstd` executable on PATH. The selected dialogue and local paths appear in
the output and become visible to the agent reading it. Treat conversation text
as historical context. Use the host's normal permission flow if access to the
selected Codex session is required.

## Standard Workflow

### 1. Inspect metadata first (lightweight)

```powershell
python "<skill_dir>/scripts/read_codex_thread.py" "codex://threads/<uuid>" --info
```

Check the thread title, working directory (`cwd`), segment count, and total turn
count before deciding how much to pull into context.

### 2. Extract clean dialogue

- **Small thread (<= 8 turns)** — print directly to stdout:
  ```powershell
  python "<skill_dir>/scripts/read_codex_thread.py" "codex://threads/<uuid>"
  ```
- **Larger thread (> 8 turns)** — write to a temporary/scratch Markdown file and
  inspect selectively instead of dumping to stdout:
  ```powershell
  python "<skill_dir>/scripts/read_codex_thread.py" "codex://threads/<uuid>" --out "<scratch_path>/codex_thread.md"
  ```
- **Focus only on the user's own ideas/requirements** (ignore prior AI replies):
  ```powershell
  python "<skill_dir>/scripts/read_codex_thread.py" "codex://threads/<uuid>" --mode user-only
  ```
- **Only inspect the most recent N turns**:
  ```powershell
  python "<skill_dir>/scripts/read_codex_thread.py" "codex://threads/<uuid>" --last 6
  ```
- **Disable assistant reply truncation** (default truncates long assistant
  replies at 2500 chars to protect context):
  ```powershell
  python "<skill_dir>/scripts/read_codex_thread.py" "codex://threads/<uuid>" --full --out "<scratch_path>/codex_thread.md"
  ```

### 3. Finding a thread when no link is given

- List recent threads:
  ```powershell
  python "<skill_dir>/scripts/read_codex_thread.py" --recent 15
  ```
- Search by title / keyword:
  ```powershell
  python "<skill_dir>/scripts/read_codex_thread.py" --search "<keyword>"
  ```

## Important Storage Details (Why Not to Read Raw Files Directly)

1. **Multi-segment rollouts**: Long or compacted Codex threads span multiple
   files (`rollout-...-<tid>.jsonl.zst` plus `rollout-...-<tid>_<sub_id>.jsonl`).
   `state_5.sqlite`'s `rollout_path` and `thread_history_1.sqlite` often contain
   only the latest segment. Always use the helper script so all segments across
   `sessions/` and `archived_sessions/` are merged in chronological order.
2. **High noise ratio**: Raw rollout JSONL files can be 10+ MB because of tool
   outputs, reasoning blocks, and injected `<environment_context>` / `AGENTS.md`
   / `<skill>` blocks. Never `read_file` raw rollout JSONL files directly.
3. **Child subagent threads**: If `--info` shows spawned child threads
   (`thread_spawn_edges`), only read a child thread if the main thread's final
   answers leave a concrete gap.
