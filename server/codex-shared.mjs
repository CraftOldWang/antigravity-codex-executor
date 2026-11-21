/**
 * Shared state, configuration, Codex inspection, and disk job store
 * for both `codex-mcp-server.mjs` and the `sidecars/panel` web backend.
 *
 * IMPORTANT: Never writes to `~/.codex/` (`CODEX_HOME`). All plugin preferences
 * and live job snapshots live strictly inside `<PLUGIN_ROOT>/.data/`.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "..");
export const DATA_DIR = process.env.CODEX_EXECUTOR_DATA_DIR
  ? path.resolve(process.env.CODEX_EXECUTOR_DATA_DIR)
  : path.join(PLUGIN_ROOT, ".data");
export const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
export const JOBS_DIR = path.join(DATA_DIR, "jobs");
export const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
export const GEMINI_DIR = process.env.ANTIGRAVITY_GEMINI_DIR || path.join(os.homedir(), ".gemini");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const VALID_SANDBOXES = new Set(["read-only", "workspace-write", "danger-full-access"]);
export const VALID_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];
export const VALID_EFFORT_SET = new Set(VALID_EFFORTS);
export const VALID_SUBAGENT_POLICIES = new Set(["default", "auto", "prefer", "off"]);

const BUILTIN_FALLBACK_MODELS = [
  "Astra6.2",
  "gpt-5.4",
  "gpt-5.3-codex",
  "gpt-5.2-codex",
  "gpt-5",
  "o3",
  "o4-mini",
];

const DEFAULT_SETTINGS = {
  model: "",
  custom_models: ["Astra6.2"],
  reasoning_effort: "",
  sandbox: "workspace-write",
  subagent_policy: "auto",
  max_threads: 0,
  profile: "",
  extra_config: "",
  updated_at: "",
};

const MAX_STORED_JOBS = 30;
const SAFE_JOB_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

export function ensureDataDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(JOBS_DIR, { recursive: true });
}

function atomicWriteJson(filePath, data) {
  ensureDataDirs();
  const content = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {}
    fs.writeFileSync(filePath, content, "utf8");
  }
}

function dedupeStrings(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeSettings(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const model = typeof src.model === "string" ? src.model.trim() : DEFAULT_SETTINGS.model;
  const customModelsRaw = Array.isArray(src.custom_models)
    ? src.custom_models
    : DEFAULT_SETTINGS.custom_models;
  const custom_models = dedupeStrings([...customModelsRaw, ...(model ? [model] : []), "Astra6.2"]);

  const rawEffort = typeof src.reasoning_effort === "string" ? src.reasoning_effort.trim() : "";
  const reasoning_effort = rawEffort === "" || VALID_EFFORT_SET.has(rawEffort) ? rawEffort : "";

  const rawSandbox = typeof src.sandbox === "string" ? src.sandbox.trim() : "";
  const sandbox = VALID_SANDBOXES.has(rawSandbox) ? rawSandbox : DEFAULT_SETTINGS.sandbox;

  const rawPolicy = typeof src.subagent_policy === "string" ? src.subagent_policy.trim() : "";
  const subagent_policy = VALID_SUBAGENT_POLICIES.has(rawPolicy)
    ? rawPolicy
    : DEFAULT_SETTINGS.subagent_policy;

  const parsedThreads = Number.parseInt(String(src.max_threads ?? 0), 10);
  const max_threads = Number.isFinite(parsedThreads)
    ? Math.max(0, Math.min(16, parsedThreads))
    : 0;

  const profile = typeof src.profile === "string" ? src.profile.trim() : "";
  const extra_config = typeof src.extra_config === "string" ? src.extra_config.trim() : "";
  const updated_at = typeof src.updated_at === "string" ? src.updated_at : "";

  return {
    model,
    custom_models,
    reasoning_effort,
    sandbox,
    subagent_policy,
    max_threads,
    profile,
    extra_config,
    updated_at,
  };
}

export function readPluginSettings() {
  ensureDataDirs();
  try {
    if (!fs.existsSync(SETTINGS_FILE)) {
      return normalizeSettings(DEFAULT_SETTINGS);
    }
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    return normalizeSettings(raw);
  } catch {
    return normalizeSettings(DEFAULT_SETTINGS);
  }
}

export function savePluginSettings(patch = {}) {
  const current = readPluginSettings();
  const next = { ...current };

  if (Object.prototype.hasOwnProperty.call(patch, "model")) {
    next.model = typeof patch.model === "string" ? patch.model.trim() : "";
  }
  if (Object.prototype.hasOwnProperty.call(patch, "reasoning_effort")) {
    const val = typeof patch.reasoning_effort === "string" ? patch.reasoning_effort.trim() : "";
    if (val !== "" && !VALID_EFFORT_SET.has(val)) {
      throw new Error(`Invalid reasoning_effort '${val}'. Expected one of: ${VALID_EFFORTS.join(", ")}, or empty.`);
    }
    next.reasoning_effort = val;
  }
  if (Object.prototype.hasOwnProperty.call(patch, "sandbox")) {
    const val = typeof patch.sandbox === "string" ? patch.sandbox.trim() : "";
    if (!VALID_SANDBOXES.has(val)) {
      throw new Error(`Invalid sandbox '${val}'.`);
    }
    next.sandbox = val;
  }
  if (Object.prototype.hasOwnProperty.call(patch, "subagent_policy")) {
    const val = typeof patch.subagent_policy === "string" ? patch.subagent_policy.trim() : "";
    if (!VALID_SUBAGENT_POLICIES.has(val)) {
      throw new Error(`Invalid subagent_policy '${val}'.`);
    }
    next.subagent_policy = val;
  }
  if (Object.prototype.hasOwnProperty.call(patch, "max_threads")) {
    const num = Number.parseInt(String(patch.max_threads), 10);
    if (!Number.isFinite(num) || num < 0 || num > 16) {
      throw new Error("max_threads must be an integer between 0 and 16.");
    }
    next.max_threads = num;
  }
  if (Object.prototype.hasOwnProperty.call(patch, "profile")) {
    next.profile = typeof patch.profile === "string" ? patch.profile.trim() : "";
  }
  if (Object.prototype.hasOwnProperty.call(patch, "extra_config")) {
    next.extra_config = typeof patch.extra_config === "string" ? patch.extra_config.trim() : "";
  }

  let customModels = Array.isArray(patch.custom_models) ? patch.custom_models : next.custom_models;
  if (typeof patch.add_custom_model === "string" && patch.add_custom_model.trim()) {
    customModels = [patch.add_custom_model.trim(), ...customModels];
    if (!Object.prototype.hasOwnProperty.call(patch, "model")) {
      next.model = patch.add_custom_model.trim();
    }
  }
  next.custom_models = dedupeStrings([
    ...(next.model ? [next.model] : []),
    ...customModels,
    "Astra6.2",
  ]);
  next.updated_at = new Date().toISOString();

  const normalized = normalizeSettings(next);
  atomicWriteJson(SETTINGS_FILE, normalized);
  return normalized;
}

function unquoteTomlString(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && line[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseSimpleCodexConfigToml(text) {
  const defaults = {
    model: "",
    reasoning_effort: "",
    multi_agent: null,
    max_threads: null,
  };
  const profiles = [];
  const providers = [];
  let section = "";

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    const secMatch = /^\[([^\]]+)\]$/.exec(line);
    if (secMatch) {
      section = secMatch[1].trim();
      const profMatch = /^profiles\.([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')$/.exec(section);
      if (profMatch) {
        profiles.push(unquoteTomlString(profMatch[1]));
      }
      const provMatch = /^model_providers\.([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')$/.exec(section);
      if (provMatch) {
        providers.push(unquoteTomlString(provMatch[1]));
      }
      continue;
    }

    const kvMatch = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (!kvMatch) continue;
    const key = kvMatch[1].trim();
    const val = kvMatch[2].trim();

    if (section === "") {
      if (key === "model") defaults.model = unquoteTomlString(val);
      if (key === "model_reasoning_effort") defaults.reasoning_effort = unquoteTomlString(val);
      if (key === "multi_agent") {
        if (val === "true") defaults.multi_agent = true;
        if (val === "false") defaults.multi_agent = false;
      }
    } else if (section === "agents") {
      if (key === "max_threads") {
        const n = Number.parseInt(val, 10);
        if (Number.isFinite(n)) defaults.max_threads = n;
      }
    } else if (section === "features") {
      if (key === "multi_agent" && defaults.multi_agent === null) {
        if (val === "true") defaults.multi_agent = true;
        if (val === "false") defaults.multi_agent = false;
      }
    }
  }

  return {
    defaults,
    profiles: dedupeStrings(profiles),
    providers: dedupeStrings(providers),
  };
}

function extractModelIdsFromJson(node, out = []) {
  if (!node || typeof node !== "object") {
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      if (typeof item === "string" && /^[A-Za-z0-9._:/-]{2,80}$/.test(item)) {
        out.push(item);
      } else if (item && typeof item === "object") {
        const slug = item.slug || item.id || item.model || item.name;
        if (typeof slug === "string" && /^[A-Za-z0-9._:/-]{2,80}$/.test(slug)) {
          out.push(slug);
        } else {
          extractModelIdsFromJson(item, out);
        }
      }
    }
    return out;
  }

  if (Array.isArray(node.models)) {
    extractModelIdsFromJson(node.models, out);
  }
  if (node.models && typeof node.models === "object" && !Array.isArray(node.models)) {
    for (const key of Object.keys(node.models)) {
      if (/^[A-Za-z0-9._:/-]{2,80}$/.test(key)) {
        out.push(key);
      }
    }
  }
  for (const [key, val] of Object.entries(node)) {
    if (key !== "models" && val && typeof val === "object") {
      extractModelIdsFromJson(val, out);
    }
  }
  return out;
}

function readCachedModels() {
  const candidates = [];
  const singleFile = path.join(CODEX_HOME, "models_cache.json");
  if (fs.existsSync(singleFile)) {
    candidates.push(singleFile);
  }
  const cacheDir = path.join(CODEX_HOME, "models_cache");
  try {
    if (fs.existsSync(cacheDir) && fs.statSync(cacheDir).isDirectory()) {
      for (const entry of fs.readdirSync(cacheDir)) {
        if (entry.endsWith(".json")) {
          candidates.push(path.join(cacheDir, entry));
        }
      }
    }
  } catch {}

  const found = [];
  for (const filePath of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      extractModelIdsFromJson(parsed, found);
    } catch {}
  }
  return dedupeStrings(found);
}

function readCustomSubagents() {
  const agentsDir = path.join(CODEX_HOME, "agents");
  const agents = [];
  try {
    if (!fs.existsSync(agentsDir) || !fs.statSync(agentsDir).isDirectory()) {
      return agents;
    }
    for (const entry of fs.readdirSync(agentsDir)) {
      if (!entry.endsWith(".toml")) continue;
      const fullPath = path.join(agentsDir, entry);
      try {
        const text = fs.readFileSync(fullPath, "utf8");
        const info = {
          file: entry,
          name: entry.replace(/\.toml$/i, ""),
          description: "",
          model: "",
          reasoning_effort: "",
        };
        for (const rawLine of text.split(/\r?\n/)) {
          const line = stripTomlComment(rawLine).trim();
          const m = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line);
          if (!m) continue;
          const k = m[1];
          const v = unquoteTomlString(m[2]);
          if (k === "name" && v) info.name = v;
          if (k === "description" && v) info.description = v;
          if (k === "model" && v) info.model = v;
          if (k === "model_reasoning_effort" && v) info.reasoning_effort = v;
        }
        agents.push(info);
      } catch {}
    }
  } catch {}
  return agents;
}

export function inspectCodexEnvironment() {
  const settings = readPluginSettings();
  let config_readable = false;
  let parsedConfig = {
    defaults: { model: "", reasoning_effort: "", multi_agent: null, max_threads: null },
    profiles: [],
    providers: [],
  };

  try {
    const configPath = path.join(CODEX_HOME, "config.toml");
    if (fs.existsSync(configPath)) {
      const text = fs.readFileSync(configPath, "utf8");
      parsedConfig = parseSimpleCodexConfigToml(text);
      config_readable = true;
    }
  } catch {
    config_readable = false;
  }

  const cacheModels = readCachedModels();
  const customSubagents = readCustomSubagents();
  const available_models = dedupeStrings([
    ...settings.custom_models,
    ...cacheModels,
    ...(parsedConfig.defaults.model ? [parsedConfig.defaults.model] : []),
    ...BUILTIN_FALLBACK_MODELS,
  ]);

  return {
    codex_home: CODEX_HOME,
    config_readable,
    config_defaults: parsedConfig.defaults,
    available_models,
    reasoning_efforts: VALID_EFFORTS,
    custom_subagents: customSubagents,
    profiles: parsedConfig.profiles,
    providers: parsedConfig.providers,
  };
}

export function buildResumeCommand(cwd, sessionId) {
  if (!sessionId) {
    return "";
  }
  const safeCwd = String(cwd || ".").replace(/"/g, '\\"');
  return `codex -C "${safeCwd}" resume ${sessionId}`;
}

function getJobFilePath(jobId) {
  if (!SAFE_JOB_ID_RE.test(String(jobId || ""))) {
    return null;
  }
  return path.join(JOBS_DIR, `${jobId}.json`);
}

function pruneStoredJobs() {
  try {
    const files = fs
      .readdirSync(JOBS_DIR)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const fullPath = path.join(JOBS_DIR, f);
        try {
          const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
          return { fullPath, status: parsed.status, started_at: Number(parsed.started_at) || 0 };
        } catch {
          return { fullPath, status: "failed", started_at: 0 };
        }
      });

    if (files.length <= MAX_STORED_JOBS) {
      return;
    }
    files.sort((a, b) => a.started_at - b.started_at);
    let excess = files.length - MAX_STORED_JOBS;
    for (const item of files) {
      if (excess <= 0) break;
      if (item.status !== "running") {
        try {
          fs.unlinkSync(item.fullPath);
          excess -= 1;
        } catch {}
      }
    }
  } catch {}
}

export function writeJobSnapshot(jobData) {
  const filePath = getJobFilePath(jobData?.job_id);
  if (!filePath) return;
  atomicWriteJson(filePath, jobData);
  pruneStoredJobs();
}

export function readJobSnapshot(jobId) {
  const filePath = getJobFilePath(jobId);
  if (!filePath || !fs.existsSync(filePath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readTailUtf8(filePath, maxBytes = 16384) {
  let fd;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return { text: "", truncated: false, mtimeMs: stat.mtimeMs };
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(filePath, "r");
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    return {
      text: buf.toString("utf8", 0, bytesRead),
      truncated: start > 0,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return { text: "", truncated: false, mtimeMs: 0 };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function isCodexToolCall(tc) {
  if (!tc || typeof tc !== "object") return false;
  const name = typeof tc.name === "string" ? tc.name : "";
  if (name === "codex" || name.endsWith("_codex")) return true;
  if (name === "call_mcp_tool") {
    const toolName = tc.args?.ToolName || tc.args?.toolName;
    if (toolName === "codex") return true;
  }
  return false;
}

function scoreTranscriptToolCall(tc, toolArgs) {
  if (!isCodexToolCall(tc)) return 0;
  let score = 1;
  let callArgs = tc.name === "call_mcp_tool" ? tc.args?.Arguments : tc.args;
  if (typeof callArgs === "string") {
    try {
      callArgs = JSON.parse(callArgs);
    } catch {}
  }

  const promptSnippet = typeof toolArgs?.prompt === "string" ? toolArgs.prompt.trim().slice(0, 40) : "";
  const targetCwd = typeof toolArgs?.cwd === "string" ? toolArgs.cwd.trim() : "";

  if (promptSnippet) {
    const callPrompt = typeof callArgs?.prompt === "string" ? callArgs.prompt : "";
    if (callPrompt && callPrompt.includes(promptSnippet)) {
      score += 4;
    } else if (JSON.stringify(tc.args || {}).includes(JSON.stringify(promptSnippet).slice(1, -1))) {
      score += 4;
    }
  }
  if (targetCwd) {
    const callCwd = typeof callArgs?.cwd === "string" ? callArgs.cwd.trim() : "";
    if (callCwd && path.resolve(callCwd) === path.resolve(targetCwd)) {
      score += 2;
    }
  }
  return score;
}

export function detectActiveConversationId(toolArgs = {}) {
  const candidates = [];
  try {
    const brainDir = path.join(GEMINI_DIR, "antigravity", "brain");
    if (fs.existsSync(brainDir)) {
      for (const entry of fs.readdirSync(brainDir)) {
        if (!UUID_RE.test(entry)) continue;
        const transcriptPath = path.join(brainDir, entry, ".system_generated", "logs", "transcript.jsonl");
        try {
          if (fs.existsSync(transcriptPath)) {
            const stat = fs.statSync(transcriptPath);
            candidates.push({ id: entry, transcriptPath, mtimeMs: stat.mtimeMs });
          }
        } catch {}
      }
    }
  } catch {}

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  let bestMatchedId = "";
  let bestScore = 0;
  for (const cand of candidates.slice(0, 5)) {
    const { text, truncated } = readTailUtf8(cand.transcriptPath, 16384);
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    if (truncated && lines.length > 0) {
      lines.shift();
    }
    let checkedSteps = 0;
    for (let i = lines.length - 1; i >= 0 && checkedSteps < 10; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let step;
      try {
        step = JSON.parse(line);
      } catch {
        continue;
      }
      checkedSteps += 1;
      if (step?.type === "PLANNER_RESPONSE" && Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          const score = scoreTranscriptToolCall(tc, toolArgs);
          if (score > bestScore) {
            bestScore = score;
            bestMatchedId = cand.id;
          }
        }
      }
    }
  }

  if (bestMatchedId) {
    return bestMatchedId;
  }

  let bestId = candidates[0]?.id || "";
  let bestMtime = candidates[0]?.mtimeMs || 0;

  try {
    const convDir = path.join(GEMINI_DIR, "antigravity", "conversations");
    if (fs.existsSync(convDir)) {
      for (const entry of fs.readdirSync(convDir)) {
        const m = /^([0-9a-f-]{36})\.db(?:-wal)?$/i.exec(entry);
        if (!m || !UUID_RE.test(m[1])) continue;
        try {
          const stat = fs.statSync(path.join(convDir, entry));
          if (stat.mtimeMs > bestMtime) {
            bestMtime = stat.mtimeMs;
            bestId = m[1];
          }
        } catch {}
      }
    }
  } catch {}

  return bestId;
}

export function resolveConversationId(explicitId, meta, toolArgs = {}) {
  if (typeof explicitId === "string" && explicitId.trim()) {
    return explicitId.trim();
  }
  if (typeof meta?.conversationId === "string" && meta.conversationId.trim()) {
    return meta.conversationId.trim();
  }
  return detectActiveConversationId(toolArgs);
}

export function listJobSnapshots(limit = 20, conversationId = "") {
  ensureDataDirs();
  const targetConv = typeof conversationId === "string" ? conversationId.trim() : "";
  try {
    const items = [];
    for (const entry of fs.readdirSync(JOBS_DIR)) {
      if (!entry.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(JOBS_DIR, entry), "utf8"));
        if (!parsed || !parsed.job_id) continue;
        if (targetConv && parsed.conversation_id !== targetConv) continue;
        items.push(parsed);
      } catch {}
    }
    items.sort((a, b) => (Number(b.started_at) || 0) - (Number(a.started_at) || 0));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}

export function killPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {
        try {
          process.kill(pid);
        } catch {}
      });
    } catch {
      try {
        process.kill(pid);
      } catch {}
    }
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
}

export function requestJobCancel(jobId) {
  const snapshot = readJobSnapshot(jobId);
  if (!snapshot) {
    return null;
  }
  if (snapshot.status === "running") {
    snapshot.status = "cancelled";
    snapshot.cancel_requested = true;
    snapshot.finished_at = Date.now();
    snapshot.elapsed_seconds =
      Math.round(((snapshot.finished_at - (Number(snapshot.started_at) || snapshot.finished_at)) / 1000) * 10) / 10;
    writeJobSnapshot(snapshot);
    if (snapshot.pid) {
      killPidTree(Number(snapshot.pid));
    }
  }
  return snapshot;
}

export function clearFinishedJobs(conversationId = "") {
  ensureDataDirs();
  const targetConv = typeof conversationId === "string" ? conversationId.trim() : "";
  try {
    for (const entry of fs.readdirSync(JOBS_DIR)) {
      if (!entry.endsWith(".json")) continue;
      const fullPath = path.join(JOBS_DIR, entry);
      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
        if (parsed?.status !== "running") {
          if (targetConv && parsed?.conversation_id !== targetConv) {
            continue;
          }
          fs.unlinkSync(fullPath);
        }
      } catch {
        if (!targetConv) {
          try {
            fs.unlinkSync(fullPath);
          } catch {}
        }
      }
    }
  } catch {}
}
