import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DATA_DIR } from "./codex-shared.mjs";

const CONTROL_DIR = path.join(DATA_DIR, "job-controls");
const JOB_ID = /^[a-zA-Z0-9_-]{4,64}$/;
const CONTROL_FILE = /^([a-zA-Z0-9_-]{4,64})\.[a-f0-9-]{36}\.(request|accepted|result)(\.tmp)?$/;
const REQUEST_POLL_MS = 50;
const OWNER_POLL_MS = 200;
const ACK_MS = 1000;
const RESULT_MS = 15000;
const STALE_MS = 60000;
let lastSweep = 0;
let ownerTimer;
const owners = new Map();

export const JOB_CONTROL_UNACKNOWLEDGED = "JOB_CONTROL_UNACKNOWLEDGED";

function validateJobId(jobId) {
  if (typeof jobId !== "string" || !JOB_ID.test(jobId)) throw new Error("Invalid job_id.");
}

function removeFile(file) {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return false;
  }
}

function writeAtomic(file, data) {
  const temporary = `${file}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    try { removeFile(temporary); } catch {}
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

function sweepStaleControls() {
  const now = Date.now();
  if (now - lastSweep < STALE_MS) return;
  lastSweep = now;
  for (const entry of fs.readdirSync(CONTROL_DIR)) {
    if (!CONTROL_FILE.test(entry)) continue;
    const file = path.join(CONTROL_DIR, entry);
    try {
      if (now - fs.lstatSync(file).mtimeMs >= STALE_MS) removeFile(file);
    } catch {}
  }
}

export async function requestJobControl(jobId, action, prompt) {
  validateJobId(jobId);
  if (action !== "cancel" && action !== "steer") throw new Error("Invalid job action.");
  if (action === "steer" && (typeof prompt !== "string" || !prompt.trim())) {
    throw new Error("Missing required parameter 'prompt'.");
  }
  fs.mkdirSync(CONTROL_DIR, { recursive: true });
  sweepStaleControls();
  const base = path.join(CONTROL_DIR, `${jobId}.${randomUUID()}`);
  const requestFile = `${base}.request`;
  const acceptedFile = `${base}.accepted`;
  const resultFile = `${base}.result`;
  const expiresAt = Date.now() + ACK_MS;
  try {
    writeAtomic(requestFile, { action, ...(action === "steer" ? { prompt } : {}), expiresAt });
    while (!fs.existsSync(acceptedFile) && Date.now() < expiresAt) await delay(REQUEST_POLL_MS);

    // Withdraw the request before a caller can fall back. Rename and unlink compete
    // for the same file, so an owner that claimed it wins even at the deadline.
    if (!fs.existsSync(acceptedFile) && (removeFile(requestFile) || !fs.existsSync(acceptedFile))) {
      throw Object.assign(new Error("The MCP job owner did not acknowledge the request."), {
        code: JOB_CONTROL_UNACKNOWLEDGED,
      });
    }

    const deadline = Date.now() + RESULT_MS;
    for (;;) {
      const result = readJson(resultFile);
      if (result) {
        if (result.ok) return result.payload;
        throw new Error(result.error);
      }
      if (Date.now() >= deadline) throw new Error("The MCP job owner acknowledged the request but did not return a result.");
      await delay(REQUEST_POLL_MS);
    }
  } finally {
    for (const file of [requestFile, acceptedFile, resultFile]) {
      try { removeFile(file); } catch {}
    }
  }
}

async function answer(acceptedFile, resultFile, { action, prompt }, handle) {
  let result;
  try {
    result = { ok: true, payload: await handle({ action, prompt }) };
  } catch (err) {
    result = { ok: false, error: err?.message || String(err) };
  }
  // The requester may already have timed out and removed the acknowledgement.
  if (fs.existsSync(acceptedFile)) writeAtomic(resultFile, result);
}

function pollOwners() {
  try {
    sweepStaleControls();
    for (const entry of fs.readdirSync(CONTROL_DIR)) {
      if (!entry.endsWith(".request")) continue;
      const match = CONTROL_FILE.exec(entry);
      const handle = match && owners.get(match[1]);
      if (!handle) continue;
      const base = path.join(CONTROL_DIR, entry.slice(0, -".request".length));
      const requestFile = `${base}.request`;
      const acceptedFile = `${base}.accepted`;
      let request;
      try {
        request = readJson(requestFile);
        if (!request || !Number.isFinite(request.expiresAt) || request.expiresAt <= Date.now()) continue;
        if (request.action !== "cancel" && request.action !== "steer") continue;
        fs.renameSync(requestFile, acceptedFile);
      } catch {
        // A concurrent owner or a timed-out requester can remove the file.
        continue;
      }
      void answer(acceptedFile, `${base}.result`, request, handle).catch(() => {});
    }
  } catch {
    // A transient filesystem error can be retried at the next poll.
  }
}

export function watchJobControls(jobId, handle) {
  validateJobId(jobId);
  fs.mkdirSync(CONTROL_DIR, { recursive: true });
  owners.set(jobId, handle);
  ownerTimer ??= setInterval(pollOwners, OWNER_POLL_MS).unref();
  return () => {
    if (owners.get(jobId) !== handle) return;
    owners.delete(jobId);
    if (owners.size > 0) return;
    clearInterval(ownerTimer);
    ownerTimer = undefined;
  };
}
