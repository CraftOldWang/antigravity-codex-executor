#!/usr/bin/env python3
"""Read clean dialogue (user messages + per-turn final assistant replies) from local Codex threads.

Supports:
- Deep links: codex://threads/<uuid>, thread://<uuid>?hostId=local
- Bare UUIDs or unique prefixes
- Multi-segment rollouts (.jsonl and .jsonl.zst) across sessions/ and archived_sessions/
- Metadata lookup via session_index.jsonl and state_5.sqlite
- Fallback to thread_history_1.sqlite if rollout files are absent
"""

from __future__ import annotations

import argparse
import datetime as dt
import io
import json
import os
import pathlib
import re
import sqlite3
import subprocess
import sys
from typing import Any

# Ensure UTF-8 stdout/stderr on Windows consoles
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

UUID_RE = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)

# User-role messages that are actually system/framework/UI injections rather than human input
NOISE_PREFIXES = (
    "<environment_context>",
    "<permissions",
    "<user_instructions>",
    "<instructions>",
    "<INSTRUCTIONS>",
    "<skill>",
    "<collaboration_mode>",
    "<app-context>",
    "<subagent_notification>",
    "<turn_aborted>",
    "<external_codex_apps_open_page>",
    "<external_codex_apps_selected_page_",
    "# AGENTS.md instructions",
)


def get_codex_home(override: str | None = None) -> pathlib.Path:
    if override:
        return pathlib.Path(override).expanduser()
    env = os.environ.get("CODEX_HOME")
    if env:
        return pathlib.Path(env).expanduser()
    return pathlib.Path.home() / ".codex"


def strip_win_extended_prefix(path_str: str | None) -> str:
    if not path_str:
        return ""
    if path_str.startswith("\\\\?\\UNC\\"):
        return "\\\\" + path_str[8:]
    if path_str.startswith("\\\\?\\"):
        return path_str[4:]
    return path_str


def fmt_epoch(ts: int | float | None) -> str:
    if not ts:
        return ""
    try:
        # Handle ms vs s
        val = float(ts)
        if val > 1e12:
            val /= 1000.0
        return dt.datetime.fromtimestamp(val, tz=dt.timezone.utc).astimezone().strftime(
            "%Y-%m-%d %H:%M:%S"
        )
    except Exception:
        return str(ts)


def fmt_iso(ts: str | None) -> str:
    if not ts:
        return ""
    try:
        s = ts.replace("Z", "+00:00")
        return dt.datetime.fromisoformat(s).astimezone().strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        return ts


def parse_thread_id(raw: str) -> str:
    raw = raw.strip()
    m = UUID_RE.search(raw)
    if m:
        return m.group(0).lower()
    # Strip known schemes in case a short prefix was passed
    for prefix in ("codex://threads/", "thread://"):
        if raw.lower().startswith(prefix):
            raw = raw[len(prefix) :].split("?", 1)[0].split("/", 1)[0]
            break
    return raw.lower()


def open_sqlite_ro(db_path: pathlib.Path) -> sqlite3.Connection | None:
    if not db_path.exists():
        return None
    for suffix in ("?mode=ro", "?mode=ro&immutable=1"):
        try:
            uri = db_path.resolve().as_uri() + suffix
            return sqlite3.connect(uri, uri=True, timeout=2.0)
        except Exception:
            continue
    return None


def load_session_index(codex_home: pathlib.Path) -> dict[str, dict[str, Any]]:
    idx_path = codex_home / "session_index.jsonl"
    result: dict[str, dict[str, Any]] = {}
    if not idx_path.exists():
        return result
    try:
        with idx_path.open("r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                tid = str(obj.get("id", "")).lower()
                if tid:
                    result[tid] = obj
    except Exception:
        pass
    return result


def load_state_metadata(codex_home: pathlib.Path, tid: str) -> dict[str, Any]:
    meta: dict[str, Any] = {}
    con = open_sqlite_ro(codex_home / "state_5.sqlite")
    if not con:
        return meta
    try:
        cur = con.cursor()
        cols = [r[1] for r in cur.execute("PRAGMA table_info(threads)").fetchall()]
        row = cur.execute("SELECT * FROM threads WHERE id = ?", (tid,)).fetchone()
        if not row and len(tid) < 36:
            rows = cur.execute(
                "SELECT * FROM threads WHERE id LIKE ? ORDER BY updated_at DESC LIMIT 2",
                (f"{tid}%",),
            ).fetchall()
            if len(rows) == 1:
                row = rows[0]
        if row:
            d = dict(zip(cols, row))
            meta = {
                "id": d.get("id", tid),
                "title": d.get("title") or "",
                "name": d.get("name") or "",
                "cwd": strip_win_extended_prefix(d.get("cwd")),
                "rollout_path": strip_win_extended_prefix(d.get("rollout_path")),
                "archived": bool(d.get("archived")),
                "model": d.get("model") or "",
                "git_branch": d.get("git_branch") or "",
                "created_at": d.get("created_at"),
                "updated_at": d.get("updated_at"),
            }
            resolved_tid = meta["id"]
            children = cur.execute(
                "SELECT child_thread_id, status FROM thread_spawn_edges WHERE parent_thread_id = ?",
                (resolved_tid,),
            ).fetchall()
            parents = cur.execute(
                "SELECT parent_thread_id, status FROM thread_spawn_edges WHERE child_thread_id = ?",
                (resolved_tid,),
            ).fetchall()
            meta["children"] = [{"id": c[0], "status": c[1]} for c in children]
            meta["parents"] = [{"id": p[0], "status": p[1]} for p in parents]
    except Exception:
        pass
    finally:
        con.close()
    return meta


def resolve_prefix(codex_home: pathlib.Path, prefix: str) -> str:
    if UUID_RE.fullmatch(prefix):
        return prefix
    candidates: list[str] = []
    idx = load_session_index(codex_home)
    for k in idx:
        if k.startswith(prefix):
            candidates.append(k)
    con = open_sqlite_ro(codex_home / "state_5.sqlite")
    if con:
        try:
            for (tid,) in con.execute(
                "SELECT id FROM threads WHERE id LIKE ? LIMIT 10", (f"{prefix}%",)
            ).fetchall():
                if tid.lower() not in candidates:
                    candidates.append(tid.lower())
        except Exception:
            pass
        finally:
            con.close()
    if len(candidates) == 1:
        return candidates[0]
    if len(candidates) > 1:
        raise SystemExit(
            f"Ambiguous thread prefix '{prefix}'. Matches:\n  " + "\n  ".join(candidates[:10])
        )
    return prefix


def find_rollout_files(
    codex_home: pathlib.Path, tid: str, extra_hint: str | None = None
) -> tuple[list[pathlib.Path], list[str]]:
    found: dict[str, pathlib.Path] = {}
    errors: list[str] = []

    def on_err(e: OSError) -> None:
        errors.append(str(e))

    for sub in ("sessions", "archived_sessions"):
        root_dir = codex_home / sub
        if not root_dir.exists():
            continue
        for dirpath, _dirnames, filenames in os.walk(root_dir, onerror=on_err):
            for fn in filenames:
                if tid in fn.lower() and (fn.endswith(".jsonl") or fn.endswith(".jsonl.zst")):
                    p = pathlib.Path(dirpath) / fn
                    found[str(p).lower()] = p

    if extra_hint:
        hp = pathlib.Path(extra_hint)
        if hp.exists():
            found[str(hp).lower()] = hp
        elif pathlib.Path(str(hp) + ".zst").exists():
            z = pathlib.Path(str(hp) + ".zst")
            found[str(z).lower()] = z

    def sort_key(p: pathlib.Path) -> tuple[str, float]:
        # Rollout names start with rollout-YYYY-MM-DDTHH-MM-SS-...
        return (p.name, p.stat().st_mtime if p.exists() else 0.0)

    return sorted(found.values(), key=sort_key), errors


def read_rollout_lines(path: pathlib.Path) -> list[str]:
    if path.suffix == ".zst":
        # 1. python zstandard package
        try:
            import zstandard as zstd  # type: ignore

            with path.open("rb") as fh:
                dctx = zstd.ZstdDecompressor()
                with dctx.stream_reader(fh) as reader:
                    return io.TextIOWrapper(
                        reader, encoding="utf-8", errors="replace"
                    ).read().splitlines()
        except ImportError:
            pass
        # 2. Python 3.14+ stdlib compression.zstd
        try:
            from compression import zstd as std_zstd  # type: ignore

            return std_zstd.decompress(path.read_bytes()).decode(
                "utf-8", errors="replace"
            ).splitlines()
        except Exception:
            pass
        # 3. zstd CLI fallback
        res = subprocess.run(["zstd", "-dc", str(path)], capture_output=True)
        if res.returncode == 0:
            return res.stdout.decode("utf-8", errors="replace").splitlines()
        raise RuntimeError(
            f"Cannot decompress {path.name}: install Python 'zstandard' or 'zstd' CLI."
        )
    return path.read_text(encoding="utf-8", errors="replace").splitlines()


def extract_text_from_content(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if not isinstance(item, dict):
                continue
            itype = item.get("type", "")
            text = item.get("text") or item.get("input_text") or ""
            if text:
                parts.append(text)
            elif itype in ("input_image", "image_url", "image", "localImage"):
                parts.append("[IMAGE]")
        return "\n".join(parts)
    return str(content or "")


def unescape_ui_entities(text: str) -> str:
    return text.replace("&#x20;", " ").replace("&#x9;", "\t").strip()


def clean_user_text(raw: str) -> str | None:
    text = raw.strip()
    if not text:
        return None

    for prefix in NOISE_PREFIXES:
        if text.startswith(prefix):
            return None

    # Clean inline Response annotations wrapper while keeping user annotations & request
    if text.startswith("# Response annotations:"):
        parts: list[str] = []
        m = re.search(
            r"<response-annotations>\s*(.*?)\s*</response-annotations>",
            text,
            flags=re.DOTALL,
        )
        if m:
            try:
                anns = json.loads(m.group(1))
                for i, ann in enumerate(anns, 1):
                    comment = (ann.get("annotation") or "").strip()
                    quote = (ann.get("text") or "").strip()
                    if len(quote) > 220:
                        quote = quote[:220].rstrip() + "..."
                    if comment:
                        parts.append(f"[Annotation {i} on: \"{quote}\"]\n{comment}")
                    elif quote:
                        parts.append(f"[Selected quote {i}]: \"{quote}\"")
            except Exception:
                parts.append(m.group(1).strip())
        req_m = re.search(r"## My request:\s*(.*)", text, flags=re.DOTALL)
        if req_m and req_m.group(1).strip():
            parts.append(req_m.group(1).strip())
        cleaned = unescape_ui_entities("\n\n".join(p for p in parts if p))
        return cleaned or None

    # Clean interactive question replies
    if text.startswith("<send_user_message_question_reply>"):
        m = re.search(
            r"<send_user_message_question_reply>\s*(.*?)\s*</send_user_message_question_reply>",
            text,
            flags=re.DOTALL,
        )
        if m:
            try:
                items = json.loads(m.group(1))
                lines = []
                for it in items:
                    q = (it.get("question") or "").strip()
                    a = (it.get("answer") or "").strip()
                    if q and a:
                        lines.append(f"[Reply to question: {q}]\n{a}")
                    elif a:
                        lines.append(a)
                return unescape_ui_entities("\n\n".join(lines)) or None
            except Exception:
                pass

    # Clean referenced-chats framing boilerplate
    if text.startswith("## Referenced chats with Codex:"):
        req_m = re.search(r"## My request:\s*(.*)", text, flags=re.DOTALL)
        if req_m:
            return unescape_ui_entities(req_m.group(1)) or None

    return unescape_ui_entities(text) or None


def parse_rollout_segments(
    files: list[pathlib.Path], include_commentary: bool = False
) -> list[dict[str, Any]]:
    """Return a list of dialogue entries: {role, text, timestamp, segment, phase}."""
    entries: list[dict[str, Any]] = []
    last_user_text: str | None = None

    for seg_idx, path in enumerate(files, 1):
        lines = read_rollout_lines(path)
        pending_unphased_asst: dict[str, Any] | None = None
        saw_final_in_turn = False
        first_user_in_seg = True

        def flush_unphased() -> None:
            nonlocal pending_unphased_asst
            if pending_unphased_asst is not None and not saw_final_in_turn:
                entries.append(pending_unphased_asst)
            pending_unphased_asst = None

        for line in lines:
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue

            otype = obj.get("type")
            pl = obj.get("payload")
            if not isinstance(pl, dict):
                continue

            if otype == "event_msg" and pl.get("type") in ("task_complete", "turn_aborted"):
                flush_unphased()
                saw_final_in_turn = False
                continue

            if otype != "response_item" or pl.get("type") != "message":
                continue

            role = pl.get("role")
            ts = obj.get("timestamp", "")

            if role == "user":
                cleaned = clean_user_text(extract_text_from_content(pl.get("content", "")))
                if not cleaned:
                    continue
                flush_unphased()
                saw_final_in_turn = False
                # Deduplicate identical handoff user message at the start of a rolled-over segment
                if first_user_in_seg and seg_idx > 1 and cleaned == last_user_text:
                    first_user_in_seg = False
                    continue
                first_user_in_seg = False
                last_user_text = cleaned
                entries.append(
                    {
                        "role": "user",
                        "text": cleaned,
                        "timestamp": ts,
                        "segment": path.name,
                        "phase": "user",
                    }
                )
            elif role == "assistant":
                txt = extract_text_from_content(pl.get("content", "")).strip()
                if not txt:
                    continue
                phase = pl.get("phase")
                if phase == "final_answer":
                    pending_unphased_asst = None
                    saw_final_in_turn = True
                    entries.append(
                        {
                            "role": "assistant",
                            "text": txt,
                            "timestamp": ts,
                            "segment": path.name,
                            "phase": "final_answer",
                        }
                    )
                elif phase == "commentary":
                    if include_commentary:
                        entries.append(
                            {
                                "role": "assistant",
                                "text": txt,
                                "timestamp": ts,
                                "segment": path.name,
                                "phase": "commentary",
                            }
                        )
                else:
                    # Older rollouts without `phase`: keep only the final assistant msg in the turn
                    pending_unphased_asst = {
                        "role": "assistant",
                        "text": txt,
                        "timestamp": ts,
                        "segment": path.name,
                        "phase": "final",
                    }

        flush_unphased()

    return entries


def parse_from_thread_history_db(
    codex_home: pathlib.Path, tid: str, include_commentary: bool = False
) -> list[dict[str, Any]]:
    con = open_sqlite_ro(codex_home / "thread_history_1.sqlite")
    if not con:
        return []
    entries: list[dict[str, Any]] = []
    try:
        rows = con.execute(
            """
            SELECT item_type, created_at_ms, item_json
            FROM thread_items
            WHERE thread_id = ? AND item_type IN ('userMessage', 'agentMessage')
            ORDER BY rollout_ordinal ASC
            """,
            (tid,),
        ).fetchall()
        for item_type, created_ms, raw_json in rows:
            try:
                item = json.loads(raw_json)
            except Exception:
                continue
            ts = fmt_epoch(created_ms)
            if item_type == "userMessage":
                txt = clean_user_text(extract_text_from_content(item.get("content", "")))
                if txt:
                    entries.append(
                        {
                            "role": "user",
                            "text": txt,
                            "timestamp": ts,
                            "segment": "thread_history_1.sqlite",
                            "phase": "user",
                        }
                    )
            elif item_type == "agentMessage":
                phase = item.get("phase")
                if phase == "commentary" and not include_commentary:
                    continue
                txt = (item.get("text") or "").strip()
                if txt:
                    entries.append(
                        {
                            "role": "assistant",
                            "text": txt,
                            "timestamp": ts,
                            "segment": "thread_history_1.sqlite",
                            "phase": phase or "final",
                        }
                    )
    except Exception:
        pass
    finally:
        con.close()
    return entries


def group_into_turns(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    turns: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    for e in entries:
        if e["role"] == "user":
            if cur is not None:
                turns.append(cur)
            cur = {"user": [e], "assistant": []}
        else:
            if cur is None:
                cur = {"user": [], "assistant": [e]}
            else:
                cur["assistant"].append(e)
    if cur is not None:
        turns.append(cur)
    return turns


def first_line(text: str | None, limit: int = 100) -> str:
    if not text:
        return ""
    for line in text.splitlines():
        s = line.strip()
        if s:
            return s[:limit]
    return ""


def list_threads(codex_home: pathlib.Path, search: str | None, recent: int) -> str:
    idx = load_session_index(codex_home)
    rows: list[dict[str, Any]] = []
    con = open_sqlite_ro(codex_home / "state_5.sqlite")
    if con:
        try:
            q = """
                SELECT id, title, cwd, updated_at, archived, model
                FROM threads
                ORDER BY updated_at DESC
            """
            for tid, title, cwd, updated_at, archived, model in con.execute(q).fetchall():
                idx_entry = idx.get(tid.lower(), {})
                name = idx_entry.get("thread_name") or first_line(title, 80) or "(untitled)"
                rows.append(
                    {
                        "id": tid,
                        "name": name,
                        "title": title or "",
                        "cwd": strip_win_extended_prefix(cwd),
                        "updated": fmt_epoch(updated_at),
                        "archived": bool(archived),
                        "model": model or "",
                    }
                )
        except Exception:
            pass
        finally:
            con.close()

    if not rows and idx:
        for tid, obj in idx.items():
            rows.append(
                {
                    "id": tid,
                    "name": obj.get("thread_name") or "(untitled)",
                    "title": "",
                    "cwd": "",
                    "updated": fmt_iso(obj.get("updated_at")),
                    "archived": False,
                    "model": "",
                }
            )
        rows.sort(key=lambda r: r["updated"], reverse=True)

    if search:
        kw = search.lower()
        rows = [
            r
            for r in rows
            if kw in r["name"].lower()
            or kw in r["title"].lower()
            or kw in r["cwd"].lower()
            or kw in r["id"].lower()
        ]

    shown = rows[:recent]
    if not shown:
        return "No matching Codex threads found."

    out = [f"Found {len(rows)} thread(s) (showing {len(shown)}):"]
    for r in shown:
        flag = " [archived]" if r["archived"] else ""
        cwd_part = f" | cwd: {r['cwd']}" if r["cwd"] else ""
        out.append(f"- `{r['id']}` ({r['updated']}){flag} — {r['name']}{cwd_part}")
    return "\n".join(out)


def render_output(
    tid: str,
    meta: dict[str, Any],
    idx_entry: dict[str, Any],
    rollout_files: list[pathlib.Path],
    turns: list[dict[str, Any]],
    mode: str,
    info_only: bool,
    last_n: int | None,
    max_chars: int | None,
    source_label: str,
) -> str:
    thread_name = (
        idx_entry.get("thread_name")
        or meta.get("name")
        or first_line(meta.get("title"), 100)
        or "(untitled)"
    )

    lines: list[str] = [
        f"# Codex Thread: {thread_name}",
        "",
        f"- **Thread ID**: `{tid}`",
        f"- **Deep Link**: `codex://threads/{tid}`",
    ]
    if meta.get("cwd"):
        lines.append(f"- **Workspace (cwd)**: `{meta['cwd']}`")
    if meta.get("model"):
        lines.append(f"- **Model**: `{meta['model']}`")
    if meta.get("git_branch"):
        lines.append(f"- **Git Branch**: `{meta['git_branch']}`")
    if meta.get("created_at") or meta.get("updated_at"):
        lines.append(
            f"- **Time**: {fmt_epoch(meta.get('created_at'))} -> {fmt_epoch(meta.get('updated_at'))}"
        )
    elif idx_entry.get("updated_at"):
        lines.append(f"- **Updated**: {fmt_iso(idx_entry.get('updated_at'))}")
    if meta.get("archived"):
        lines.append("- **Archived**: yes")

    total_user = sum(len(t["user"]) for t in turns)
    total_asst = sum(len(t["assistant"]) for t in turns)
    lines.append(f"- **Source**: {source_label}")
    lines.append(
        f"- **Turns**: {len(turns)} ({total_user} user messages, {total_asst} final assistant replies)"
    )

    if rollout_files:
        lines.append(f"- **Rollout Segments ({len(rollout_files)})**:")
        for p in rollout_files:
            sz_kb = p.stat().st_size / 1024.0
            lines.append(f"  - `{p}` ({sz_kb:.1f} KB)")

    if meta.get("parents"):
        lines.append(
            "- **Parent Thread(s)**: "
            + ", ".join(f"`{p['id']}`" for p in meta["parents"])
        )
    if meta.get("children"):
        lines.append(
            f"- **Spawned Child Thread(s) ({len(meta['children'])})**: "
            + ", ".join(f"`{c['id']}`" for c in meta["children"])
        )

    if info_only:
        return "\n".join(lines) + "\n"

    selected_turns = list(enumerate(turns, 1))
    if last_n is not None and last_n > 0:
        selected_turns = selected_turns[-last_n:]
        lines.append(
            f"- **Filter**: showing last {len(selected_turns)} of {len(turns)} turns"
        )

    lines.append("")
    lines.append("---")
    lines.append("")

    for turn_no, turn in selected_turns:
        ts_raw = ""
        if turn["user"]:
            ts_raw = turn["user"][0].get("timestamp", "")
        elif turn["assistant"]:
            ts_raw = turn["assistant"][0].get("timestamp", "")
        ts_fmt = fmt_iso(ts_raw) if "T" in ts_raw else ts_raw
        ts_suffix = f" ({ts_fmt})" if ts_fmt else ""

        lines.append(f"## Turn {turn_no}{ts_suffix}")
        lines.append("")

        for u in turn["user"]:
            lines.append("### User")
            lines.append("")
            lines.append(u["text"])
            lines.append("")

        if mode != "user-only":
            for a in turn["assistant"]:
                label = "Assistant"
                if a.get("phase") == "commentary":
                    label = "Assistant (commentary)"
                body = a["text"]
                if max_chars is not None and len(body) > max_chars:
                    body = (
                        body[:max_chars].rstrip()
                        + f"\n\n...[truncated {len(a['text']) - max_chars} chars; pass --full to see all]..."
                    )
                lines.append(f"### {label}")
                lines.append("")
                lines.append(body)
                lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Extract clean user messages and final assistant replies from local Codex threads."
    )
    parser.add_argument(
        "target",
        nargs="?",
        help="Codex deep link (codex://threads/<uuid>, thread://<uuid>) or thread UUID/prefix",
    )
    parser.add_argument(
        "--info",
        action="store_true",
        help="Show thread metadata, rollout segments, and turn counts without printing dialogue",
    )
    parser.add_argument(
        "--mode",
        choices=("dialogue", "user-only"),
        default="dialogue",
        help="Extraction mode: 'dialogue' (user + final assistant reply, default) or 'user-only'",
    )
    parser.add_argument(
        "--last",
        type=int,
        default=None,
        help="Only output the last N turns",
    )
    parser.add_argument(
        "--max-chars",
        type=int,
        default=2500,
        help="Max characters per assistant reply (default: 2500; ignored with --full)",
    )
    parser.add_argument(
        "--full",
        action="store_true",
        help="Do not truncate assistant replies",
    )
    parser.add_argument(
        "--include-commentary",
        action="store_true",
        help="Include intermediate assistant commentary messages (off by default)",
    )
    parser.add_argument(
        "--out",
        type=str,
        default=None,
        help="Write rendered Markdown to this file path instead of stdout",
    )
    parser.add_argument(
        "--search",
        type=str,
        default=None,
        help="Search Codex threads by title, cwd, or ID",
    )
    parser.add_argument(
        "--recent",
        type=int,
        default=None,
        help="List the N most recently updated Codex threads",
    )
    parser.add_argument(
        "--codex-home",
        type=str,
        default=None,
        help="Override Codex home directory (default: $CODEX_HOME or ~/.codex)",
    )

    args = parser.parse_args()
    codex_home = get_codex_home(args.codex_home)

    if not codex_home.exists():
        print(f"Error: Codex home directory not found: {codex_home}", file=sys.stderr)
        return 1

    if args.search is not None or args.recent is not None:
        limit = args.recent if args.recent is not None else 20
        print(list_threads(codex_home, args.search, limit))
        return 0

    if not args.target:
        parser.error("Provide a thread link/ID, or use --recent / --search.")

    raw_tid = parse_thread_id(args.target)
    tid = resolve_prefix(codex_home, raw_tid)

    idx = load_session_index(codex_home)
    idx_entry = idx.get(tid, {})
    meta = load_state_metadata(codex_home, tid)

    rollout_files, walk_errors = find_rollout_files(
        codex_home, tid, extra_hint=meta.get("rollout_path")
    )

    if rollout_files:
        entries = parse_rollout_segments(
            rollout_files, include_commentary=args.include_commentary
        )
        source_label = f"rollout files ({len(rollout_files)} segment(s))"
    else:
        entries = parse_from_thread_history_db(
            codex_home, tid, include_commentary=args.include_commentary
        )
        source_label = "thread_history_1.sqlite (fallback)"

    if not entries and not meta and not idx_entry:
        msg = f"Thread '{tid}' not found under {codex_home}."
        if walk_errors:
            msg += (
                "\nPermission errors occurred while scanning ~/.codex "
                "(likely due to sandbox restrictions — re-run outside sandbox):\n  "
                + "\n  ".join(walk_errors[:5])
            )
        print(msg, file=sys.stderr)
        return 2

    turns = group_into_turns(entries)
    max_chars = None if args.full else args.max_chars

    output = render_output(
        tid=tid,
        meta=meta,
        idx_entry=idx_entry,
        rollout_files=rollout_files,
        turns=turns,
        mode=args.mode,
        info_only=args.info,
        last_n=args.last,
        max_chars=max_chars,
        source_label=source_label,
    )

    if args.out:
        out_path = pathlib.Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(output, encoding="utf-8")
        print(
            f"Wrote {out_path} ({out_path.stat().st_size} bytes, {len(turns)} turns, "
            f"{len(rollout_files)} segment(s))",
            file=sys.stderr,
        )
    else:
        sys.stdout.write(output)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
