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
import { recoverRolloutUsage } from "./codex-rollout-usage.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "..");
export const DATA_DIR = process.env.CODEX_EXECUTOR_DATA_DIR
  ? path.resolve(process.env.CODEX_EXECUTOR_DATA_DIR)
  : path.join(PLUGIN_ROOT, ".data");
export const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
export const JOBS_DIR = path.join(DATA_DIR, "jobs");
export const TRACES_FILE = path.join(DATA_DIR, "traces.jsonl");
export const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");

export const VALID_SANDBOXES = new Set(["read-only", "workspace-write", "danger-full-access"]);
export const VALID_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];
export const VALID_EFFORT_SET = new Set(VALID_EFFORTS);
export const VALID_SUBAGENT_POLICIES = new Set(["default", "auto", "prefer", "off"]);

const BUILTIN_FALLBACK_MODELS = ["gpt-6.2-astra", "gpt-6.2-sol", "hydrogen"];

const DEFAULT_SETTINGS = {
  model: "",
  custom_models: [],
  reasoning_effort: "",
  sandbox: "workspace-write",
  auto_review: false,
  subagent_policy: "auto",
  max_threads: 0,
  profile: "",
  extra_config: "",
  updated_at: "",
};

const JOBS_PER_PAGE = 100;
const SAFE_JOB_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
let traceAppends = 0;

export function ensureDataDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(JOBS_DIR, { recursive: true });
}

function atomicWriteJson(filePath, data) {
  ensureDataDirs();
  atomicWriteText(filePath, JSON.stringify(data, null, 2));
}

function atomicWriteText(filePath, content) {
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

export function appendTraceRecord(record, maxLines = 1000) {
  try {
    ensureDataDirs();
    fs.appendFileSync(TRACES_FILE, JSON.stringify(record) + "\n", "utf8");
    if (traceAppends++ % 25 !== 0 && maxLines > 25) return;

    const lines = fs.readFileSync(TRACES_FILE, "utf8").split("\n").filter((line) => line.trim());
    if (lines.length > maxLines) {
      const tail = lines.slice(lines.length - maxLines);
      atomicWriteText(TRACES_FILE, tail.length ? tail.join("\n") + "\n" : "");
    }
  } catch {
    // A trace write must never fail a tool call.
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

const hydrogenTier = /^gemini-4-hydrogen-(low|medium|high|xhigh)$/;

export function isHydrogen(model) {
  return model === "hydrogen" || hydrogenTier.test(model);
}

function unsupportedAgyModel(model) {
  return /^(?:gemini-3\.8-flash|gemini-4-hydrogen|claude|gpt-oss)(?:-|$)/i.test(model) && !isHydrogen(model);
}

export function hydrogenEffort(model, requested) {
  if (requested === "minimal") return "xhigh";
  return requested || hydrogenTier.exec(model)?.[1] || "xhigh";
}

export function resolveWorkerModel(model, explicitModel, priorWorker) {
  if (!explicitModel && priorWorker === "agy") return "hydrogen";
  if (!explicitModel && priorWorker === "codex" && isHydrogen(model)) return "";
  if (unsupportedAgyModel(model)) throw new Error("Only Hydrogen models are supported by the agy worker.");
  const worker = isHydrogen(model) ? "agy" : "codex";
  if (priorWorker && priorWorker !== worker) {
    throw new Error(`This session belongs to the ${priorWorker} worker and cannot resume on the ${worker} worker.`);
  }
  return model;
}

export function hydrogenCliArgs(effort, sandbox, mode, sessionId) {
  if (mode === "review") throw new Error('Native mode: "review" is Codex-only. Use mode: "exec" with sandbox: "read-only" for Hydrogen reviews.');
  if (!["workspace-write", "read-only"].includes(sandbox)) throw new Error(`Hydrogen does not support sandbox: "${sandbox}".`);
  if (!["low", "medium", "high", "xhigh"].includes(effort)) throw new Error("Invalid Hydrogen reasoning effort.");
  return ["--sandbox", "--mode", sandbox === "read-only" ? "plan" : "accept-edits",
    "--input-format", "stream-json", "--output-format", "stream-json",
    "--model", `gemini-4-hydrogen-${effort}`, "--effort", effort,
    ...(sessionId ? ["--conversation", sessionId] : [])];
}

export function usageDelta(current, previous) {
  return Object.fromEntries(Object.entries(current).map(([key, value]) =>
    [key, Math.max(0, value - (previous?.[key] ?? 0))]));
}

function normalizeSettings(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const savedModel = typeof src.model === "string" ? src.model.trim() : DEFAULT_SETTINGS.model;
  const model = unsupportedAgyModel(savedModel) ? "" : savedModel;
  const customModelsRaw = Array.isArray(src.custom_models)
    ? src.custom_models
    : DEFAULT_SETTINGS.custom_models;
  const custom_models = dedupeStrings([...customModelsRaw, ...(model ? [model] : [])]).filter((name) => !unsupportedAgyModel(name));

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
    auto_review: typeof src.auto_review === "boolean" ? src.auto_review : DEFAULT_SETTINGS.auto_review,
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
  if (Object.prototype.hasOwnProperty.call(patch, "auto_review")) {
    if (typeof patch.auto_review !== "boolean") {
      throw new Error("auto_review must be a boolean.");
    }
    next.auto_review = patch.auto_review;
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
  if (unsupportedAgyModel(next.model) || unsupportedAgyModel(patch.add_custom_model)) throw new Error("Only Hydrogen models are supported by the agy worker.");
  next.custom_models = dedupeStrings([
    ...(next.model ? [next.model] : []),
    ...customModels,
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
  ]).filter((model) => !unsupportedAgyModel(model));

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

export function writeJobSnapshot(jobData) {
  const filePath = getJobFilePath(jobData?.job_id);
  if (!filePath) return;
  atomicWriteJson(filePath, jobData);
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function normalizeJobLiveness(job, { persist = true } = {}) {
  if (job?.status !== "running") return job;
  const pid = Number(job.pid);
  if (!Number.isInteger(pid) || pid <= 0 || isPidAlive(pid)) return job;

  job.status = "interrupted";
  job.finished_at = job.finished_at || Date.now();
  job.elapsed_seconds =
    Math.round(((job.finished_at - (Number(job.started_at) || job.finished_at)) / 1000) * 10) / 10;
  if (!job.stderr_tail) {
    job.stderr_tail = "Process exited unexpectedly (e.g. MCP server restart). Resume via session_id.";
  }
  if (job.kind !== "agy") job.usage ??= recoverRolloutUsage(job, path.join(CODEX_HOME, "sessions"));
  if (persist) writeJobSnapshot(job);
  return job;
}

export function readJobSnapshot(jobId, { checkLiveness = true, readOnly = false } = {}) {
  const filePath = getJobFilePath(jobId);
  if (!filePath || !fs.existsSync(filePath)) {
    return null;
  }
  try {
    const job = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return checkLiveness ? normalizeJobLiveness(job, { persist: !readOnly }) : job;
  } catch {
    return null;
  }
}

export function resolveConversationId(explicitId, meta) {
  const candidates = [
    explicitId,
    meta?.["antigravity.google/root_conversation_id"],
    meta?.["antigravity.google/conversation_id"],
    meta?.["com.google.antigravity/root_conversation_id"],
    meta?.["com.google.antigravity/conversation_id"],
    meta?.rootConversationId,
    meta?.conversationId,
  ];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

// Keep only the fields needed for sorting and totals between panel polls.
// A second process can update a terminal snapshot when cancellation finishes.
const historyIndex = new Map();

function readJobHistory(readOnly = false) {
  if (!readOnly) ensureDataDirs();
  try {
    const items = [];
    const entries = new Set(fs.readdirSync(JOBS_DIR).filter((name) => name.endsWith(".json")));
    for (const name of historyIndex.keys()) {
      if (!entries.has(name)) historyIndex.delete(name);
    }
    for (const name of entries) {
      try {
        const file = path.join(JOBS_DIR, name);
        const { mtimeMs, size, ino } = fs.statSync(file);
        const cached = historyIndex.get(name);
        if (cached && cached.mtimeMs === mtimeMs && cached.size === size && cached.ino === ino) {
          items.push(cached.entry);
          continue;
        }
        const job = JSON.parse(fs.readFileSync(file, "utf8"));
        if (typeof job?.job_id !== "string" || !job.job_id) continue;
        const wasRunning = job.status === "running";
        normalizeJobLiveness(job, { persist: !readOnly });
        const usage = job.usage;
        const totalTokens = usage?.total_tokens ??
          ((Number(usage?.input_tokens) || 0) + (Number(usage?.output_tokens) || 0));
        const entry = {
          job_id: job.job_id,
          session_id: job.session_id,
          worker: job.worker ?? (job.kind === "agy" ? "agy" : "codex"),
          started_at: Number(job.started_at) || 0,
          conversation_id: job.conversation_id,
          status: job.status,
          tokens: usage ? Number(totalTokens) || 0 : null,
        };
        items.push(entry);
        if (!wasRunning) historyIndex.set(name, { entry, mtimeMs, size, ino });
      } catch {}
    }
    return items.sort((a, b) => b.started_at - a.started_at || a.job_id.localeCompare(b.job_id));
  } catch {
    return [];
  }
}

function loadSnapshots(entries, readOnly = false) {
  return entries.map(({ job_id }) => readJobSnapshot(job_id, { readOnly })).filter(Boolean);
}

export function sessionHistory(sessionId) {
  const matches = readJobHistory(true).filter((entry) => entry.session_id === sessionId);
  const worker = matches[0]?.worker;
  const measured = worker === "agy" && matches.find((entry) => entry.worker === worker && entry.tokens !== null);
  const prior = measured && readJobSnapshot(measured.job_id, { readOnly: true });
  // Legacy agy snapshots stored cumulative session usage in usage.
  return { worker, cumulativeUsage: prior?.cumulative_usage ?? prior?.usage };
}

export function listJobSnapshots(limit = 20, conversationId = "", { readOnly = false } = {}) {
  const targetConv = typeof conversationId === "string" ? conversationId.trim() : "";
  const entries = readJobHistory(readOnly).filter((job) => !targetConv || job.conversation_id === targetConv);
  return loadSnapshots(entries.slice(0, limit), readOnly);
}

export function readJobPage({ scope = "current", conversationId = "", page = 1 } = {}) {
  const all = readJobHistory();
  const current = conversationId ? all.filter((job) => job.conversation_id === conversationId) : [];
  const entries = scope === "all" ? all : current;
  const totalPages = Math.max(1, Math.ceil(entries.length / JOBS_PER_PAGE));
  const requested = Number(page);
  const selected = Number.isSafeInteger(requested) ? Math.max(1, Math.min(requested, totalPages)) : 1;
  const offset = (selected - 1) * JOBS_PER_PAGE;
  const totals = { jobs: entries.length, tracked_jobs: 0, running_jobs: 0, tokens: 0 };
  for (const job of entries) {
    if (job.status === "running") totals.running_jobs++;
    if (job.tokens !== null) {
      totals.tracked_jobs++;
      totals.tokens += job.tokens;
    }
  }
  return {
    jobs: loadSnapshots(entries.slice(offset, offset + JOBS_PER_PAGE)),
    page: selected,
    page_size: JOBS_PER_PAGE,
    total_pages: totalPages,
    totals,
    counts: { current: current.length, all: all.length },
  };
}

export function killPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    const killDirectly = () => {
      try {
        process.kill(pid);
      } catch {}
    };
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.once("error", killDirectly);
      killer.once("exit", (code) => {
        if (code !== 0) killDirectly();
      });
    } catch {
      killDirectly();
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
    if (snapshot.kind !== "agy" && !snapshot.usage && snapshot.session_id) {
      const usage = recoverRolloutUsage(snapshot, path.join(CODEX_HOME, "sessions"));
      // The MCP may have finalized the job while the rollout was being read.
      const latest = readJobSnapshot(jobId, { checkLiveness: false });
      if (latest?.status === "cancelled" && !latest.usage && usage) {
        latest.usage = usage;
        writeJobSnapshot(latest);
      }
      return latest ?? snapshot;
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
