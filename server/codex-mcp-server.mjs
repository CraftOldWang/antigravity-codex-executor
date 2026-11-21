#!/usr/bin/env node
/**
 * Stdio MCP server (v2) wrapping local OpenAI Codex CLI (`codex exec`, `resume`, `review`).
 * Exposes 3 consolidated tools: `codex`, `codex_job`, `codex_info`.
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
import {
  VALID_EFFORTS,
  VALID_EFFORT_SET,
  VALID_SANDBOXES,
  VALID_SUBAGENT_POLICIES,
  buildResumeCommand,
  inspectCodexEnvironment,
  killPidTree,
  listJobSnapshots,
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
const DEFAULT_WAIT_SECONDS = 180;
const MAX_WAIT_SECONDS = 600;
const MAX_IN_MEMORY_JOBS = 50;
const MAX_RECENT_EVENTS = 30;
const MAX_STDERR_CHARS = 8192;
const MAX_STDOUT_CHARS = 4096;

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

function appendTail(current, chunk, maxLen) {
  const combined = current + chunk;
  if (combined.length <= maxLen) {
    return combined;
  }
  return combined.slice(combined.length - maxLen);
}

function clampWaitSeconds(raw) {
  if (raw === undefined || raw === null) {
    return DEFAULT_WAIT_SECONDS;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    return DEFAULT_WAIT_SECONDS;
  }
  return Math.max(0, Math.min(MAX_WAIT_SECONDS, num));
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

function pushJobEvent(job, summaryObj) {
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
    kind: job.kind,
    cwd: job.cwd,
    status: job.status,
    started_at: job.started_at,
    finished_at: job.finished_at,
    elapsed_seconds,
    session_id: job.session_id,
    resume_command: buildResumeCommand(job.cwd, job.session_id),
    prompt_preview: job.prompt_preview,
    effective_config: job.effective_config,
    recent_events: job.recent_events,
    summary: job.summary,
    changed_files: job.changed_files,
    git_diff_stat: job.git_diff_stat,
    exit_code: job.exit_code,
    stderr_tail: job.stderr_tail,
  };
}

function scheduleDiskFlush(job) {
  if (job.flushTimer || job.finalized) {
    return;
  }
  job.flushTimer = setTimeout(() => {
    job.flushTimer = null;
    if (!job.finalized) {
      writeJobSnapshot(buildDiskSnapshot(job));
    }
  }, 300);
}

function processJsonlLine(job, rawLine) {
  const line = rawLine.trim();
  if (!line) {
    return false;
  }
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return false;
  }

  let updated = false;
  const sid = event.thread_id || event.session_id || event.thread?.id;
  if (typeof sid === "string" && sid && job.session_id !== sid) {
    job.session_id = sid;
    updated = true;
  }

  if (event.type === "item.completed" && event.item && typeof event.item === "object") {
    const item = event.item;
    if (item.type === "agent_message" && typeof item.text === "string") {
      job.last_agent_message = item.text;
      pushJobEvent(job, { type: "agent_message", text: truncateText(item.text, 240) });
      return true;
    }
    if (item.type === "command_execution") {
      pushJobEvent(job, {
        type: "command_execution",
        command: truncateText(item.command || "", 180),
        exit_code: item.exit_code ?? null,
        status: item.status || null,
      });
      return true;
    }
    if (item.type === "file_change") {
      const changes = Array.isArray(item.changes)
        ? item.changes.slice(0, 12).map((c) => `${c.kind || "edit"}:${c.path || ""}`)
        : undefined;
      pushJobEvent(job, {
        type: "file_change",
        changes: changes || truncateText(JSON.stringify(item), 180),
      });
      return true;
    }
    if (item.type === "mcp_tool_call") {
      pushJobEvent(job, {
        type: "mcp_tool_call",
        server: item.server || null,
        tool: item.tool || null,
        status: item.status || null,
      });
      return true;
    }
    if (item.type === "error") {
      const msg = item.message || JSON.stringify(item);
      pushJobEvent(job, { type: "error", message: truncateText(msg, 220) });
      return true;
    }
  }

  if (event.type === "turn.failed" || event.type === "error") {
    const msg = event.error?.message || event.message || JSON.stringify(event);
    pushJobEvent(job, { type: event.type, message: truncateText(msg, 220) });
    return true;
  }

  return updated;
}

function startCodexJob({
  kind,
  cwd,
  args,
  stdinPrompt,
  lastMsgFile,
  effectiveConfig,
  promptPreview,
  conversationId,
}) {
  evictOldMemoryJobs();
  const resolved = resolveCodexCommand();
  const jobId = crypto.randomBytes(6).toString("hex");

  const job = {
    job_id: jobId,
    conversation_id: conversationId || null,
    pid: null,
    kind,
    cwd,
    status: "running",
    started_at: Date.now(),
    finished_at: null,
    session_id: null,
    last_agent_message: "",
    recent_events: [],
    stderr_tail: "",
    stdout_tail: "",
    exit_code: null,
    signal: null,
    summary: "",
    changed_files: [],
    git_diff_stat: "",
    effective_config: effectiveConfig,
    prompt_preview: truncateText(promptPreview || "", 240),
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
    job.stdout_tail = appendTail(job.stdout_tail, chunk, MAX_STDOUT_CHARS);
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split("\n");
    stdoutBuffer = lines.pop() ?? "";
    let changed = false;
    for (const line of lines) {
      if (processJsonlLine(job, line)) {
        changed = true;
      }
    }
    if (changed) {
      scheduleDiskFlush(job);
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    job.stderr_tail = appendTail(job.stderr_tail, chunk, MAX_STDERR_CHARS);
  });

  async function finalize(code, signal) {
    if (job.finalized) {
      return;
    }
    job.finalized = true;
    if (job.flushTimer) {
      clearTimeout(job.flushTimer);
      job.flushTimer = null;
    }

    if (stdoutBuffer.trim()) {
      processJsonlLine(job, stdoutBuffer);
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

    const gitSnap = await collectGitSnapshot(cwd);
    job.changed_files = gitSnap.changed_files;
    job.git_diff_stat = gitSnap.git_diff_stat;

    // Respect cancellation triggered externally via the Sidecar UI.
    const diskSnap = readJobSnapshot(job.job_id);
    if (diskSnap?.cancel_requested) {
      job.status = "cancelled";
    }

    job.finished_at = Date.now();
    if (job.status !== "cancelled") {
      job.status = job.exit_code === 0 ? "completed" : "failed";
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

function formatJobResponse(snapshotSource) {
  const endTs = snapshotSource.finished_at ?? Date.now();
  const elapsed_seconds =
    snapshotSource.elapsed_seconds ??
    Math.round(((endTs - (Number(snapshotSource.started_at) || endTs)) / 1000) * 10) / 10;

  const base = {
    status: snapshotSource.status,
    job_id: snapshotSource.job_id,
    conversation_id: snapshotSource.conversation_id || null,
    kind: snapshotSource.kind,
    cwd: snapshotSource.cwd,
    session_id: snapshotSource.session_id || null,
    resume_command: buildResumeCommand(snapshotSource.cwd, snapshotSource.session_id),
    effective_config: snapshotSource.effective_config,
    elapsed_seconds,
    recent_events: snapshotSource.recent_events || [],
  };

  if (snapshotSource.status === "running") {
    return {
      ...base,
      hint: `Codex job is still running. Call codex_job with job_id="${snapshotSource.job_id}" and action="wait" to continue waiting, or action="cancel" to stop it.`,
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

async function waitForJob(job, waitSeconds, progressToken) {
  const waitSec = clampWaitSeconds(waitSeconds);
  if (job.status === "running" && waitSec > 0) {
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

      await Promise.race([
        job.donePromise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, waitSec * 1000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      clearInterval(progressInterval);
    }
  }
  return formatJobResponse(job);
}

function terminateJob(job) {
  if (!job || job.status !== "running") {
    return false;
  }
  job.status = "cancelled";
  writeJobSnapshot({
    ...buildDiskSnapshot(job),
    cancel_requested: true,
  });
  if (job.pid) {
    killPidTree(job.pid);
  } else if (job.child?.pid) {
    killPidTree(job.child.pid);
  }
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
      "Execute, resume, or review code using local OpenAI Codex CLI. Inherits defaults (model, reasoning_effort, subagent_policy, max_threads, sandbox) from the Codex Executor side panel unless overridden per call.",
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
          description: "Pass an existing session_id (or 'last') to resume a Codex conversation instead of starting fresh.",
        },
        review_target: {
          type: "string",
          description: "For mode='review': 'uncommitted' (default), 'base:<branch>', or 'commit:<sha>'.",
        },
        model: {
          type: "string",
          description: "Override model (e.g. 'Astra6.2', 'gpt-5.4'). Defaults to panel setting.",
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
          description: "Run inside a new managed Git worktree (`--worktree`).",
        },
        skip_git_repo_check: {
          type: "boolean",
          description: "Allow running Codex outside a Git repository.",
        },
        wait_seconds: {
          type: "number",
          description: "Max seconds to wait before returning running status (0-600, default 180).",
        },
        conversation_id: {
          type: "string",
          description:
            "Current Antigravity Conversation ID (UUID from <user_information>), used to filter the Sidecar live monitor to the current session.",
        },
      },
      required: ["cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_job",
    description:
      "Wait for, check status of, or cancel a Codex background job returned with status='running'.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "The job_id returned by `codex`.",
        },
        action: {
          type: "string",
          enum: ["wait", "status", "cancel"],
          description: "Action to perform on the job (default 'wait').",
        },
        wait_seconds: {
          type: "number",
          description: "Max seconds to wait when action='wait' (0-600, default 180).",
        },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_info",
    description:
      "Check Codex CLI health, list available models and configured subagents, inspect current panel defaults, or update panel defaults via set_defaults.",
    inputSchema: {
      type: "object",
      properties: {
        set_defaults: {
          type: "object",
          description: "Optional defaults to persist in the plugin's own settings (never modifies ~/.codex/config.toml).",
          properties: {
            model: { type: "string" },
            reasoning_effort: { type: "string" },
            sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] },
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
    flags.push("-c", "multi_agent=true");
  } else if (effective.subagent_policy === "off") {
    flags.push("-c", "multi_agent=false");
  }
  if (effective.max_threads > 0) {
    flags.push("-c", `agents.max_threads=${effective.max_threads}`);
  }
  for (const kv of effective.extra_entries) {
    flags.push("-c", kv);
  }
  return flags;
}

async function handleCodex(args, progressToken, meta) {
  const cwd = validateCwd(args?.cwd);
  const conversationId = resolveConversationId(args?.conversation_id, meta);
  const mode = args?.mode === "review" ? "review" : "exec";
  const sessionId = typeof args?.session_id === "string" ? args.session_id.trim() : "";
  const promptText = typeof args?.prompt === "string" ? args.prompt.trim() : "";

  let planContent = "";
  if (typeof args?.plan_file === "string" && args.plan_file.trim()) {
    const planPath = path.isAbsolute(args.plan_file)
      ? args.plan_file
      : path.resolve(cwd, args.plan_file);
    if (!isFile(planPath)) {
      throw new Error(`plan_file does not exist: ${planPath}`);
    }
    planContent = fs.readFileSync(planPath, "utf8").trim();
  }

  let combinedPrompt =
    promptText && planContent
      ? `${promptText}\n\n---\n\n${planContent}`
      : promptText || planContent;

  const panelSettings = readPluginSettings();
  const effective = resolveEffectiveConfig(args, panelSettings);
  const lastMsgFile = makeTempOutputFile();
  const skipGitRepoCheck = args?.skip_git_repo_check === true;
  const worktree = args?.worktree === true;
  const topProfileArgs = effective.profile ? ["-p", effective.profile] : [];
  const configArgs = buildConfigArgs(effective);

  let kind = "exec";
  let cliArgs = [];
  let stdinPrompt = null;

  if (mode === "review") {
    kind = "review";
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
      if (worktree) cliArgs.push("--worktree");
      if (skipGitRepoCheck) cliArgs.push("--skip-git-repo-check");
      cliArgs.push("-");
      stdinPrompt = buildTargetReviewPrompt(effectiveTarget, combinedPrompt);
    } else {
      cliArgs = [...topProfileArgs, "exec", "-C", cwd, "review"];
      if (effectiveTarget.kind === "uncommitted") {
        cliArgs.push("--uncommitted");
      } else if (effectiveTarget.kind === "base") {
        cliArgs.push("--base", effectiveTarget.value);
      } else if (effectiveTarget.kind === "commit") {
        cliArgs.push("--commit", effectiveTarget.value);
      }
      cliArgs.push("--json", "-o", lastMsgFile, ...configArgs);
      if (worktree) cliArgs.push("--worktree");
      if (skipGitRepoCheck) cliArgs.push("--skip-git-repo-check");
      if (combinedPrompt && effectiveTarget.kind === "none") {
        cliArgs.push("-");
        stdinPrompt = combinedPrompt;
      }
    }
  } else if (sessionId) {
    kind = "resume";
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
    if (worktree) cliArgs.push("--worktree");
    if (skipGitRepoCheck) cliArgs.push("--skip-git-repo-check");
    if (sessionId.toLowerCase() === "last") {
      cliArgs.push("--last");
    } else {
      cliArgs.push(sessionId);
    }
    cliArgs.push("-");
    stdinPrompt = combinedPrompt;
  } else {
    kind = "exec";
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

  const job = startCodexJob({
    kind,
    cwd,
    args: cliArgs,
    stdinPrompt,
    lastMsgFile,
    effectiveConfig: {
      model: effective.model || "(codex-default)",
      reasoning_effort: effective.reasoning_effort || "(codex-default)",
      sandbox: effective.sandbox,
      subagent_policy: effective.subagent_policy,
      max_threads: effective.max_threads,
      profile: effective.profile || "",
    },
    promptPreview: promptText || (planContent ? `[plan_file] ${planContent}` : `[review] ${args?.review_target || "uncommitted"}`),
    conversationId,
  });

  const snapshot = await waitForJob(job, args?.wait_seconds, progressToken);
  return {
    isError: snapshot.status === "failed",
    payload: snapshot,
  };
}

async function handleCodexJob(args, progressToken) {
  const jobId = typeof args?.job_id === "string" ? args.job_id.trim() : "";
  if (!jobId) {
    throw new Error("Missing required parameter 'job_id'.");
  }
  const action = args?.action || "wait";
  if (!["wait", "status", "cancel"].includes(action)) {
    throw new Error(`Invalid action '${action}'. Expected 'wait', 'status', or 'cancel'.`);
  }

  const memJob = jobs.get(jobId);
  if (memJob) {
    if (action === "status") {
      return { isError: false, payload: formatJobResponse(memJob) };
    }
    if (action === "cancel") {
      const terminated = terminateJob(memJob);
      if (terminated) {
        await Promise.race([
          memJob.donePromise,
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
      }
      return { isError: false, payload: formatJobResponse(memJob) };
    }
    const snapshot = await waitForJob(memJob, args?.wait_seconds, progressToken);
    return { isError: snapshot.status === "failed", payload: snapshot };
  }

  if (action === "cancel") {
    const cancelled = requestJobCancel(jobId);
    if (!cancelled) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    return { isError: false, payload: formatJobResponse(cancelled) };
  }

  const diskSnap = readJobSnapshot(jobId);
  if (!diskSnap) {
    throw new Error(`Unknown job_id: ${jobId}`);
  }
  return { isError: diskSnap.status === "failed", payload: formatJobResponse(diskSnap) };
}

async function handleCodexInfo(args) {
  let panelSettings;
  if (args?.set_defaults && typeof args.set_defaults === "object") {
    panelSettings = savePluginSettings(args.set_defaults);
  } else {
    panelSettings = readPluginSettings();
  }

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
  const recentJobs = listJobSnapshots(5).map((j) => ({
    job_id: j.job_id,
    kind: j.kind,
    status: j.status,
    session_id: j.session_id || null,
    elapsed_seconds: j.elapsed_seconds,
  }));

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
        node_version: process.version,
        panel_settings: panelSettings,
        codex_local: codexLocal,
        active_jobs: countRunningJobs(),
        recent_jobs: recentJobs,
      },
    };
  }

  return {
    isError: false,
    payload: {
      ok: true,
      version: versionLine || versionRes.stdout.trim(),
      codex_resolved_path: resolved.resolvedPath,
      spawn_command: resolved.command,
      node_version: process.version,
      panel_settings: panelSettings,
      codex_local: codexLocal,
      active_jobs: countRunningJobs(),
      recent_jobs: recentJobs,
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
      return handleCodexJob(args, progressToken);
    case "codex_info":
      return handleCodexInfo(args);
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
        try {
          const { isError, payload } = await dispatchToolCall(msg.params);
          sendResponse(msg.id, {
            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            ...(isError ? { isError: true } : {}),
          });
        } catch (err) {
          sendResponse(msg.id, {
            content: [
              {
                type: "text",
                text: JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2),
              },
            ],
            isError: true,
          });
        }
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
