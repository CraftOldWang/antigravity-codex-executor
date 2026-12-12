import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createSubagentRolloutReader, updateCollabSubagents } from "../server/codex-shared.mjs";

const startedAt = new Date(2026, 11, 9, 9, 29).getTime();
const sessionId = "01a2586b-54eb-7102-83c4-20e5f1f84473";
const turnId = "01a2586b-66f2-7a43-93e1-10f2bdb50ef8";
const childId = "01a2586b-8e7c-7c72-90f7-6500a0d0b60c";

function row(offset, type, payload) {
  return JSON.stringify({ timestamp: new Date(startedAt + offset).toISOString(), type, payload }) + "\n";
}

function turn(offset, id = turnId) {
  return row(offset, "event_msg", { type: "task_started", turn_id: id, root_turn_id: id });
}

function activity(offset, kind, overrides = {}) {
  const { turn_id = turnId, thread_id = sessionId, ...item } = overrides;
  return row(offset, "event_msg", {
    type: "item_completed", thread_id, turn_id,
    started_at_ms: startedAt + offset - 10,
    completed_at_ms: startedAt + offset,
    item: {
      type: "SubAgentActivity", id: `call_${offset}`, kind, agent_thread_id: childId,
      agent_path: "/root/solver", model: null, reasoning_effort: null, ...item,
    },
  });
}

function fixture(t, content = "", options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-subagents-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const day = path.join(dir, "2026", "12", "09");
  fs.mkdirSync(day, { recursive: true });
  const fileFor = (id) => path.join(day, `rollout-2026-12-09T09-29-21-${id}.jsonl`);
  const file = fileFor(sessionId);
  fs.writeFileSync(file, content);
  const job = { kind: "exec", session_id: sessionId, started_at: startedAt, subagents: [], ...options };
  return { file, fileFor, job, reader: createSubagentRolloutReader(job, dir) };
}

test("reads 0.167.2 activity transitions from event_msg item_completed records", (t) => {
  const { file, job, reader } = fixture(t,
    turn(0) + activity(1, "started", { model: "gpt-6.2-astra" }) +
    activity(2, "interacted") + activity(3, "started", { agent_thread_id: "other", agent_path: "/root/other" }));
  assert.equal(reader.refresh(), true);
  assert.equal(job.turn_id, turnId);
  assert.deepEqual(job.subagents, [
    { id: childId, status: "started", model: "gpt-6.2-astra", agent_path: "/root/solver" },
    { id: "other", status: "started", agent_path: "/root/other" },
  ]);
  fs.appendFileSync(file, activity(4, "completed") + activity(5, "failed", { agent_thread_id: "other", agent_path: null }) +
    activity(6, "interacted").trimEnd());
  assert.equal(reader.refresh({ final: true }), true);
  assert.deepEqual(job.subagents, [
    { id: childId, status: "completed", model: "gpt-6.2-astra", agent_path: "/root/solver" },
    { id: "other", status: "failed", agent_path: "/root/other" },
  ]);
});

test("reads only appended bytes, skips unchanged files and preserves partial UTF-8 lines", (t) => {
  const head = turn(0);
  const { file, job, reader } = fixture(t, head);
  const reads = t.mock.method(fs, "readSync");
  const opens = t.mock.method(fs, "openSync");
  const scans = t.mock.method(fs, "readdirSync");
  assert.equal(reader.refresh(), false);
  assert.deepEqual(reads.mock.calls.map(({ arguments: args }) => args.slice(3)), [[Buffer.byteLength(head), 0]]);
  reads.mock.resetCalls();
  opens.mock.resetCalls();
  scans.mock.resetCalls();
  assert.equal(reader.refresh(), false);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(opens.mock.callCount(), 0);
  assert.equal(scans.mock.callCount(), 0);

  const line = Buffer.from(activity(1, "started", { agent_path: "/root/分析" }));
  const split = line.indexOf(Buffer.from("分")) + 1;
  fs.appendFileSync(file, line.subarray(0, split));
  assert.equal(reader.refresh(), false);
  assert.equal(job.subagents.length, 0);
  fs.appendFileSync(file, line.subarray(split));
  assert.equal(reader.refresh(), true);
  assert.equal(job.subagents[0].agent_path, "/root/分析");
  assert.deepEqual(reads.mock.calls.map(({ arguments: args }) => args.slice(3)), [
    [split, Buffer.byteLength(head)],
    [line.length - split, Buffer.byteLength(head) + split],
  ]);
});

test("explicit resumes start reading at the pre-spawn byte offset and reject foreign turns", (t) => {
  const history = turn(-100, "prior") + activity(-50, "started", { turn_id: "prior", agent_thread_id: "old" });
  const { file, job, reader } = fixture(t, history, { kind: "resume" });
  const reads = t.mock.method(fs, "readSync");
  const appended = [
    activity(1, "completed", { turn_id: "prior", agent_thread_id: "old" }),
    turn(2),
    activity(3, "started"),
    activity(4, "completed", { turn_id: "prior" }),
    activity(5, "started", { thread_id: "other-parent", agent_thread_id: "foreign" }),
    turn(6, "next"),
    activity(7, "started", { turn_id: "next", agent_thread_id: "future" }),
  ].join("");
  fs.appendFileSync(file, appended);
  assert.equal(reader.refresh(), true);
  assert.equal(job.turn_id, turnId);
  assert.deepEqual(job.subagents, [{ id: childId, status: "started", agent_path: "/root/solver" }]);
  assert.deepEqual(reads.mock.calls.map(({ arguments: args }) => args.slice(3)), [
    [Buffer.byteLength(appended), Buffer.byteLength(history)],
  ]);
});

test("resume --last can resolve the rollout after start and filter historical and late events", (t) => {
  const { job, reader } = fixture(t, [
    turn(-100, "prior"),
    activity(-50, "started", { turn_id: "prior", agent_thread_id: "old" }),
    activity(1, "completed", { turn_id: "prior", agent_thread_id: "old" }),
    turn(2),
    activity(3, "started"),
  ].join(""), { kind: "resume", session_id: null });
  assert.equal(reader.refresh(), false);
  job.session_id = sessionId;
  assert.equal(reader.refresh(), true);
  assert.deepEqual(job.subagents.map(({ id }) => id), [childId]);
});

test("child metadata is read once from a bounded prefix and merged with legacy stdout by child ID", (t) => {
  const { file, fileFor, job, reader } = fixture(t, turn(0) + activity(1, "started"));
  const childFile = fileFor(childId);
  fs.writeFileSync(childFile,
    row(1, "session_meta", {
      source: { subagent: { thread_spawn: { agent_nickname: "Averroes", agent_path: "/root/solver" } } },
      base_instructions: "x".repeat(28_000),
    }) + row(2, "turn_context", { model: "gpt-6.2-sol" }) +
    row(3, "response_item", { text: "x".repeat(40_000) }));
  const reads = t.mock.method(fs, "readSync");
  updateCollabSubagents(job.subagents, {
    tool: "spawn_agent", receiver_thread_ids: [childId], agents_states: { [childId]: { status: "running" } },
  });
  assert.equal(reader.refresh(), true);
  assert.deepEqual(job.subagents, [
    { id: childId, nickname: "Averroes", agent_path: "/root/solver", model: "gpt-6.2-sol", status: "running" },
  ]);
  assert.deepEqual(reads.mock.calls.map(({ arguments: args }) => args.slice(3)), [
    [fs.statSync(file).size, 0], [32 * 1024, 0],
  ]);
  reads.mock.resetCalls();
  updateCollabSubagents(job.subagents, {
    tool: "wait", agents_states: { [childId]: { status: "errored" } },
  });
  fs.writeFileSync(childFile, row(3, "session_meta", { agent_nickname: "Changed", model: "gpt-6.2-astra" }));
  fs.appendFileSync(file, activity(4, "completed"));
  assert.equal(reader.refresh({ final: true }), false);
  assert.deepEqual(job.subagents, [
    { id: childId, nickname: "Averroes", agent_path: "/root/solver", model: "gpt-6.2-sol", status: "errored" },
  ]);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(reader.refresh(), false);
  assert.equal(reads.mock.callCount(), 1);
});
