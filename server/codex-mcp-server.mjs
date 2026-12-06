#!/usr/bin/env node
/**
 * Stdio MCP server for Codex and Antigravity CLI workers.
 * Shares settings and live job state with the Sidecar UI via `codex-shared.mjs`.
 *
 * Protocol: JSON-RPC 2.0 over newline-delimited UTF-8 stdio.
 * Never write non-JSON-RPC output to stdout.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { recoverRolloutUsage } from "./codex-rollout-usage.mjs";
import {
  VALID_EFFORTS,
  VALID_EFFORT_SET,
  VALID_SANDBOXES,
  VALID_SUBAGENT_POLICIES,
  appendTraceRecord,
  buildResumeCommand,
  inspectCodexEnvironment,
  killPidTree,
  listJobSnapshots,
  sessionHistory,
  isHydrogen,
  resolveWorkerModel,
  hydrogenEffort,
  hydrogenCliArgs,
  usageDelta,
  readJobSnapshot,
  readPluginSettings,
  requestJobCancel,
  resolveConversationId,
  savePluginSettings,
  writeJobSnapshot,
} from "./codex-shared.mjs";

const SERVER_INFO = {
  name: "codex-executor",
  version: "2.0.0",
};

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_WAIT_SECONDS = -1;
const MAX_TIMER_WAIT_SECONDS = 2147483;
const MAX_IN_MEMORY_JOBS = 50;
const MAX_RECENT_EVENTS = 30;
const MAX_STDERR_CHARS = 8192;
const MAX_STDOUT_CHARS = 4096;
const AUTO_REVIEW_SCOPE = "Uses Codex Guardian for approval requests in workspace-write exec and resume jobs only.";

const SUBAGENT_PREFER_HINT =
  "[Subagent Orchestration Hint]: Multi-agent mode is enabled. If this task contains independent subtasks (e.g. separate modules, tests, or verification), actively spawn subagents in parallel and synthesize their results.";

const jobs = new Map();

function debugLog(...args) {
  if (process.env.CODEX_MCP_DEBUG === "1") {
    process.stderr.write(`[codex-mcp] ${args.map(String).join(" ")}\n`);
  }
}

function sendMessage(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sendResponse(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) {
    err.data = data;
  }
  sendMessage({ jsonrpc: "2.0", id, error: err });
}

function sendProgress(progressToken, progress, message) {
  if (progressToken === undefined || progressToken === null) {
    return;
  }
  sendMessage({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: {
      progressToken,
      progress,
      message,
    },
  });
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function truncateText(text, maxLen = 200) {
  if (typeof text !== "string") {
    return "";
  }
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) {
    return single;
  }
  return `${single.slice(0, maxLen - 3)}...`;
}

function capMultilineText(text, maxLength, suffix = "") {
  if (text.length <= maxLength) return text;
  const end = maxLength - suffix.length;
  const lastUnit = text.charCodeAt(end - 1);
  return text.slice(0, lastUnit >= 0xd800 && lastUnit <= 0xdbff ? end - 1 : end) + suffix;
}

function appendTail(current, chunk, maxLen) {
  const combined = current + chunk;
  if (combined.length <= maxLen) {
    return combined;
  }
  return combined.slice(combined.length - maxLen);
}

function parseWaitSeconds(raw) {
  if (raw === undefined || raw === null) {
    return DEFAULT_WAIT_SECONDS;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > MAX_TIMER_WAIT_SECONDS) {
    return DEFAULT_WAIT_SECONDS;
  }
  return num;
}

function stripBenignWindowsWarnings(stderrText, exitCode) {
  if (exitCode !== 0 || !stderrText) {
    return stderrText.trim();
  }
  return stderrText
    .split(/\r?\n/)
    .filter((line) => !line.includes("WARNING: proceeding, even though we could not create PATH aliases:"))
    .join("\n")
    .trim();
}

function resolveCodexCommand() {
  const envBin = process.env.CODEX_BIN?.trim();
  if (envBin) {
    if (/\.(mjs|cjs|js)$/i.test(envBin)) {
      return {
        command: process.execPath,
        prefixArgs: [envBin],
        resolvedPath: envBin,
      };
    }
    return {
      command: envBin,
      prefixArgs: [],
      resolvedPath: envBin,
    };
  }

  const pathDirs = (process.env.PATH || "")
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);

  if (process.platform === "win32") {
    for (const dir of pathDirs) {
      const exePath = path.join(dir, "codex.exe");
      if (isFile(exePath)) {
        return {
          command: exePath,
          prefixArgs: [],
          resolvedPath: exePath,
        };
      }
      const cmdPath = path.join(dir, "codex.cmd");
      if (isFile(cmdPath)) {
        const siblingJs = path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
        if (isFile(siblingJs)) {
          return {
            command: process.execPath,
            prefixArgs: [siblingJs],
            resolvedPath: siblingJs,
          };
        }
        return {
          command: process.env.ComSpec || "cmd.exe",
          prefixArgs: ["/d", "/c", cmdPath],
          resolvedPath: cmdPath,
        };
      }
    }

    const fallbackJsCandidates = [
      path.join(path.dirname(process.execPath), "bin", "node_modules", "@openai", "codex", "bin", "codex.js"),
      path.join(path.dirname(process.execPath), "node_modules", "@openai", "codex", "bin", "codex.js"),
      process.env.APPDATA
        ? path.join(process.env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js")
        : "",
    ].filter(Boolean);

    for (const candidate of fallbackJsCandidates) {
      if (isFile(candidate)) {
        return {
          command: process.execPath,
          prefixArgs: [candidate],
          resolvedPath: candidate,
        };
      }
    }
  } else {
    for (const dir of pathDirs) {
      const binPath = path.join(dir, "codex");
      if (isFile(binPath)) {
        return {
          command: binPath,
          prefixArgs: [],
          resolvedPath: binPath,
        };
      }
    }
  }

  throw new Error(
    "Codex CLI not found. Install @openai/codex on PATH or set CODEX_BIN to the codex executable or codex.js path.",
  );
}

function runQuickCommand(command, args, cwd, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ok: false, code: -1, stdout: "", stderr: err.message });
      return;
    }

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill();
        } catch {}
        resolve({ ok: false, code: -1, stdout, stderr: `${stderr}\nTimed out after ${timeoutMs}ms`.trim() });
      }
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, code: -1, stdout, stderr: err.message });
      }
    });

    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ ok: code === 0, code: code ?? -1, stdout, stderr });
      }
    });
  });
}

async function collectGitSnapshot(cwd) {
  const statusRes = await runQuickCommand("git", ["status", "--short"], cwd, 5000);
  if (!statusRes.ok) {
    return { changed_files: [], git_diff_stat: "" };
  }
  const changed_files = statusRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(0, 100);

  const diffRes = await runQuickCommand("git", ["diff", "--stat"], cwd, 5000);
  const git_diff_stat = diffRes.ok ? diffRes.stdout.trim() : "";
  return { changed_files, git_diff_stat };
}

function evictOldMemoryJobs() {
  if (jobs.size < MAX_IN_MEMORY_JOBS) {
    return;
  }
  for (const [id, job] of jobs) {
    if (job.status !== "running") {
      jobs.delete(id);
      if (jobs.size < MAX_IN_MEMORY_JOBS) {
        return;
      }
    }
  }
}

function recordEvent(job, summaryObj) {
  job.event_count += 1;
  job.last_activity_at = Date.now();
  job.recent_events.push({
    ts: new Date().toISOString(),
    ...summaryObj,
  });
  if (job.recent_events.length > MAX_RECENT_EVENTS) {
    job.recent_events.shift();
  }
}

function buildDiskSnapshot(job) {
  const endTs = job.finished_at ?? Date.now();
  const elapsed_seconds = Math.round(((endTs - job.started_at) / 1000) * 10) / 10;
  return {
    job_id: job.job_id,
    conversation_id: job.conversation_id || null,
    pid: job.pid || null,
    worker: job.worker,
    kind: job.kind,
    cwd: job.cwd,
    status: job.status,
    started_at: job.started_at,
    event_count: job.event_count,
    last_activity_at: job.last_activity_at,
    finished_at: job.finished_at,
    elapsed_seconds,
    session_id: job.session_id,
    turn_id: job.turn_id,
    subagents: job.subagents,
    resume_command: job.kind === "agy" ? null : buildResumeCommand(job.cwd, job.session_id),
    prompt_preview: job.prompt_preview,
    prompt_full: job.prompt_full,
    auto_review: job.effective_config.auto_review,
    effective_config: job.effective_config,
    recent_events: job.recent_events,
    usage: job.usage || null,
    ...(job.cumulative_usage ? { cumulative_usage: job.cumulative_usage } : {}),
    summary: job.summary,
    changed_files: job.changed_files,
    git_diff_stat: job.git_diff_stat,
    exit_code: job.exit_code,
    stderr_tail: job.stderr_tail,
  };
}

function scheduleDiskFlush(job) {
  if (job.flushTimer || job.status !== "running" || job.finalized) {
    return;
  }
  job.flushTimer = setTimeout(() => {
    job.flushTimer = null;
    if (job.status !== "running" || job.finalized) return;
    const diskSnap = readJobSnapshot(job.job_id, { checkLiveness: false });
    if (!diskSnap?.cancel_requested) writeJobSnapshot(buildDiskSnapshot(job));
  }, 300);
}

function updateSubagents(job, item) {
  const states = item.agents_states ?? {};
  if (item.tool === "spawn_agent") {
    const receivers = Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [];
    for (const id of new Set([...receivers, ...Object.keys(states)])) {
      if (typeof id === "string" && id && !job.subagents.some((agent) => agent.id === id)) {
        job.subagents.push({ id, status: "spawned" });
      }
    }
  }
  for (const agent of job.subagents) {
    const status = states[agent.id]?.status;
    if (typeof status === "string" && status) agent.status = status;
  }
}

function processJsonlLine(job, rawLine) {
  const line = rawLine.trim();
  if (!line) {
    return;
  }
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }

  const sid = event.thread_id || event.session_id || event.thread?.id;
  if (typeof sid === "string" && sid && job.session_id !== sid) {
    job.session_id = sid;
  }

  const turnId = event.turn_id || event.turn?.id;
  if (typeof turnId === "string" && turnId) job.turn_id = turnId;

  if (event.type === "turn.completed" && event.usage && typeof event.usage === "object") {
    // A final CLI count supersedes any estimate recovered during cancellation.
    if (job.usage?.partial) job.usage = null;
    const usage = (job.usage ??= {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
    });
    usage.input_tokens += Number(event.usage.input_tokens) || 0;
    usage.cached_input_tokens += Number(event.usage.cached_input_tokens) || 0;
    usage.output_tokens += Number(event.usage.output_tokens) || 0;
    usage.total_tokens = usage.input_tokens + usage.output_tokens;
    return;
  }

  if ((event.type === "item.started" || event.type === "item.completed") && event.item?.type === "collab_tool_call") {
    updateSubagents(job, event.item);
    return;
  }

  if (event.type === "item.completed" && event.item && typeof event.item === "object") {
    const item = event.item;
    if (item.type === "agent_message" && typeof item.text === "string") {
      job.last_agent_message = item.text;
      recordEvent(job, { type: "agent_message", text: capMultilineText(item.text, 2000) });
      return;
    }
    if (item.type === "command_execution") {
      recordEvent(job, {
        type: "command_execution",
        command: truncateText(item.command || "", 180),
        exit_code: item.exit_code ?? null,
        status: item.status || null,
      });
      return;
    }
    if (item.type === "file_change") {
      const changes = Array.isArray(item.changes)
        ? item.changes.slice(0, 12).map((c) => `${c.kind || "edit"}:${c.path || ""}`)
        : undefined;
      recordEvent(job, {
        type: "file_change",
        changes: changes || truncateText(JSON.stringify(item), 180),
      });
      return;
    }
    if (item.type === "mcp_tool_call") {
      recordEvent(job, {
        type: "mcp_tool_call",
        server: item.server || null,
        tool: item.tool || null,
        status: item.status || null,
      });
      return;
    }
    if (item.type === "error") {
      const msg = item.message || JSON.stringify(item);
      recordEvent(job, { type: "error", message: truncateText(msg, 220) });
      return;
    }
  }

  if (event.type === "turn.failed" || event.type === "error") {
    const msg = event.error?.message || event.message || JSON.stringify(event);
    recordEvent(job, { type: event.type, message: truncateText(msg, 220) });
  }
}

function processAgyLine(job, rawLine) {
  let event;
  try {
    event = JSON.parse(rawLine);
  } catch {
    return;
  }
  if (event?.event === "init") {
    job.session_id = event.conversation_id || job.session_id;
    recordEvent(job, { type: "agy.init", message: "Antigravity CLI session started" });
  } else if (event?.event === "step_update" && event.step_update) {
    const step = event.step_update;
    job.session_id = step.conversation_id || job.session_id;
    if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
      job.last_agent_message = appendTail(job.last_agent_message, step.text_delta, MAX_STDOUT_CHARS);
    }
    if (step.state === "DONE") {
      recordEvent(job, { type: "agy.step", message: step.tool_name || step.step_type });
    }
  } else if (event?.event === "result" && event.result) {
    const result = event.result;
    job.agy_result = result;
    job.session_id = result.conversation_id || job.session_id;
    if (result.usage) {
      const usage = result.usage;
      job.cumulative_usage = {
        input_tokens: usage.input_tokens || 0,
        output_tokens: usage.output_tokens || 0,
        cached_input_tokens: usage.cache_read_tokens || 0,
        reasoning_output_tokens: usage.thinking_tokens || 0,
        total_tokens: usage.total_tokens ?? ((usage.input_tokens || 0) + (usage.output_tokens || 0)),
      };
      job.usage = usageDelta(job.cumulative_usage, job.previousUsage);
    }
    recordEvent(job, { type: "agy.result", message: result.status || "Unknown result" });
  }
}

function startWorkerJob({
  kind,
  cwd,
  args,
  stdinPrompt,
  lastMsgFile,
  effectiveConfig,
  promptPreview,
  promptText,
  conversationId,
  sessionId,
  previousUsage,
  resolved = resolveCodexCommand(),
}) {
  evictOldMemoryJobs();
  const isAgy = kind === "agy";
  const processLine = isAgy ? processAgyLine : processJsonlLine;
  const jobId = crypto.randomBytes(6).toString("hex");
  const startedAt = Date.now();

  const job = {
    job_id: jobId,
    worker: isAgy ? "agy" : "codex",
    previousUsage,
    conversation_id: conversationId || null,
    pid: null,
    kind,
    cwd,
    status: "running",
    started_at: startedAt,
    event_count: 0,
    last_activity_at: startedAt,
    finished_at: null,
    session_id: sessionId || null,
    turn_id: null,
    subagents: [],
    last_agent_message: "",
    recent_events: [],
    usage: null,
    stderr_tail: "",
    stdout_tail: "",
    exit_code: null,
    signal: null,
    summary: "",
    changed_files: [],
    git_diff_stat: "",
    effective_config: effectiveConfig,
    prompt_preview: truncateText(promptPreview || "", 240),
    prompt_full: isAgy ? promptText : stdinPrompt ?? promptText,
    child: null,
    lastMsgFile,
    flushTimer: null,
    finalized: false,
    donePromise: null,
  };

  jobs.set(jobId, job);

  let resolveDone;
  job.donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const fullArgs = [...resolved.prefixArgs, ...args];
  debugLog(`spawn [${jobId}]`, resolved.command, JSON.stringify(fullArgs), `cwd=${cwd}`);

  let child;
  try {
    child = spawn(resolved.command, fullArgs, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
  } catch (err) {
    job.stderr_tail = err.message;
    job.exit_code = -1;
    job.finished_at = Date.now();
    job.status = "failed";
    if (!isAgy) job.usage = recoverRolloutUsage(job);
    job.finalized = true;
    try {
      if (lastMsgFile && fs.existsSync(lastMsgFile)) {
        fs.unlinkSync(lastMsgFile);
      }
    } catch {}
    writeJobSnapshot(buildDiskSnapshot(job));
    resolveDone(job);
    return job;
  }

  job.child = child;
  job.pid = child.pid ?? null;
  writeJobSnapshot(buildDiskSnapshot(job));

  child.stdin.on("error", () => {});
  if (stdinPrompt !== null && stdinPrompt !== undefined) {
    child.stdin.end(stdinPrompt, "utf8");
  } else {
    child.stdin.end();
  }

  let stdoutBuffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    job.last_activity_at = Date.now();
    job.stdout_tail = appendTail(job.stdout_tail, chunk, MAX_STDOUT_CHARS);
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split("\n");
    stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      processLine(job, line);
    }
    scheduleDiskFlush(job);
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    job.last_activity_at = Date.now();
    job.stderr_tail = appendTail(job.stderr_tail, chunk, MAX_STDERR_CHARS);
    scheduleDiskFlush(job);
  });

  async function finalize(code, signal) {
    if (job.finalized) {
      return;
    }
    job.finalized = true;
    const exitedAt = Date.now();
    if (job.flushTimer) {
      clearTimeout(job.flushTimer);
      job.flushTimer = null;
    }

    if (stdoutBuffer.trim()) {
      processLine(job, stdoutBuffer);
      stdoutBuffer = "";
    }

    let fileSummary = "";
    if (lastMsgFile) {
      try {
        if (fs.existsSync(lastMsgFile)) {
          fileSummary = fs.readFileSync(lastMsgFile, "utf8").trim();
        }
      } catch {
        // Fallback to stream message.
      } finally {
        try {
          fs.unlinkSync(lastMsgFile);
        } catch {}
      }
    }

    job.exit_code = code ?? -1;
    job.signal = signal ?? null;
    job.stderr_tail = stripBenignWindowsWarnings(job.stderr_tail, job.exit_code);
    job.summary = fileSummary || job.last_agent_message.trim() || job.stdout_tail.trim();
    if (isAgy) {
      job.summary = job.agy_result?.response?.trim() || job.last_agent_message.trim();
      if (job.agy_result?.status !== "SUCCESS") {
        if (job.exit_code === 0) job.exit_code = 1;
        const message = job.agy_result?.error || (!job.agy_result && "Antigravity CLI exited before returning a result.");
        if (message) job.stderr_tail = appendTail(job.stderr_tail, `\n${message}`, MAX_STDERR_CHARS);
      }
    }

    if (job.kind !== "review" && job.effective_config?.sandbox !== "read-only") {
      const gitSnap = await collectGitSnapshot(cwd);
      job.changed_files = gitSnap.changed_files;
      job.git_diff_stat = gitSnap.git_diff_stat;
    }

    // Respect cancellation triggered externally via the Sidecar UI.
    const diskSnap = readJobSnapshot(job.job_id, { checkLiveness: false });
    if (diskSnap?.cancel_requested) {
      job.status = "cancelled";
      job.finished_at ??= diskSnap.finished_at;
    }

    job.finished_at ??= exitedAt;
    if (job.status !== "cancelled") {
      job.status = job.exit_code === 0 ? "completed" : "failed";
    }
    if (job.status !== "completed" && !job.usage) {
      job.usage = (isAgy ? null : recoverRolloutUsage(job)) ?? diskSnap?.usage ?? null;
    }

    writeJobSnapshot(buildDiskSnapshot(job));
    resolveDone(job);
  }

  child.on("error", (err) => {
    job.stderr_tail = appendTail(job.stderr_tail, `\n${err.message}`, MAX_STDERR_CHARS);
    void finalize(-1, null);
  });

  child.on("close", (code, signal) => {
    void finalize(code, signal);
  });

  return job;
}

function getLatestAgentMessage(snapshotSource) {
  if (typeof snapshotSource.last_agent_message === "string" && snapshotSource.last_agent_message.trim()) {
    return snapshotSource.last_agent_message;
  }
  const events = Array.isArray(snapshotSource.recent_events) ? snapshotSource.recent_events : [];
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === "agent_message" && typeof events[i].text === "string") {
      return events[i].text;
    }
  }
  return "";
}

function formatJobResponse(snapshotSource, detail = "concise") {
  const endTs = snapshotSource.finished_at ?? Date.now();
  const elapsed_seconds =
    snapshotSource.elapsed_seconds ??
    Math.round(((endTs - (Number(snapshotSource.started_at) || endTs)) / 1000) * 10) / 10;

  const hint = `Still running. Wait for completion or call codex_job(job_id="${snapshotSource.job_id}", action="wait") / action="cancel". Do not use detail="full" while running.`;
  if (detail === "concise") {
    const common = {
      status: snapshotSource.status,
      job_id: snapshotSource.job_id,
      ...(snapshotSource.status !== "running" || snapshotSource.kind === "agy" ? { kind: snapshotSource.kind } : {}),
      ...(snapshotSource.session_id ? { session_id: snapshotSource.session_id } : {}),
      elapsed_seconds,
    };
    if (snapshotSource.status === "running") {
      const latestMsg = getLatestAgentMessage(snapshotSource).trim();
      const steps = Number(snapshotSource.event_count) ||
        (Array.isArray(snapshotSource.recent_events) ? snapshotSource.recent_events.length : 0);
      const now = Date.now();
      const lastActivity = Number(snapshotSource.last_activity_at) || Number(snapshotSource.started_at) || now;
      const idle_seconds = Math.max(0, Math.round((now - lastActivity) / 100) / 10);
      return {
        ...common,
        steps,
        idle_seconds,
        ...(latestMsg ? { latest_message: capMultilineText(latestMsg, 500, "...") } : {}),
        hint,
      };
    }
    const summary = snapshotSource.summary || "";
    if (snapshotSource.status === "completed") {
      return { ...common, summary };
    }
    if (snapshotSource.status === "failed") {
      const stderr = (snapshotSource.stderr_tail || "").trim();
      const prefix = "...(truncated)\n";
      const error = stderr.length > 1500 ? prefix + stderr.slice(-(1500 - prefix.length)) : stderr;
      return {
        ...common,
        exit_code: snapshotSource.exit_code,
        ...(summary ? { summary } : {}),
        error: error || `${snapshotSource.kind === "agy" ? "Antigravity CLI" : "Codex"} exited with code ${snapshotSource.exit_code}`,
        hint: `Call codex_job(job_id="${snapshotSource.job_id}", action="status", detail="full") for full trace.`,
      };
    }
    return { ...common, ...(summary ? { summary } : {}) };
  }

  const base = {
    status: snapshotSource.status,
    job_id: snapshotSource.job_id,
    conversation_id: snapshotSource.conversation_id || null,
    kind: snapshotSource.kind,
    cwd: snapshotSource.cwd,
    session_id: snapshotSource.session_id || null,
    resume_command: snapshotSource.kind === "agy" ? null : buildResumeCommand(snapshotSource.cwd, snapshotSource.session_id),
    effective_config: snapshotSource.effective_config,
    elapsed_seconds,
    recent_events: snapshotSource.recent_events || [],
    subagents: snapshotSource.subagents || [],
    usage: snapshotSource.usage || null,
  };

  if (snapshotSource.status === "running") {
    return {
      ...base,
      hint,
    };
  }

  const finished = {
    ...base,
    exit_code: snapshotSource.exit_code,
    summary: snapshotSource.summary || "",
    changed_files: snapshotSource.changed_files || [],
    git_diff_stat: snapshotSource.git_diff_stat || "",
  };

  if (snapshotSource.stderr_tail || snapshotSource.status === "failed") {
    finished.stderr_tail = snapshotSource.stderr_tail || "";
  }

  return finished;
}

async function waitForJob(job, waitSeconds, progressToken, detail = "concise") {
  const waitSec = parseWaitSeconds(waitSeconds);
  if (job.status === "running" && waitSec !== 0) {
    let timer;
    let progressInterval;
    try {
      if (progressToken !== undefined && progressToken !== null) {
        progressInterval = setInterval(() => {
          const elapsed = Math.round((Date.now() - job.started_at) / 1000);
          sendProgress(
            progressToken,
            elapsed,
            `Codex ${job.kind} job ${job.job_id} still running (${elapsed}s)...`,
          );
        }, 10000);
      }

      if (waitSec < 0) {
        await job.donePromise;
      } else {
        const timeoutPromise = new Promise((resolve) => {
          timer = setTimeout(resolve, waitSec * 1000);
        });
        await Promise.race([job.donePromise, timeoutPromise]);
      }
    } finally {
      clearTimeout(timer);
      clearInterval(progressInterval);
    }
  }
  return formatJobResponse(job, detail);
}

function terminateJob(job) {
  if (!job || job.status !== "running") {
    return false;
  }
  job.status = "cancelled";
  job.finished_at = Date.now();
  killPidTree(job.pid || job.child?.pid);
  if (job.kind !== "agy") job.usage ??= recoverRolloutUsage(job);
  writeJobSnapshot({
    ...buildDiskSnapshot(job),
    cancel_requested: true,
  });
  return true;
}

function terminateAllRunningJobs() {
  for (const job of jobs.values()) {
    if (job.status === "running") {
      terminateJob(job);
    }
  }
}

function validateCwd(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) {
    throw new Error("Missing required parameter 'cwd'.");
  }
  const resolved = path.resolve(cwd);
  if (!isDirectory(resolved)) {
    throw new Error(`Directory does not exist: ${resolved}`);
  }
  return resolved;
}

function makeTempOutputFile() {
  const id = crypto.randomBytes(6).toString("hex");
  return path.join(os.tmpdir(), `codex-mcp-out-${process.pid}-${id}.txt`);
}

function parseExtraConfigEntries(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    return [];
  }
  return raw
    .split(/[\r\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseReviewTarget(rawTarget) {
  if (rawTarget === undefined || rawTarget === null || String(rawTarget).trim() === "") {
    return { kind: "none", value: "" };
  }
  const target = String(rawTarget).trim();
  if (target === "uncommitted") {
    return { kind: "uncommitted", value: "" };
  }
  if (target.startsWith("base:")) {
    const branch = target.slice(5).trim();
    if (!branch) {
      throw new Error("review_target 'base:<branch>' requires a branch name.");
    }
    return { kind: "base", value: branch };
  }
  if (target.startsWith("commit:")) {
    const sha = target.slice(7).trim();
    if (!sha) {
      throw new Error("review_target 'commit:<sha>' requires a commit SHA.");
    }
    return { kind: "commit", value: sha };
  }
  throw new Error(
    `Invalid review_target '${target}'. Expected 'uncommitted', 'base:<branch>', or 'commit:<sha>'.`,
  );
}

function buildTargetReviewPrompt(targetInfo, prompt) {
  let scopeInstruction = "Inspect git status and uncommitted changes (git diff and untracked files).";
  if (targetInfo.kind === "base") {
    scopeInstruction = `Inspect all changes against base branch '${targetInfo.value}' (e.g. git diff ${targetInfo.value}...HEAD and git status).`;
  } else if (targetInfo.kind === "commit") {
    scopeInstruction = `Inspect commit '${targetInfo.value}' (e.g. git show ${targetInfo.value}).`;
  }

  return [
    "You are performing a read-only code review in this repository.",
    `Review scope: ${scopeInstruction}`,
    `Specific review focus and instructions:\n${prompt}`,
    "Do not modify files. Report concrete findings, file paths, line numbers, risks, and recommendations.",
  ].join("\n\n");
}

function countRunningJobs() {
  let count = 0;
  for (const job of jobs.values()) {
    if (job.status === "running") {
      count += 1;
    }
  }
  return count;
}

const TOOLS = [
  {
    name: "codex",
    description:
      "Execute, resume, or review code using Codex CLI or the sandboxed Hydrogen worker. Inherits defaults (model, reasoning_effort, subagent_policy, max_threads, sandbox, auto_review) from the Codex Executor side panel unless overridden per call.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the target project workspace directory.",
        },
        prompt: {
          type: "string",
          description: "Self-contained execution brief, follow-up feedback, or review instructions.",
        },
        plan_file: {
          type: "string",
          description: "Optional path to a Markdown plan file whose contents are passed to Codex.",
        },
        mode: {
          type: "string",
          enum: ["exec", "review"],
          description: "Execution mode: 'exec' (default) or 'review'.",
        },
        session_id: {
          type: "string",
          description: "Resume an existing session on its original worker. 'last' selects the last Codex CLI session.",
        },
        review_target: {
          type: "string",
          description: "For mode='review': 'uncommitted' (default), 'base:<branch>', or 'commit:<sha>'.",
        },
        model: {
          type: "string",
          description: "Override model (e.g. 'gpt-6.2-astra', 'gpt-6.2-sol', 'hydrogen' or 'gemini-4-hydrogen-<tier>'). Hydrogen defaults to xhigh. Defaults to panel setting.",
        },
        reasoning_effort: {
          type: "string",
          enum: VALID_EFFORTS,
          description: "Override thinking effort ('minimal'|'low'|'medium'|'high'|'xhigh'). Defaults to panel setting.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description: "Override sandbox policy. Defaults to panel setting ('workspace-write').",
        },
        auto_review: {
          type: "boolean",
          description: `Override the panel setting for this call. ${AUTO_REVIEW_SCOPE}`,
        },
        subagent_policy: {
          type: "string",
          enum: ["default", "auto", "prefer", "off"],
          description: "Override subagent orchestration policy. Defaults to panel setting ('auto').",
        },
        max_threads: {
          type: "number",
          description: "Override agents.max_threads (1-16, or 0 for Codex default).",
        },
        profile: {
          type: "string",
          description: "Override Codex `-p <profile>` name.",
        },
        worktree: {
          type: "boolean",
          description: "Run a new exec job inside a managed Git worktree. Ignored for resume and review.",
        },
        skip_git_repo_check: {
          type: "boolean",
          description: "Allow running Codex outside a Git repository.",
        },
        wait_seconds: {
          type: "number",
          minimum: -1,
          default: DEFAULT_WAIT_SECONDS,
          description: "-1 (default) waits until completion; 0 returns immediately; positive N waits up to N seconds.",
        },
      },
      required: ["cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_job",
    description:
      "Wait for, check, cancel, or list Codex and Antigravity CLI worker jobs.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "The job_id returned by `codex` (required except for list).",
        },
        action: {
          type: "string",
          enum: ["wait", "status", "cancel", "list"],
          default: "wait",
          description: "Action to perform on the job (default 'wait').",
        },
        wait_seconds: {
          type: "number",
          minimum: -1,
          default: DEFAULT_WAIT_SECONDS,
          description: "-1 (default) waits until completion; 0 returns immediately; positive N waits up to N seconds.",
        },
        detail: { type: "string", enum: ["concise", "full"], default: "concise", description: "Response detail for wait, status, or cancel." },
        scope: { type: "string", enum: ["current", "all"], default: "current", description: "Conversation scope for list." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 5, description: "Maximum jobs to list." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "codex_info",
    description:
      "Check Codex CLI health and effective defaults, request optional details, or update panel defaults.",
    inputSchema: {
      type: "object",
      properties: {
        include: {
          type: "array",
          items: { type: "string", enum: ["models", "subagents", "diagnostics"] },
          description: "Optional extra sections to include.",
        },
        set_defaults: {
          type: "object",
          description: "Optional defaults to persist in the plugin's own settings (never modifies ~/.codex/config.toml).",
          properties: {
            model: { type: "string" },
            reasoning_effort: { type: "string" },
            sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] },
            auto_review: { type: "boolean", description: `Defaults to false. ${AUTO_REVIEW_SCOPE}` },
            subagent_policy: { type: "string", enum: ["default", "auto", "prefer", "off"] },
            max_threads: { type: "number" },
            profile: { type: "string" },
            extra_config: { type: "string" },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
];

function resolveEffectiveConfig(args, panelSettings) {
  const model =
    typeof args?.model === "string"
      ? args.model.trim()
      : panelSettings.model || "";

  let reasoning_effort = panelSettings.reasoning_effort || "";
  if (typeof args?.reasoning_effort === "string") {
    const val = args.reasoning_effort.trim();
    if (val !== "" && !VALID_EFFORT_SET.has(val)) {
      throw new Error(`Invalid reasoning_effort '${val}'.`);
    }
    reasoning_effort = val;
  }

  const sandbox = args?.sandbox || panelSettings.sandbox || "workspace-write";
  if (!VALID_SANDBOXES.has(sandbox)) {
    throw new Error(`Invalid sandbox '${sandbox}'.`);
  }
  if (args?.auto_review !== undefined && typeof args.auto_review !== "boolean") {
    throw new Error("auto_review must be a boolean.");
  }
  const auto_review = sandbox === "workspace-write" && (args?.auto_review ?? panelSettings.auto_review);

  const subagent_policy = args?.subagent_policy || panelSettings.subagent_policy || "auto";
  if (!VALID_SUBAGENT_POLICIES.has(subagent_policy)) {
    throw new Error(`Invalid subagent_policy '${subagent_policy}'.`);
  }

  let max_threads = Number(panelSettings.max_threads) || 0;
  if (args?.max_threads !== undefined && args?.max_threads !== null) {
    const parsed = Number.parseInt(String(args.max_threads), 10);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 16) {
      throw new Error("max_threads must be an integer between 0 and 16.");
    }
    max_threads = parsed;
  }

  const profile =
    typeof args?.profile === "string"
      ? args.profile.trim()
      : panelSettings.profile || "";

  const extra_entries = parseExtraConfigEntries(panelSettings.extra_config);

  return {
    model,
    reasoning_effort,
    sandbox,
    auto_review,
    subagent_policy,
    max_threads,
    profile,
    extra_entries,
  };
}

function buildConfigArgs(effective) {
  const flags = [];
  if (effective.model) {
    flags.push("-m", effective.model);
  }
  if (effective.reasoning_effort) {
    flags.push("-c", `model_reasoning_effort="${effective.reasoning_effort}"`);
  }
  if (effective.subagent_policy === "auto" || effective.subagent_policy === "prefer") {
    flags.push("--enable", "multi_agent");
  } else if (effective.subagent_policy === "off") {
    flags.push("--disable", "multi_agent");
  }
  if (effective.max_threads > 0) {
    flags.push("-c", `agents.max_threads=${effective.max_threads}`);
  }
  for (const kv of effective.extra_entries) {
    flags.push("-c", kv);
  }
  // Keep the explicit -s independent of approval routing. The shorthand also sets the sandbox.
  // Explicitly select the user reviewer when off, including when resuming a Guardian session.
  flags.push("-c", `approvals_reviewer="${effective.auto_review ? "auto_review" : "user"}"`);
  if (effective.auto_review) {
    flags.push("-c", 'approval_policy="on-request"');
  }
  return flags;
}

async function handleCodex(args, progressToken, meta) {
  const cwd = validateCwd(args?.cwd);
  const conversationId = resolveConversationId(args?.conversation_id, meta);
  const mode = args?.mode === "review" ? "review" : "exec";
  const sessionId = typeof args?.session_id === "string" ? args.session_id.trim() : "";
  const promptText = typeof args?.prompt === "string" && args.prompt.trim() ? args.prompt : "";

  let planContent = "";
  if (typeof args?.plan_file === "string" && args.plan_file.trim()) {
    const planPath = path.isAbsolute(args.plan_file)
      ? args.plan_file
      : path.resolve(cwd, args.plan_file);
    if (!isFile(planPath)) {
      throw new Error(`plan_file does not exist: ${planPath}`);
    }
    const rawPlan = fs.readFileSync(planPath, "utf8");
    if (rawPlan.trim()) planContent = rawPlan;
  }

  let combinedPrompt =
    promptText && planContent
      ? `${promptText}\n\n---\n\n${planContent}`
      : promptText || planContent;

  const panelSettings = readPluginSettings();
  const effective = resolveEffectiveConfig(args, panelSettings);
  const last = sessionId.toLowerCase() === "last";
  const prior = last ? { worker: "codex" } : sessionId ? sessionHistory(sessionId) : {};
  const explicitModel = args?.model?.trim();
  effective.model = resolveWorkerModel(effective.model, explicitModel, prior.worker);
  if (isHydrogen(effective.model)) {
    const panelEffort = !explicitModel && effective.model === "hydrogen" && panelSettings.model === "hydrogen"
      ? panelSettings.reasoning_effort : "";
    const effort = hydrogenEffort(effective.model, args?.reasoning_effort?.trim() || panelEffort);
    const cliArgs = hydrogenCliArgs(effort, effective.sandbox, mode, sessionId);
    if (!combinedPrompt) throw new Error("Provide at least one of 'prompt' or 'plan_file'.");
    if (args?.worktree) throw new Error("worktree is supported only by the Codex worker.");
    return runHydrogen({ cwd, prompt: combinedPrompt, conversationId, sessionId, effort, sandbox: effective.sandbox,
      cliArgs, previousUsage: prior.cumulativeUsage, waitSeconds: args?.wait_seconds, progressToken });
  }
  const codexLocal = inspectCodexEnvironment();
  const lastMsgFile = makeTempOutputFile();
  const skipGitRepoCheck = args?.skip_git_repo_check === true;
  const worktree = args?.worktree === true;
  const topProfileArgs = effective.profile ? ["-p", effective.profile] : [];
  const kind = mode === "review" ? "review" : sessionId ? "resume" : "exec";
  if (kind === "review") {
    // The native review agent uses approval_policy=never. Target + prompt runs as read-only exec.
    effective.auto_review = false;
  }
  const configArgs = buildConfigArgs(effective);

  let cliArgs = [];
  let stdinPrompt = null;

  if (mode === "review") {
    if (sessionId) {
      throw new Error("session_id cannot be combined with mode='review'.");
    }
    const targetInfo = parseReviewTarget(args?.review_target);
    const effectiveTarget =
      targetInfo.kind === "none" && !combinedPrompt ? { kind: "uncommitted", value: "" } : targetInfo;

    if (effectiveTarget.kind !== "none" && combinedPrompt) {
      // Avoid Codex CLI flag conflict between target selector and custom prompt.
      effective.sandbox = "read-only";
      cliArgs = [...topProfileArgs, "exec", "-C", cwd, "-s", "read-only", "--json", "-o", lastMsgFile];
      cliArgs.push(...configArgs);
      if (skipGitRepoCheck) cliArgs.push("--skip-git-repo-check");
      cliArgs.push("-");
      stdinPrompt = buildTargetReviewPrompt(effectiveTarget, combinedPrompt);
    } else {
      cliArgs = [...topProfileArgs, "exec", "-C", cwd, "-s", effective.sandbox, "review"];
      if (effectiveTarget.kind === "uncommitted") {
        cliArgs.push("--uncommitted");
      } else if (effectiveTarget.kind === "base") {
        cliArgs.push("--base", effectiveTarget.value);
      } else if (effectiveTarget.kind === "commit") {
        cliArgs.push("--commit", effectiveTarget.value);
      }
      cliArgs.push("--json", "-o", lastMsgFile, ...configArgs);
      if (skipGitRepoCheck) cliArgs.push("--skip-git-repo-check");
      if (combinedPrompt && effectiveTarget.kind === "none") {
        cliArgs.push("-");
        stdinPrompt = combinedPrompt;
      }
    }
  } else if (sessionId) {
    if (!combinedPrompt) {
      throw new Error("Resuming a session requires 'prompt' (or 'plan_file').");
    }
    if (effective.subagent_policy === "prefer") {
      combinedPrompt = `${combinedPrompt}\n\n${SUBAGENT_PREFER_HINT}`;
    }
    cliArgs = [
      ...topProfileArgs,
      "exec",
      "-C",
      cwd,
      "-s",
      effective.sandbox,
      "resume",
      "--json",
      "-o",
      lastMsgFile,
      ...configArgs,
    ];
    if (skipGitRepoCheck) cliArgs.push("--skip-git-repo-check");
    if (sessionId.toLowerCase() === "last") {
      cliArgs.push("--last");
    } else {
      cliArgs.push(sessionId);
    }
    cliArgs.push("-");
    stdinPrompt = combinedPrompt;
  } else {
    if (!combinedPrompt) {
      throw new Error("Provide at least one of 'prompt' or 'plan_file'.");
    }
    if (effective.subagent_policy === "prefer") {
      combinedPrompt = `${combinedPrompt}\n\n${SUBAGENT_PREFER_HINT}`;
    }
    cliArgs = [
      ...topProfileArgs,
      "exec",
      "-C",
      cwd,
      "-s",
      effective.sandbox,
      "--json",
      "-o",
      lastMsgFile,
      ...configArgs,
    ];
    if (worktree) cliArgs.push("--worktree");
    if (skipGitRepoCheck) cliArgs.push("--skip-git-repo-check");
    cliArgs.push("-");
    stdinPrompt = combinedPrompt;
  }

  const job = startWorkerJob({
    kind,
    cwd,
    args: cliArgs,
    stdinPrompt,
    lastMsgFile,
    effectiveConfig: {
      model: effective.model || (
        codexLocal.config_defaults.model ? `${codexLocal.config_defaults.model} (config)` : "(codex-default)"
      ),
      reasoning_effort: effective.reasoning_effort || (
        codexLocal.config_defaults.reasoning_effort
          ? `${codexLocal.config_defaults.reasoning_effort} (config)`
          : "(codex-default)"
      ),
      sandbox: effective.sandbox,
      auto_review: effective.auto_review,
      subagent_policy: effective.subagent_policy,
      max_threads: effective.max_threads,
      profile: effective.profile || "",
    },
    promptPreview: promptText || (planContent ? `[plan_file] ${planContent}` : `[review] ${args?.review_target || "uncommitted"}`),
    promptText: promptText || planContent,
    conversationId,
    sessionId: sessionId.toLowerCase() === "last" ? null : sessionId,
  });

  const snapshot = await waitForJob(job, args?.wait_seconds, progressToken);
  return {
    isError: snapshot.status === "failed",
    payload: snapshot,
  };
}

async function runHydrogen({ cwd, prompt, conversationId, sessionId, effort, sandbox, cliArgs,
  previousUsage, waitSeconds, progressToken }) {
  const distro = process.platform === "win32" ? process.env.AGY_WSL_DISTRO?.trim() || "Ubuntu" : null;
  let resolved;
  if (distro) {
    const target = process.env.AGY_WSL_BIN?.trim();
    const launch = target ? [target] : ["/bin/sh", "-c", 'exec "$HOME/.local/bin/agy" "$@"', "agy"];
    resolved = { command: "wsl.exe", prefixArgs: ["--distribution", distro, "--cd", cwd, "--exec", ...launch] };
  } else {
    resolved = { command: process.env.AGY_BIN?.trim() || "agy", prefixArgs: [] };
  }

  const job = startWorkerJob({
    kind: "agy",
    cwd,
    args: cliArgs,
    stdinPrompt: JSON.stringify({ event: "user", message: { content: prompt } }) + "\n",
    effectiveConfig: {
      model: `gemini-4-hydrogen-${effort}`,
      reasoning_effort: effort,
      sandbox,
      mode: sandbox === "read-only" ? "plan" : "accept-edits",
      ...(distro ? { wsl_distro: distro } : {}),
    },
    promptPreview: prompt,
    promptText: prompt,
    conversationId,
    previousUsage,
    sessionId,
    resolved,
  });
  const snapshot = await waitForJob(job, waitSeconds, progressToken);
  return { isError: snapshot.status === "failed", payload: snapshot };
}

async function handleCodexJob(args, progressToken, meta) {
  const action = args?.action ?? "wait";
  if (!["wait", "status", "cancel", "list"].includes(action)) {
    throw new Error(`Invalid action '${action}'. Expected 'wait', 'status', 'cancel', or 'list'.`);
  }
  const detail = args?.detail === undefined ? "concise" : args.detail;
  if (!["concise", "full"].includes(detail)) {
    throw new Error("detail must be 'concise' or 'full'.");
  }
  if (action === "list") {
    const scope = args?.scope === undefined ? "current" : args.scope;
    if (!["current", "all"].includes(scope)) {
      throw new Error("scope must be 'current' or 'all'.");
    }
    const limit = args?.limit === undefined ? 5 : args.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new Error("limit must be an integer between 1 and 50.");
    }
    const conversationId = resolveConversationId(undefined, meta) || null;
    if (scope === "current" && !conversationId) {
      return { isError: false, payload: {
        scope: "current", conversation_id: null, jobs: [],
        note: 'No conversation_id detected from host metadata; pass scope="all" to list recent jobs across all sessions.',
      } };
    }
    const items = listJobSnapshots(limit, scope === "current" ? conversationId : null, { readOnly: true }).map((j) => ({
      job_id: j.job_id,
      status: j.status,
      kind: j.kind,
      ...(j.session_id ? { session_id: j.session_id } : {}),
      elapsed_seconds: j.elapsed_seconds,
      prompt_brief: truncateText(j.prompt_preview || "", 80),
      ...(scope === "all" ? { cwd: j.cwd, conversation_id: j.conversation_id || null } : {}),
    }));
    return { isError: false, payload: {
      scope, ...(scope === "current" ? { conversation_id: conversationId } : {}), jobs: items,
    } };
  }
  const jobId = typeof args?.job_id === "string" ? args.job_id.trim() : "";
  if (!jobId) {
    throw new Error("Missing required parameter 'job_id'.");
  }
  const memJob = jobs.get(jobId);
  if (memJob) {
    if (action === "status") {
      return { isError: false, payload: formatJobResponse(memJob, detail) };
    }
    if (action === "cancel") {
      const terminated = terminateJob(memJob);
      if (terminated) {
        await Promise.race([
          memJob.donePromise,
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
      }
      return { isError: false, payload: formatJobResponse(memJob, detail) };
    }
    const snapshot = await waitForJob(memJob, args?.wait_seconds, progressToken, detail);
    return { isError: snapshot.status === "failed", payload: snapshot };
  }

  if (action === "cancel") {
    const cancelled = requestJobCancel(jobId);
    if (!cancelled) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    return { isError: false, payload: formatJobResponse(cancelled, detail) };
  }

  const diskSnap = readJobSnapshot(jobId);
  if (!diskSnap) {
    throw new Error(`Unknown job_id: ${jobId}`);
  }
  return { isError: diskSnap.status === "failed", payload: formatJobResponse(diskSnap, detail) };
}

async function handleCodexInfo(args, meta) {
  const allowedIncludes = ["models", "subagents", "diagnostics"];
  if (args?.include !== undefined &&
      (!Array.isArray(args.include) || args.include.some((item) => !allowedIncludes.includes(item)))) {
    throw new Error("include must be an array containing only 'models', 'subagents', or 'diagnostics'.");
  }
  const includes = new Set(args?.include || []);
  let panelSettings;
  if (args?.set_defaults && typeof args.set_defaults === "object") {
    panelSettings = savePluginSettings(args.set_defaults);
  } else {
    panelSettings = readPluginSettings();
  }

  const detectedConversationId = resolveConversationId(undefined, meta) || null;

  const resolved = resolveCodexCommand();
  const versionRes = await runQuickCommand(
    resolved.command,
    [...resolved.prefixArgs, "--version"],
    process.cwd(),
    10000,
  );
  const versionLine = versionRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.includes("WARNING: proceeding"))
    .join(" ");

  const codexLocal = inspectCodexEnvironment();
  const effective_defaults = {
    model: panelSettings.model || codexLocal.config_defaults.model || "(codex-default)",
    reasoning_effort: isHydrogen(panelSettings.model) ? hydrogenEffort(panelSettings.model, panelSettings.model === "hydrogen" && panelSettings.reasoning_effort) : panelSettings.reasoning_effort || codexLocal.config_defaults.reasoning_effort || "(codex-default)",
    sandbox: panelSettings.sandbox || "workspace-write",
    auto_review: !isHydrogen(panelSettings.model) && resolveEffectiveConfig(undefined, panelSettings).auto_review,
    subagent_policy: panelSettings.subagent_policy || "auto",
    max_threads: Number(panelSettings.max_threads) || 0,
    ...(panelSettings.profile ? { profile: panelSettings.profile } : {}),
    ...(panelSettings.extra_config ? { extra_config: panelSettings.extra_config } : {}),
  };
  const sections = {};
  if (includes.has("models")) {
    sections.models = {
      available: codexLocal.available_models,
      custom: panelSettings.custom_models,
      config_default: codexLocal.config_defaults.model || null,
      reasoning_efforts: codexLocal.reasoning_efforts,
    };
  }
  if (includes.has("subagents")) {
    sections.subagents = codexLocal.custom_subagents;
    sections.profiles = codexLocal.profiles;
  }
  if (includes.has("diagnostics")) {
    sections.diagnostics = {
      codex_resolved_path: resolved.resolvedPath,
      spawn_command: resolved.command,
      node_version: process.version,
      codex_home: codexLocal.codex_home,
      config_readable: codexLocal.config_readable,
      providers: codexLocal.providers,
      detected_conversation_id: detectedConversationId,
      received_meta: meta || null,
      panel_settings: panelSettings,
      config_defaults: codexLocal.config_defaults,
    };
  }

  if (!versionRes.ok) {
    return {
      isError: true,
      payload: {
        ok: false,
        codex_resolved_path: resolved.resolvedPath,
        spawn_command: resolved.command,
        error:
          stripBenignWindowsWarnings(versionRes.stderr, versionRes.code) ||
          `codex --version exited with code ${versionRes.code}`,
        active_jobs: countRunningJobs(),
        ...sections,
      },
    };
  }

  return {
    isError: false,
    payload: {
      ok: true,
      version: versionLine || versionRes.stdout.trim(),
      effective_defaults,
      active_jobs: countRunningJobs(),
      ...(args?.set_defaults !== undefined ? { updated: true } : {}),
      ...sections,
    },
  };
}

async function dispatchToolCall(params) {
  const name = params?.name;
  const args = params?.arguments ?? {};
  const meta = params?._meta;
  const progressToken = meta?.progressToken;

  switch (name) {
    case "codex":
      return handleCodex(args, progressToken, meta);
    case "codex_job":
      return handleCodexJob(args, progressToken, meta);
    case "codex_info":
      return handleCodexInfo(args, meta);
    default:
      throw new Error(`Unknown tool: ${String(name)}`);
  }
}

async function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  const method = msg.method;

  if (!hasId) {
    debugLog("notification", method);
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        const clientVersion = msg.params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion)
          ? clientVersion
          : "2025-03-26";
        sendResponse(msg.id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
        break;
      }
      case "ping": {
        sendResponse(msg.id, {});
        break;
      }
      case "tools/list": {
        sendResponse(msg.id, { tools: TOOLS });
        break;
      }
      case "tools/call": {
        const startedAt = Date.now();
        const args = msg.params?.arguments;
        const requestBytes = Buffer.byteLength(JSON.stringify(args ?? {}), "utf8");
        const tool = msg.params?.name || "";
        let action = null;
        if (tool === "codex_job") {
          action = args?.action || "wait";
        } else if (tool === "codex") {
          action = args?.mode === "review" ? "review" : (args?.session_id ? "resume" : "exec");
        } else if (tool === "codex_info") {
          action = args?.set_defaults ? "set_defaults" : "info";
        }

        let isError;
        let payload;
        let responseText;
        try {
          ({ isError, payload } = await dispatchToolCall(msg.params));
          responseText = JSON.stringify(payload);
        } catch (err) {
          isError = true;
          payload = { ok: false, error: err?.message || String(err) };
          responseText = JSON.stringify(payload);
        }
        const responseBytes = Buffer.byteLength(responseText, "utf8");
        const durationMs = Date.now() - startedAt;
        appendTraceRecord({
          ts: new Date().toISOString(),
          tool,
          action,
          conversation_id: resolveConversationId(undefined, msg.params?._meta) || null,
          job_id: payload?.job_id || args?.job_id || null,
          status: payload?.status || (isError ? "error" : "ok"),
          is_error: Boolean(isError),
          request_bytes: requestBytes,
          response_bytes: responseBytes,
          duration_ms: durationMs,
        });
        sendResponse(msg.id, {
          content: [{ type: "text", text: responseText }],
          ...(isError ? { isError: true } : {}),
        });
        break;
      }
      default: {
        sendError(msg.id, -32601, `Method not found: ${String(method)}`);
        break;
      }
    }
  } catch (err) {
    sendError(msg.id, -32603, err?.message || String(err));
  }
}

let stdinBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuffer += chunk;
  const lines = stdinBuffer.split("\n");
  stdinBuffer = lines.pop() ?? "";
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, "").trim();
    if (!line) {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      sendError(null, -32700, `Parse error: ${err.message}`);
      continue;
    }
    void handleJsonRpcMessage(parsed);
  }
});

let shuttingDown = false;
function shutdown(exitCode = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  terminateAllRunningJobs();
  setTimeout(() => process.exit(exitCode), 100);
}

process.stdin.on("end", () => shutdown(0));
process.stdin.on("close", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
