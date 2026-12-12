import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

async function store(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-history-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { CODEX_EXECUTOR_DATA_DIR: path.join(dir, "data"), CODEX_HOME: path.join(dir, "fixture-home") };
  const original = {};
  for (const [key, value] of Object.entries(env)) {
    original[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    return await import(`../server/codex-shared.mjs?fixture=${path.basename(dir)}`);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const id = (i) => `job-${String(i).padStart(3, "0")}`;

test("history retains every snapshot, paginates newest first, and totals the whole scope", async t => {
  const db = await store(t);
  // File name order, write order, and start time order differ.
  for (let i = 0; i < 205; i++) {
    const rank = (37 * i) % 205;
    db.writeJobSnapshot({
      job_id: id(i),
      started_at: 10_000 + rank,
      conversation_id: rank % 2 ? "other" : "current",
      status: rank === 0 ? "running" : "completed",
      usage: rank === 0 ? null : { input_tokens: 10, cached_input_tokens: 2, output_tokens: 3 },
    });
  }
  assert.equal(fs.readdirSync(db.JOBS_DIR).length, 205);
  const read = (page, scope = "all") => db.readJobPage({ scope, conversationId: "current", page });
  const pages = [read(1), read("2"), read(3)];
  assert.deepEqual(pages.map(p => p.jobs.length), [100, 100, 5]);
  const expectedTimes = Array.from({ length: 205 }, (_, i) => 10_204 - i);
  assert.deepEqual(pages.flatMap(p => p.jobs.map(job => job.started_at)), expectedTimes);
  for (const [i, p] of pages.entries()) {
    assert.equal(p.page, i + 1);
    assert.equal(p.page_size, 100);
    assert.equal(p.total_pages, 3);
    assert.deepEqual(p.counts, { current: 103, all: 205 });
    assert.deepEqual(p.totals, { jobs: 205, tracked_jobs: 204, running_jobs: 1, tokens: 204 * 13 });
  }
  const current = read(2, "current");
  assert.deepEqual(current.jobs.map(job => job.started_at), [10_004, 10_002, 10_000]);
  assert.deepEqual(current.totals, { jobs: 103, tracked_jobs: 102, running_jobs: 1, tokens: 102 * 13 });
  assert.equal(read(400).page, 3);
  assert.equal(read(-2).page, 1);
  assert.equal(read("invalid").page, 1);
  assert.equal(db.readJobPage({ scope: "current" }).totals.jobs, 0);
  assert.deepEqual(db.listJobSnapshots(2, "other").map(job => job.started_at), [10_203, 10_201]);

  db.clearFinishedJobs("current");
  const afterClear = read(2, "current");
  assert.equal(afterClear.page, 1);
  assert.deepEqual(afterClear.counts, { current: 1, all: 103 });
  assert.deepEqual(afterClear.jobs.map(job => job.job_id), [id(0)]);
  db.clearFinishedJobs();
  assert.deepEqual(read(1).jobs.map(job => job.job_id), [id(0)]);
});

test("sidecar cancellation and interrupted-job detection persist turn usage and refresh totals", async t => {
  const db = await store(t);
  const sessions = path.join(db.CODEX_HOME, "sessions", "2026", "01", "01");
  fs.mkdirSync(sessions, { recursive: true });
  const start = Date.now() - 1000;
  const makeRow = (time, input, output) => JSON.stringify({
    type: "event_msg", timestamp: new Date(time).toISOString(),
    payload: { type: "token_count", info: { total_token_usage: {
      input_tokens: input, cached_input_tokens: 10, output_tokens: output,
    } } },
  });
  fs.writeFileSync(path.join(sessions, "rollout-earlier-session-1.jsonl"), [
    makeRow(start - 1000, 900, 80), makeRow(start + 5, 950, 85),
  ].join("\n"));
  const snapshot = {
    job_id: "cancel-me", conversation_id: "current", kind: "resume", status: "running",
    started_at: start, finished_at: null, session_id: "session-1", usage: null,
  };
  db.writeJobSnapshot(snapshot);
  const args = { conversationId: "current" };
  assert.equal(db.readJobPage(args).totals.tracked_jobs, 0);
  const cancelled = db.requestJobCancel("cancel-me");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cancel_requested, true);
  const expected = { input_tokens: 50, cached_input_tokens: 0, output_tokens: 5, total_tokens: 55, partial: true };
  assert.deepEqual(cancelled.usage, expected);
  assert.deepEqual(db.readJobSnapshot("cancel-me").usage, expected);
  assert.equal(db.readJobPage(args).totals.tokens, 55);
  db.writeJobSnapshot({ ...snapshot, job_id: "dead-job", pid: 2147483647 });
  const result = db.readJobPage(args);
  assert.deepEqual(result.totals, { jobs: 2, running_jobs: 0, tracked_jobs: 2, tokens: 110 });
  const disk = JSON.parse(fs.readFileSync(path.join(db.JOBS_DIR, "dead-job.json"), "utf8"));
  assert.equal(disk.status, "interrupted");
  assert.deepEqual(disk.usage, expected);
});

test("missing cache falls back to Codex suggestions and ignores retired settings", async t => {
  const db = await store(t);
  const env = db.inspectCodexEnvironment();
  for (const model of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"]) {
    assert.ok(env.available_models.includes(model));
  }
  assert.deepEqual(env.model_capabilities, {});
  assert.deepEqual(env.reasoning_efforts, ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
  for (const model of ["hydrogen", "gemini-4-hydrogen-high", "gemini-4-hydrogen-future"]) {
    const contents = JSON.stringify({ model, custom_models: [model, "team-model"], reasoning_effort: "persistent" });
    fs.writeFileSync(db.SETTINGS_FILE, contents);
    assert.equal(db.readPluginSettings().model, "");
    assert.deepEqual(db.inspectCodexEnvironment().available_models, ["team-model", ...env.available_models]);
    assert.equal(fs.readFileSync(db.SETTINGS_FILE, "utf8"), contents);
    assert.equal(db.savePluginSettings({ profile: "work" }).reasoning_effort, "persistent");
  }
});

test("history reads legacy snapshots without updating stale jobs or cancelling their PIDs", async t => {
  const db = await store(t);
  for (const [i, marker] of [{ worker: "agy", kind: "exec" }, { kind: "agy" }].entries()) {
    const job = { job_id: id(i), session_id: "old", status: "running", pid: 2147483647, ...marker };
    db.writeJobSnapshot(job);
    const file = path.join(db.JOBS_DIR, id(i) + ".json");
    const before = fs.readFileSync(file, "utf8");
    assert.deepEqual(db.readJobPage({ scope: "all" }).jobs.find((row) => row.job_id === id(i)), job);
    db.requestJobCancel(id(i));
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
});
