import fs from "node:fs";
import * as zlib from "node:zlib";
import { findRollout, rolloutLines, rolloutTokens } from "./codex-rollout-usage.mjs";

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const EVENT_LIMIT = 60;
const MESSAGE_LIMIT = 4_000;
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const CACHE_LIMIT = 24;
const detailCache = new Map();
const ROOT_SOURCES = new Set(["cli", "exec", "vscode", "mcp", "app_server"]);
const IGNORED_TYPES = new Set(["world_state", "inter_agent_communication_metadata"]);
const IGNORED_ITEMS = new Set(["reasoning", "additional_tools"]);
const TOOL_OUTPUTS = new Set(["function_call_output", "custom_tool_call_output"]);
const ROW_PREFIX = /^\s*\{\s*(?:"timestamp"\s*:\s*"[^"]*"\s*,\s*)?"type"\s*:\s*"([^"]+)"(?:\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"([^"]+)")?/;

function json(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function time(value) {
  // Lifecycle payloads use Unix seconds while item timestamps use milliseconds.
  const ms = typeof value === "number"
    ? value < 1e11 ? value * 1000 : value
    : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part?.type !== "encrypted_content" && typeof part?.text === "string")
    .map((part) => part.text).join("\n");
}

function clip(text, limit = MESSAGE_LIMIT) {
  return text.length > limit ? text.slice(0, limit) + "…" : text;
}

function commandText(command) {
  return clip(Array.isArray(command) ? command.join(" ") : contentText(command));
}

function changePaths(changes) {
  const paths = Array.isArray(changes)
    ? changes.map((change) => typeof change === "string" ? change : change?.path)
    : Object.keys(changes ?? {});
  return paths.filter((file) => typeof file === "string").slice(0, EVENT_LIMIT).map((file) => clip(file));
}

function commandEvent(command, exitCode) {
  return { type: "command_execution", command: commandText(command), exit_code: Number.isInteger(exitCode) ? exitCode : null };
}

function resultExitCode(output) {
  const raw = typeof output === "string" ? json(output) : output;
  const code = raw?.exit_code ?? raw?.metadata?.exit_code;
  if (Number.isInteger(code)) return code;
  const match = contentText(output).match(/^(?:Process exited with code|Exit code):?\s*(-?\d+)\b/m);
  return match ? Number(match[1]) : null;
}

function patchChanges(patch) {
  return Array.from(patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm), (match) => match[1].trim())
    .slice(0, EVENT_LIMIT);
}

function parseDetail(lines, id, detail) {
  let ordinal = -1;
  let historyEnd = 0;
  let inherited = false;
  let hasLocalMetadata = false;
  let hasForeignMetadata = false;
  let activeTurn = null;
  let starts = 0;
  let foundDelegation = false;
  let latestAssistant = null;
  let reportedUsage = false;
  const pending = new Map();
  const seenItems = new Set();
  const events = detail.events;

  function append(event, timestamp, itemId) {
    if (itemId && seenItems.has(itemId)) return;
    if (itemId) {
      seenItems.add(itemId);
      if (seenItems.size > EVENT_LIMIT) seenItems.delete(seenItems.values().next().value);
    }
    if (timestamp != null) event.timestamp = timestamp;
    events.push(event);
    if (events.length > EVENT_LIMIT) events.shift();
  }

  function assistant(text, phase, timestamp, itemId) {
    if (!text) return;
    latestAssistant = text;
    if (phase === "final_answer" || phase === "final") {
      detail.summary = latestAssistant;
    } else {
      append({ type: "agent_message", text: clip(text) }, timestamp, itemId);
    }
  }

  function finish(status, data, timestamp) {
    detail.status = status;
    detail.finished_at = time(data.completed_at ?? data.finished_at) ?? timestamp;
    if (status === "completed") {
      const message = contentText(data.last_agent_message);
      detail.summary = message || detail.summary || latestAssistant;
    }
    if (starts <= 1 && Number.isFinite(data.duration_ms)) {
      detail.elapsed_seconds = Math.max(0, data.duration_ms / 1000);
    }
  }

  for (const line of lines) {
    ordinal++;
    if (ordinal < historyEnd || !line) continue;
    const prefix = ROW_PREFIX.exec(line);
    if (IGNORED_TYPES.has(prefix?.[1]) || (prefix?.[1] === "response_item" &&
        (IGNORED_ITEMS.has(prefix[2]) || (!pending.size && TOOL_OUTPUTS.has(prefix[2]))))) continue;
    const row = json(line);
    const data = row?.payload ?? row;
    if (!data) continue;
    const timestamp = time(row.timestamp);
    const type = row.type === "event_msg" ? data.type : row.type;

    if (type === "session_meta") {
      const metaId = data.id ?? data.session_id;
      if (hasLocalMetadata || (metaId && metaId.toLowerCase?.() !== id)) {
        // Older forked logs may include a second, inherited session header.
        if (metaId && metaId.toLowerCase?.() !== id) {
          hasForeignMetadata = true;
          inherited = true;
        }
        continue;
      }
      const childMetadata = data.thread_source === "subagent" || data.source?.subagent ||
        data.parent_thread_id || data.agent_nickname || data.nickname || (data.agent_path && data.agent_path !== "/root");
      if (data.thread_source === "user" || (!childMetadata && ROOT_SOURCES.has(data.source))) return null;
      const spawn = data.source?.subagent?.thread_spawn;
      hasLocalMetadata = true;
      historyEnd = Number.isSafeInteger(data.subagent_history_start_ordinal) ? data.subagent_history_start_ordinal : 0;
      detail.started_at = time(data.started_at ?? data.timestamp) ?? timestamp;
      detail.model = data.model ?? spawn?.model ?? null;
      detail.reasoning_effort = data.reasoning_effort ?? spawn?.reasoning_effort ?? null;
      detail.nickname = data.agent_nickname ?? data.nickname ?? spawn?.agent_nickname ?? null;
      detail.agent_path = data.agent_path ?? spawn?.agent_path ?? null;
      continue;
    }

    if (data.thread_id && data.thread_id.toLowerCase?.() !== id) continue;
    if (data.thread_id?.toLowerCase?.() === id || (type === "response_item" && data.type === "agent_message" &&
        data.recipient && data.recipient === detail.agent_path)) inherited = false;
    if (inherited) continue;

    if (type === "thread_settings_applied" || type === "turn_context") {
      const settings = data.thread_settings ?? data;
      detail.model = settings.model ?? detail.model;
      detail.reasoning_effort = settings.reasoning_effort ?? settings.effort ?? detail.reasoning_effort;
    } else if (type === "task_started" || type === "turn_started") {
      activeTurn = data.turn_id ?? null;
      starts++;
      detail.started_at ??= time(data.started_at) ?? timestamp;
      detail.status = "running";
      detail.finished_at = null;
      detail.elapsed_seconds = null;
      detail.summary = null;
      latestAssistant = null;
    } else if (data.turn_id && activeTurn && data.turn_id !== activeTurn && type !== "token_usage_record") {
      continue;
    } else if (type === "task_complete" || type === "turn.completed") {
      finish("completed", data, timestamp);
    } else if (type === "turn_aborted" || type === "task_cancelled") {
      finish("cancelled", data, timestamp);
    } else if (type === "task_failed" || type === "turn.failed") {
      finish("failed", data, timestamp);
      const error = contentText(data.error?.message ?? data.error ?? data.message);
      if (error) append({ type: "error", message: clip(error) }, timestamp);
    } else if (type === "token_usage_record") {
      const usage = rolloutTokens(data.thread_token_usage) ??
        (!activeTurn || data.turn_id === activeTurn ? rolloutTokens(data.turn_token_usage ?? data.usage) : null);
      if (usage) {
        detail.usage = usage;
        reportedUsage = true;
      }
    } else if (type === "token_count" && !reportedUsage) {
      detail.usage = rolloutTokens(data.info?.total_token_usage ?? data.total_token_usage) ?? detail.usage;
    } else if (type === "item_completed" || type === "item.completed") {
      const item = data.item;
      const when = time(data.completed_at_ms) ?? timestamp;
      if (!item) continue;
      if (item.type === "CommandExecution" || item.type === "command_execution") {
        if (pending.has(item.id)) pending.get(item.id).event.exit_code = item.exit_code ?? null;
        else append(commandEvent(item.command, item.exit_code), when, item.id);
      } else if (item.type === "FileChange" || item.type === "file_change") {
        if (pending.has(item.id)) pending.get(item.id).event.changes = changePaths(item.changes);
        else append({ type: "file_change", changes: changePaths(item.changes) }, when, item.id);
        if (item.status === "failed" && item.stderr) append({ type: "error", message: clip(item.stderr) }, when);
      } else if (item.type === "AgentMessage" || item.type === "agent_message") {
        assistant(contentText(item.content ?? item.text), item.phase, when, item.id);
      } else if (item.type === "Error" || item.type === "error") {
        const message = contentText(item.message);
        if (message) append({ type: "error", message: clip(message) }, when, item.id);
      }
    } else if (type === "response_item" && data.type === "agent_message") {
      const text = contentText(data.content);
      const messageType = text.match(/^Message Type:\s*(\w+)\b/m)?.[1];
      const remainder = text.match(/^Payload:[ \t]*(?:\r?\n)?([\s\S]*)/m)?.[1];
      const payload = remainder?.trim() ? remainder : null;
      const encrypted = Array.isArray(data.content) && data.content.some((part) => part?.type === "encrypted_content");
      if (!foundDelegation && (messageType === "NEW_TASK" || messageType === "FOLLOWUP_TASK") && (payload || encrypted)) {
        foundDelegation = true;
        detail.prompt = payload || null;
        detail.prompt_encrypted = !payload && encrypted;
      } else if (payload) {
        append({ type: "agent_message", text: clip(payload) }, timestamp, data.id);
      }
    } else if (type === "response_item" && data.type === "message") {
      const text = contentText(data.content);
      if (data.role === "assistant") {
        assistant(text, data.phase, timestamp, data.id);
      } else if (data.role === "user" && !detail.prompt && !detail.prompt_encrypted && text.trim() &&
          !/^(?:# AGENTS\.md instructions|<environment_context>|<user_instructions>)/.test(text)) {
        detail.prompt = text;
      }
    } else if (type === "user_message" && !detail.prompt && !detail.prompt_encrypted) {
      const text = contentText(data.message);
      if (text) detail.prompt = text;
    } else if (type === "agent_message" || type === "assistant_message") {
      assistant(contentText(data.message ?? data.text), data.phase, timestamp, data.id);
    } else if (type === "error") {
      const message = contentText(data.message);
      if (message) append({ type: "error", message: clip(message) }, timestamp);
    } else if (type === "response_item" && (data.type === "function_call" || data.type === "custom_tool_call")) {
      const tool = data.name?.split(/[.:]/).pop();
      if (!data.call_id || !["exec_command", "shell_command", "apply_patch"].includes(tool)) continue;
      const args = typeof data.arguments === "string" ? json(data.arguments) : data.arguments;
      const event = tool === "apply_patch"
        ? { type: "file_change", changes: patchChanges(contentText(data.input ?? args?.patch ?? args?.input)) }
        : commandEvent(args?.cmd ?? args?.command ?? data.input, null);
      pending.set(data.call_id, { tool, event });
      if (pending.size > EVENT_LIMIT) pending.delete(pending.keys().next().value);
      append(event, timestamp, data.call_id);
    } else if (type === "response_item" && TOOL_OUTPUTS.has(data.type)) {
      const call = pending.get(data.call_id);
      if (!call) continue;
      pending.delete(data.call_id);
      const exitCode = resultExitCode(data.output);
      if (call.tool !== "apply_patch") call.event.exit_code = exitCode ?? call.event.exit_code;
      else if ((exitCode !== null && exitCode !== 0) || data.status === "failed") {
        call.event.type = "error";
        call.event.message = clip(contentText(data.output) || "apply_patch failed");
        delete call.event.changes;
      }
    }
  }

  if (hasForeignMetadata && !hasLocalMetadata) return null;
  if (detail.elapsed_seconds == null && detail.started_at != null && detail.finished_at != null) {
    detail.elapsed_seconds = Math.max(0, (detail.finished_at - detail.started_at) / 1000);
  }
  return detail;
}

function* archivedLines(file) {
  const buffer = zlib.zstdDecompressSync(fs.readFileSync(file), { maxOutputLength: MAX_ARCHIVE_BYTES });
  let start = 0;
  while (start < buffer.length) {
    const next = buffer.indexOf(10, start);
    const end = next < 0 ? buffer.length : next;
    yield buffer.toString("utf8", start, end);
    start = end + 1;
  }
}

function statRollout(file) {
  if (!file) return null;
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() ? stat : null;
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
}

function liveDetail(detail) {
  if (!detail) return null;
  const result = structuredClone(detail);
  if (result.status === "running" && result.started_at != null) {
    result.elapsed_seconds = Math.max(0, (Date.now() - result.started_at) / 1000);
  }
  return result;
}

export function readSubagentRollout(threadId, sessionsDir) {
  if (typeof threadId !== "string" || threadId.length !== 36 || !SESSION_ID.test(threadId)) {
    throw new TypeError("Invalid subagent thread id");
  }
  const id = threadId.toLowerCase();
  const key = sessionsDir + "\0" + id;
  const cached = detailCache.get(key);
  let file = cached?.file;
  let stat = statRollout(file);
  detailCache.delete(key);
  if (stat && file.endsWith(".zst")) {
    const plain = file.slice(0, -4);
    const plainStat = statRollout(plain);
    if (plainStat) {
      file = plain;
      stat = plainStat;
    }
  }
  if (!stat) {
    file = findRollout(sessionsDir, "-" + id + ".jsonl") ??
      findRollout(sessionsDir, "-" + id + ".jsonl.zst");
    stat = statRollout(file);
    if (!stat) return null;
  }
  const fingerprint = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
  if (file === cached?.file && fingerprint === cached.fingerprint) {
    detailCache.set(key, cached);
    return liveDetail(cached.detail);
  }

  const detail = {
    id, status: "running", model: null, reasoning_effort: null, nickname: null, agent_path: null,
    started_at: null, finished_at: null, elapsed_seconds: null, prompt: null, prompt_encrypted: false,
    summary: null, events: [], usage: null,
  };
  let parsed;
  if (!file.endsWith(".zst")) {
    parsed = parseDetail(rolloutLines(file), id, detail);
  } else if (typeof zlib.zstdDecompressSync !== "function") {
    parsed = { ...detail, status: "archived", archived: true };
  } else {
    if (stat.size > MAX_ARCHIVE_BYTES) throw new Error("Archived subagent rollout exceeds the size limit");
    parsed = parseDetail(archivedLines(file), id, detail);
  }
  detailCache.set(key, { file, fingerprint, detail: parsed });
  if (detailCache.size > CACHE_LIMIT) detailCache.delete(detailCache.keys().next().value);
  return liveDetail(parsed);
}
