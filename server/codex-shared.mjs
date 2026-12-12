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
import { StringDecoder } from "node:string_decoder";
import { findRollout, recoverRolloutUsage } from "./codex-rollout-usage.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "..");
export const DATA_DIR = process.env.CODEX_EXECUTOR_DATA_DIR
  ? path.resolve(process.env.CODEX_EXECUTOR_DATA_DIR)
  : path.join(PLUGIN_ROOT, ".data");
export const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
export const JOBS_DIR = path.join(DATA_DIR, "jobs");
export const TRACES_FILE = path.join(DATA_DIR, "traces.jsonl");
export const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");

export async function readSubagentDetail(threadId, sessionsDir = path.join(CODEX_HOME, "sessions")) {
  const { readSubagentRollout } = await import("./codex-subagent-detail.mjs");
  return readSubagentRollout(threadId, sessionsDir);
}

export const VALID_SANDBOXES = new Set(["read-only", "workspace-write", "danger-full-access"]);
export const VALID_SUBAGENT_POLICIES = new Set(["default", "auto", "prefer", "off"]);

const BUILTIN_FALLBACK_MODELS = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"];
const FALLBACK_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

const DEFAULT_SETTINGS = {
  model: "",
  custom_models: [],
  reasoning_effort: "",
  sandbox: "workspace-write",
  auto_review: false,
  subagent_policy: "auto",
  subagent_model: "",
  subagent_reasoning_effort: "",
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

function isRetiredModel(model) {
  return /^(?:hydrogen$|gemini-4-hydrogen(?:-|$))/i.test(model);
}

function isValidSubagentModel(model) {
  return model === "" || (
    /^[a-z0-9][a-z0-9._:/@+-]*$/i.test(model) &&
    !isRetiredModel(model) &&
    !/^(?:gemini-3\.8-flash|claude|gpt-oss)(?:-|$)|^agy(?:[-:/]|$)/i.test(model)
  );
}

export function validateSubagentModel(value) {
  if (typeof value !== "string") throw new Error("subagent_model must be a string.");
  const model = value.trim();
  if (!isValidSubagentModel(model)) {
    throw new Error("Invalid subagent_model. Expected a Codex model ID or an empty string.");
  }
  return model;
}

function normalizeReasoningEffort(value) {
  if (typeof value !== "string" || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return null;
  const effort = value.trim();
  return !effort || /^[a-z0-9][a-z0-9._-]*$/i.test(effort) ? effort : null;
}

export function validateReasoningEffort(value, field = "reasoning_effort") {
  if (typeof value !== "string") throw new Error(`${field} must be a string.`);
  const effort = normalizeReasoningEffort(value);
  if (effort === null) throw new Error(`Invalid ${field}. Expected an identifier or an empty string.`);
  return effort;
}

function normalizeSettings(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const savedModel = typeof src.model === "string" ? src.model.trim() : DEFAULT_SETTINGS.model;
  const model = isRetiredModel(savedModel) ? "" : savedModel;
  const customModelsRaw = Array.isArray(src.custom_models)
    ? src.custom_models
    : DEFAULT_SETTINGS.custom_models;
  const custom_models = dedupeStrings([...customModelsRaw, model]).filter((name) => !isRetiredModel(name));
  const reasoning_effort = normalizeReasoningEffort(src.reasoning_effort) ?? "";

  const rawSandbox = typeof src.sandbox === "string" ? src.sandbox.trim() : "";
  const sandbox = VALID_SANDBOXES.has(rawSandbox) ? rawSandbox : DEFAULT_SETTINGS.sandbox;

  const rawPolicy = typeof src.subagent_policy === "string" ? src.subagent_policy.trim() : "";
  const subagent_policy = VALID_SUBAGENT_POLICIES.has(rawPolicy)
    ? rawPolicy
    : DEFAULT_SETTINGS.subagent_policy;
  const rawSubagentModel = typeof src.subagent_model === "string" ? src.subagent_model.trim() : "";
  const subagent_model = isValidSubagentModel(rawSubagentModel) ? rawSubagentModel : "";
  const subagent_reasoning_effort = normalizeReasoningEffort(src.subagent_reasoning_effort) ?? "";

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
    subagent_model,
    subagent_reasoning_effort,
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
    next.reasoning_effort = validateReasoningEffort(patch.reasoning_effort);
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
  if (Object.prototype.hasOwnProperty.call(patch, "subagent_model")) {
    next.subagent_model = validateSubagentModel(patch.subagent_model);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "subagent_reasoning_effort")) {
    next.subagent_reasoning_effort = validateReasoningEffort(patch.subagent_reasoning_effort, "subagent_reasoning_effort");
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

function addCachedModel(models, slug, details) {
  if (!models.has(slug)) models.set(slug, null);
  if (models.get(slug) || !details || typeof details !== "object") return;
  const default_effort = normalizeReasoningEffort(details.default_reasoning_level) ?? "";
  const visibility = typeof details.visibility === "string" ? details.visibility : "";
  const levels = [];
  const seenEfforts = new Set();
  for (const level of Array.isArray(details.supported_reasoning_levels) ? details.supported_reasoning_levels : []) {
    const effort = normalizeReasoningEffort(level?.effort);
    if (!effort || seenEfforts.has(effort)) continue;
    seenEfforts.add(effort);
    levels.push({ effort, description: typeof level.description === "string" ? level.description : "" });
  }
  if (default_effort || levels.length || visibility) {
    models.set(slug, { default_effort, levels, visibility });
  }
}

function extractCachedModels(node, models) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) {
      const slug = typeof item === "string" ? item : item?.slug || item?.id || item?.model || item?.name;
      if (typeof slug === "string" && /^[A-Za-z0-9._:/-]{2,80}$/.test(slug) && !isRetiredModel(slug)) {
        addCachedModel(models, slug, item);
      } else {
        extractCachedModels(item, models);
      }
    }
    return;
  }

  if (Array.isArray(node.models)) {
    extractCachedModels(node.models, models);
  } else if (node.models && typeof node.models === "object") {
    for (const [slug, details] of Object.entries(node.models)) {
      if (/^[A-Za-z0-9._:/-]{2,80}$/.test(slug) && !isRetiredModel(slug)) {
        addCachedModel(models, slug, details);
      }
    }
  }
  for (const [key, val] of Object.entries(node)) {
    if (key !== "models" && val && typeof val === "object") {
      extractCachedModels(val, models);
    }
  }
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

  const models = new Map();
  for (const filePath of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      extractCachedModels(parsed, models);
    } catch {}
  }
  return models;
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
  const model_capabilities = Object.fromEntries([...cacheModels].filter(([, capabilities]) => capabilities));
  const cachedEfforts = dedupeStrings(
    Object.values(model_capabilities).flatMap(({ levels }) => levels.map(({ effort }) => effort)),
  );
  const customSubagents = readCustomSubagents();
  const available_models = dedupeStrings([
    ...settings.custom_models,
    ...cacheModels.keys(),
    parsedConfig.defaults.model,
    ...BUILTIN_FALLBACK_MODELS,
  ]).filter((model) => !isRetiredModel(model));

  return {
    codex_home: CODEX_HOME,
    config_readable,
    config_defaults: parsedConfig.defaults,
    available_models,
    model_capabilities,
    reasoning_efforts: cachedEfforts.length ? cachedEfforts : [...FALLBACK_REASONING_EFFORTS],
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

export function isLegacyJobSnapshot(job) {
  return job?.worker === "agy" || job?.kind === "agy";
}

function normalizeJobLiveness(job, { persist = true } = {}) {
  if (job?.status !== "running" || isLegacyJobSnapshot(job)) return job;
  const pid = Number(job.pid);
  if (!Number.isInteger(pid) || pid <= 0 || isPidAlive(pid)) return job;

  job.status = "interrupted";
  job.finished_at = job.finished_at || Date.now();
  job.elapsed_seconds =
    Math.round(((job.finished_at - (Number(job.started_at) || job.finished_at)) / 1000) * 10) / 10;
  if (!job.stderr_tail) {
    job.stderr_tail = "Process exited unexpectedly (e.g. MCP server restart). Resume via session_id.";
  }
  job.usage ??= recoverRolloutUsage(job, path.join(CODEX_HOME, "sessions"));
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

function parseRolloutLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function findSessionRollout(sessionsDir, id, startedAt, searchAll, parentFile) {
  const suffix = `-${id}.jsonl`;
  // UUIDv7 embeds the session creation date, which can be much older on resume.
  const uuid = /^([0-9a-f]{8})-([0-9a-f]{4})-7/i.exec(id);
  const dates = uuid ? [parseInt(uuid[1] + uuid[2], 16), startedAt] : [startedAt];
  const directories = new Set(parentFile ? [path.dirname(parentFile)] : []);
  for (const time of dates) {
    for (const day of [0, -1, 1]) {
      const date = new Date(time);
      date.setDate(date.getDate() + day);
      directories.add(path.join(sessionsDir, String(date.getFullYear()),
        String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")));
    }
  }
  for (const directory of directories) {
    const file = findRollout(directory, suffix);
    if (file) return file;
  }
  return searchAll ? findRollout(sessionsDir, suffix) : null;
}

const SUBAGENT_METADATA_BYTES = 32 * 1024;
const TERMINAL_SUBAGENT_STATUSES = new Set(["completed", "failed", "errored", "error", "shutdown", "closed", "cancelled", "interrupted"]);

function readSubagentMetadata(file) {
  const buffer = Buffer.alloc(SUBAGENT_METADATA_BYTES);
  const fd = fs.openSync(file, "r");
  let length;
  try {
    length = fs.readSync(fd, buffer, 0, buffer.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const metadata = {};
  for (const line of buffer.toString("utf8", 0, length).split("\n")) {
    if (!line.includes('"session_meta"') && !line.includes('"turn_context"')) continue;
    const record = parseRolloutLine(line);
    const data = record?.payload;
    if (record?.type === "session_meta" && data) {
      const spawn = data.source?.subagent?.thread_spawn;
      metadata.nickname ||= data.agent_nickname || spawn?.agent_nickname;
      metadata.agent_path ||= data.agent_path || spawn?.agent_path;
      metadata.model ||= data.model;
    }
    if (record?.type === "turn_context") metadata.model ||= data?.model;
  }
  return metadata;
}

function mergeSubagent(agent, fields, { fillMissing = false, allowRestart = false } = {}) {
  let changed = false;
  for (const key of ["nickname", "agent_path", "model", "status"]) {
    const value = fields[key];
    if (typeof value !== "string" || !value || value === agent[key]) continue;
    if (fillMissing && agent[key]) continue;
    if (key === "status" && agent.status && !allowRestart) {
      if (value === "interacted" || value === "spawned") continue;
      if (value === "started" && agent.status === "running") continue;
      // A historical spawn or a late interaction must not undo a terminal state.
      if (TERMINAL_SUBAGENT_STATUSES.has(agent.status) &&
          (!TERMINAL_SUBAGENT_STATUSES.has(value) || value === "completed")) continue;
    }
    agent[key] = value;
    changed = true;
  }
  return changed;
}

export function updateCollabSubagents(subagents, item) {
  if (item.type === "subAgentActivity") {
    const id = item.agentThreadId;
    if (typeof id !== "string" || !id) return;
    let agent = subagents.find((a) => a.id === id);
    if (!agent) subagents.push(agent = { id });
    mergeSubagent(agent, { agent_path: item.agentPath, model: item.model, status: item.kind });
    return;
  }
  const states = item.agentsStates ?? item.agents_states ?? {};
  const receivers = item.receiverThreadIds ?? item.receiver_thread_ids ?? [];
  const spawn = item.tool === "spawnAgent" || item.tool === "spawn_agent";
  const resume = item.tool === "resumeAgent" || item.tool === "resume_agent";
  for (const id of new Set([...receivers, ...Object.keys(states)])) {
    if (typeof id !== "string" || !id || id === item.senderThreadId) continue;
    let agent = subagents.find((a) => a.id === id);
    if (!agent && (spawn || item.type === "collabAgentToolCall")) {
      subagents.push(agent = { id, status: "spawned" });
    }
    if (agent) mergeSubagent(agent, { model: item.model, ...states[id] }, { allowRestart: resume });
  }
}

export function createSubagentRolloutReader(job, sessionsDir = path.join(CODEX_HOME, "sessions")) {
  let rolloutFile;
  let rolloutByteOffset = 0;
  let rolloutTail = "";
  let decoder = new StringDecoder("utf8");
  let nextSearchAt = 0;
  let searchedSession;
  const metadataChecked = new Set();

  function resolveRollout(final) {
    if (rolloutFile || !job.session_id) return;
    const now = Date.now();
    const firstSearch = searchedSession !== job.session_id;
    if (!final && !firstSearch && now < nextSearchAt) return;
    nextSearchAt = now + 10000;
    searchedSession = job.session_id;
    rolloutFile = findSessionRollout(sessionsDir, job.session_id, job.started_at, firstSearch);
  }

  if (job.kind === "resume" && job.session_id) {
    // Capture the append position before starting the CLI for a known session.
    resolveRollout(false);
    try {
      if (rolloutFile) rolloutByteOffset = fs.statSync(rolloutFile).size;
    } catch {}
  }

  function applyLine(line) {
    if (!line.includes('"SubAgentActivity"') && !line.includes('"task_started"')) return false;
    const record = parseRolloutLine(line);
    if (record?.type !== "event_msg" || !(Date.parse(record.timestamp) >= job.started_at)) return false;
    const data = record.payload;
    if (data?.type === "task_started" && typeof data.turn_id === "string" &&
        (!data.thread_id || data.thread_id === job.session_id)) {
      // With --last, the session ID is only available after the worker starts.
      job.turn_id ||= data.turn_id;
      return false;
    }
    const item = data?.item;
    if (data?.type !== "item_completed" || item?.type !== "SubAgentActivity" ||
        data.thread_id !== job.session_id || !job.turn_id || data.turn_id !== job.turn_id ||
        typeof item.agent_thread_id !== "string" || !item.agent_thread_id) return false;
    let agent = job.subagents.find(({ id }) => id === item.agent_thread_id);
    const discovered = !agent;
    if (!agent) {
      agent = { id: item.agent_thread_id };
      job.subagents.push(agent);
    }
    return mergeSubagent(agent, { ...item, status: item.kind }) || discovered;
  }

  function refresh({ final = false } = {}) {
    let changed = false;
    try {
      resolveRollout(final);
      const size = rolloutFile ? fs.statSync(rolloutFile).size : 0;
      if (size < rolloutByteOffset) {
        rolloutByteOffset = 0;
        rolloutTail = "";
        decoder = new StringDecoder("utf8");
      }
      if (size > rolloutByteOffset) {
        const buffer = Buffer.alloc(Math.min(size - rolloutByteOffset, 64 * 1024));
        const fd = fs.openSync(rolloutFile, "r");
        try {
          while (rolloutByteOffset < size) {
            const length = Math.min(buffer.length, size - rolloutByteOffset);
            const bytesRead = fs.readSync(fd, buffer, 0, length, rolloutByteOffset);
            if (!bytesRead) break;
            rolloutByteOffset += bytesRead;
            const lines = decoder.write(buffer.subarray(0, bytesRead)).split("\n");
            lines[0] = rolloutTail + lines[0];
            rolloutTail = lines.pop();
            for (const line of lines) changed = applyLine(line) || changed;
          }
        } finally {
          fs.closeSync(fd);
        }
      }
      if (final && rolloutTail) changed = applyLine(rolloutTail) || changed;
    } catch {
      // The worker can create, rotate, or still be writing the rollout.
    }
    for (const agent of job.subagents) {
      if (metadataChecked.has(agent.id)) continue;
      metadataChecked.add(agent.id);
      try {
        const file = findSessionRollout(sessionsDir, agent.id, job.started_at, false, rolloutFile);
        if (file) changed = mergeSubagent(agent, readSubagentMetadata(file), { fillMissing: true }) || changed;
      } catch {
        // Metadata is best effort and each child gets one attempt.
      }
    }
    return changed;
  }

  return { refresh };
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
  if (!Number.isInteger(pid) || pid <= 1) {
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
    // Each POSIX job runs in its own process group. Older workers and
    // non-detached callers have only a PID.
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }
}

export function requestJobCancel(jobId) {
  const snapshot = readJobSnapshot(jobId);
  if (!snapshot) {
    return null;
  }
  if (isLegacyJobSnapshot(snapshot)) return snapshot;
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
    if (!snapshot.usage && snapshot.session_id) {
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
