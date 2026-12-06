import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { recoverRolloutUsage } from "../server/codex-rollout-usage.mjs";

const start = Date.UTC(2026, 6, 1);
const job = { status: "cancelled", kind: "exec", usage: null, session_id: "session-a", started_at: start, finished_at: start + 1000 };
const counters = (input_tokens, cached_input_tokens, output_tokens) => ({ input_tokens, cached_input_tokens, output_tokens });
const partial = (counts) => ({ ...counts, total_tokens: counts.input_tokens + counts.output_tokens, partial: true });
const old = counters(1000, 300, 78);
const current = counters(20, 4, 3);

function row(offset, type, payload) {
  return { timestamp: new Date(start + offset).toISOString(), type, payload };
}
function count(offset, totals, turn_id) {
  return row(offset, "event_msg", { type: "token_count", turn_id, info: { total_token_usage: totals } });
}
function usage(offset, turnId, totals) {
  return row(offset, "token_usage_record", { turn_id: turnId, turn_token_usage: totals });
}
function turn(offset, turnId) {
  return row(offset, "event_msg", { type: "task_started", turn_id: turnId });
}

function fixture(t, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-rollout-usage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nested = path.join(dir, "2026", "06", "30");
  fs.mkdirSync(nested, { recursive: true });
  const file = path.join(nested, "rollout-2026-06-30T23-59-59-session-a.jsonl");
  fs.writeFileSync(file, rows.map(r => typeof r === "string" ? r : JSON.stringify(r)).join("\n"));
  return dir;
}

test("fresh cancelled job recovers cumulative tokens with a zero baseline", t => {
  const dir = fixture(t, [
    turn(0, "fresh"), count(2, counters(2, 0, 1)),
    row(3, "response_item", { text: "文".repeat(70_000) }),
    count(4, current), '{"type":"token_count"',
  ]);
  assert.deepEqual(recoverRolloutUsage(job, dir), partial(current));
});

test("resumed cancelled job subtracts the last pre-start cumulative count", t => {
  const dir = fixture(t, [
    count(-50, counters(50, 20, 1)), count(-1, old),
    count(0, counters(1010, 300, 79)), count(2, counters(1020, 304, 81)),
    count(1001, counters(8000, 1200, 300)),
  ]);
  assert.deepEqual(recoverRolloutUsage({ ...job, kind: "resume" }, dir), partial(current));
});

test("late prior counts and later foreign counts contribute only to their own turns", t => {
  const dir = fixture(t, [
    turn(-20, "prior"), count(-5, counters(100, 40, 10)),
    count(1, counters(130, 50, 15), "prior"),
    turn(2, "current"), count(3, counters(150, 54, 18)),
    count(4, counters(220, 80, 30), "later"), count(5, counters(250, 95, 35)),
  ]);
  for (const turn_id of [undefined, "current"]) {
    assert.deepEqual(recoverRolloutUsage({ ...job, kind: "resume", turn_id }, dir), partial(current));
  }
});

test("per-turn totals take precedence over cumulative counts and exclude other turns", t => {
  const dir = fixture(t, [
    turn(-10, "old"), usage(-9, "old", old), count(-3, old), usage(0, "old", old),
    turn(2, "current"), usage(3, "current", counters(10, 1, 1)), usage(4, "current", current),
    count(5, counters(1030, 308, 83)), turn(6, "next"), usage(7, "next", counters(3, 0, 1)),
  ]);
  for (const turn_id of ["current", undefined]) {
    assert.deepEqual(recoverRolloutUsage({ ...job, kind: "resume", turn_id }, dir), partial(current));
  }
});

test("captured turn ID takes precedence over the rollout clock", t => {
  const dir = fixture(t, [usage(-5, "current", current), usage(2, "unrelated", old)]);
  assert.deepEqual(recoverRolloutUsage({ ...job, status: "failed", turn_id: "current" }, dir), partial(current));
});

test("resumed job without a cumulative baseline or current-turn usage stays unknown", t => {
  const dir = fixture(t, [usage(-2, "old", old), count(2, old)]);
  assert.equal(recoverRolloutUsage({ ...job, status: "interrupted", kind: "resume" }, dir), null);
});

test("missing rollout, wrong session, and malformed records leave usage unknown", t => {
  const dir = fixture(t, ["", '{"type":"token_count"', "null", usage(2, "current", { output_tokens: 2 })]);
  assert.equal(recoverRolloutUsage(job, dir), null);
  assert.equal(recoverRolloutUsage({ ...job, session_id: "other" }, dir), null);
  assert.equal(recoverRolloutUsage(job, path.join(dir, "missing")), null);
});

test("successful or running jobs and already recorded usage are preserved", t => {
  const dir = fixture(t, [usage(2, "current", current)]);
  assert.equal(recoverRolloutUsage({ ...job, usage: old }, dir), old);
  for (const status of ["completed", "running"]) {
    assert.equal(recoverRolloutUsage({ ...job, status }, dir), null);
  }
});
