import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

export function findRollout(directory, suffix) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  // Most cancellations belong to recent sessions. Resumes may live under any date.
  for (const entry of entries.sort((a, b) => b.name.localeCompare(a.name))) {
    const file = path.join(directory, entry.name);
    if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(suffix)) return file;
    if (entry.isDirectory()) {
      const match = findRollout(file, suffix);
      if (match) return match;
    }
  }
  return null;
}

export function* rolloutLines(file) {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const decoder = new StringDecoder("utf8");
    let tail = "";
    let size;
    while ((size = fs.readSync(fd, buffer)) > 0) {
      const lines = decoder.write(buffer.subarray(0, size)).split("\n");
      lines[0] = tail + lines[0];
      tail = lines.pop();
      yield* lines;
    }
    yield tail + decoder.end();
  } finally {
    fs.closeSync(fd);
  }
}

export function rolloutTokens(value) {
  if (!Number.isSafeInteger(value?.input_tokens) || value.input_tokens < 0 ||
      !Number.isSafeInteger(value.output_tokens) || value.output_tokens < 0) return null;
  const cached = value.cached_input_tokens ?? 0;
  if (!Number.isSafeInteger(cached) || cached < 0) return null;
  return { input_tokens: value.input_tokens, cached_input_tokens: cached, output_tokens: value.output_tokens };
}

function timestamp(value) {
  return typeof value === "number" ? value : Date.parse(value);
}

function extractTurnUsage(file, job) {
  const start = timestamp(job.started_at);
  const end = job.finished_at == null ? Infinity : timestamp(job.finished_at);
  const earlierTurns = new Set();
  let activeTurn = null;
  let targetTurn = job.turn_id;
  let turnUsage = null;
  let previousTotal = null;
  let countedUsage = null;
  let missingDelta = false;
  let priorActivity = false;
  for (const line of rolloutLines(file)) {
    if (!/token_usage_record|token_count|turn_context|task_started/.test(line)) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const data = record?.payload;
    if (!data) continue;
    const type = record.type === "event_msg" ? data.type : record.type;
    const isMarker = type === "task_started" || type === "turn_context";
    if (!isMarker && type !== "token_usage_record" && type !== "token_count") continue;
    const time = timestamp(record.timestamp);
    if (data.turn_id) activeTurn = data.turn_id;
    const owner = activeTurn;
    const total = type === "token_count" && rolloutTokens(data.info?.total_token_usage);
    if (type === "token_usage_record" && job.turn_id && data.turn_id === job.turn_id) {
      turnUsage = rolloutTokens(data.turn_token_usage) || turnUsage;
      continue;
    }
    if (time < start) {
      priorActivity = true;
      if (owner) earlierTurns.add(owner);
      if (total) previousTotal = total;
      continue;
    }
    if (!(time >= start && time <= end)) continue;
    // Foreign turns advance the session counters too, including late writes after start.
    const baseline = previousTotal;
    if (total) previousTotal = total;
    if (owner && (targetTurn ? owner !== targetTurn : earlierTurns.has(owner))) continue;
    targetTurn ||= owner;
    if (type === "token_usage_record") turnUsage = rolloutTokens(data.turn_token_usage) || turnUsage;
    if (total) {
      if (!baseline && (job.kind === "resume" || priorActivity)) missingDelta = true;
      countedUsage ??= { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
      for (const [key, count] of Object.entries(total)) {
        const difference = count - (baseline?.[key] ?? 0);
        if (difference < 0) missingDelta = true;
        countedUsage[key] += difference;
      }
    }
  }
  turnUsage ||= missingDelta ? null : countedUsage;
  if (!turnUsage) return null;
  return { ...turnUsage, total_tokens: turnUsage.input_tokens + turnUsage.output_tokens, partial: true };
}

export function recoverRolloutUsage(job, sessionsDir = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions")) {
  if (job?.usage != null) return job.usage;
  if (!["cancelled", "interrupted", "failed"].includes(job?.status) || !job.session_id) return null;
  try {
    const file = findRollout(sessionsDir, `-${job.session_id}.jsonl`);
    return file ? extractTurnUsage(file, job) : null;
  } catch {
    // A missing, partially written, or inaccessible rollout must not block termination.
    return null;
  }
}
