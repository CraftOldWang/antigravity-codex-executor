import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as zlib from "node:zlib";
import { readSubagentDetail } from "../server/codex-shared.mjs";

const id = "01a2586b-8e7c-7c72-90f7-6500a0d0b60c";
const parentId = "01a2586b-54eb-7102-83c4-20e5f1f84473";
const turnId = "01a2586b-90d2-7bc0-83af-e91431ba0479";
const spawnTime = Date.parse("2026-12-09T01:29:33.000Z");
const prompt = "Review **retry handling**.\nSummarize any failure paths.";
const summary = "**Done.** Checked retry handling.";
const usage = { input_tokens: 683, cached_input_tokens: 512, output_tokens: 75 };

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-subagent-detail-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sessions = path.join(home, "sessions");
  const day = path.join(sessions, "2026", "12", "09");
  fs.mkdirSync(day, { recursive: true });
  return {
    home, sessions, file: path.join(day, `rollout-2026-12-09T09-29-33-${id}.jsonl`),
  };
}

function rollout({ encrypted = false, complete = true } = {}) {
  const row = (offset, type, payload) =>
    JSON.stringify({ timestamp: new Date(spawnTime + offset).toISOString(), type, payload });
  const event = (offset, type, payload = {}) => row(offset, "event_msg", { type, ...payload });
  const response = (offset, type, payload) => row(offset, "response_item", { type, ...payload });
  const item = (offset, type, props) => event(offset, "item_completed", {
    thread_id: id, turn_id: turnId, item: { type, ...props },
  });
  const header = "Message Type: NEW_TASK\nTask name: /root/solver\nSender: /root\nPayload:\n";
  const content = [{ type: "input_text", text: header + (encrypted ? "" : prompt) }];
  if (encrypted) content.push({ type: "encrypted_content", encrypted_content: "ciphertext" });

  return [
    row(0, "session_meta", {
      id, timestamp: new Date(spawnTime).toISOString(), history_mode: "paginated",
      subagent_history_start_ordinal: 7, thread_source: "subagent",
      source: { subagent: { thread_spawn: {
        parent_thread_id: parentId, agent_nickname: "Averroes", agent_path: "/root/solver",
      } } },
    }),
    row(0, "session_meta", { id: parentId, thread_source: "user", agent_nickname: "Parent" }),
    row(0, "turn_context", { model: "parent-model", effort: "high" }),
    response(0, "message", { role: "user", content: [{ type: "input_text", text: "Inherited task." }] }),
    event(0, "item_completed", { thread_id: parentId, item: {
      type: "CommandExecution", id: "parent-command", command: ["node", "parent.mjs"], exit_code: 0,
    } }),
    row(0, "token_usage_record", {
      thread_id: parentId, thread_token_usage: { input_tokens: 9_999, output_tokens: 9_999 },
    }),
    event(0, "task_complete", { last_agent_message: "Inherited answer." }),
    event(100, "thread_settings_applied", {
      thread_id: id, thread_settings: { model: "gpt-6.2-sol", reasoning_effort: "medium" },
    }),
    event(1000, "task_started", { turn_id: turnId, started_at: spawnTime / 1000 + 1 }),
    row(1100, "turn_context", { turn_id: turnId, model: "gpt-6.2-sol", effort: "medium" }),
    row(1200, "inter_agent_communication_metadata", { trigger_turn: true }),
    response(1200, "agent_message", { id: "delegation", author: "/root", recipient: "/root/solver", content }),
    item(1300, "AgentMessage", { id: "message-1", content: [{ type: "Text", text: "Inspecting retries." }],
      phase: "commentary" }),
    response(1400, "custom_tool_call", {
      call_id: "wrapped-call", name: "exec", input: 'text(await tools.exec_command({cmd:"node --test"}))',
    }),
    item(1500, "CommandExecution", { id: "command-1", command: ["node", "--test"], exit_code: 3,
      status: "failed", aggregated_output: "Full command output stays inside the rollout." }),
    response(1600, "custom_tool_call_output", { call_id: "wrapped-call",
      output: [{ type: "input_text", text: "Output:\n{\"exit_code\":3}" }] }),
    item(1800, "FileChange", { id: "patch-1", status: "completed", changes: {
      "src/retry.mjs": { type: "update", unified_diff: "Full diff stays inside the rollout." },
    } }),
    row(2000, "token_usage_record", { thread_id: id, turn_id: turnId, thread_token_usage: {
      input_tokens: 500, cached_input_tokens: 400, output_tokens: 30,
    } }),
    event(2400, "token_count", { info: { total_token_usage: usage } }),
    row(2500, "token_usage_record", { thread_id: id, turn_id: turnId, thread_token_usage: usage }),
    ...(complete ? [
      response(3500, "message", { role: "assistant", phase: "final",
        content: [{ type: "output_text", text: summary }] }),
      event(4000, "task_complete", { turn_id: turnId, completed_at: spawnTime / 1000 + 4,
        duration_ms: 3000, last_agent_message: summary }),
    ] : []),
  ].join("\n");
}

test("child detail uses delegated context, execution records, final reply and child token totals", async (t) => {
  const { file, sessions } = fixture(t);
  fs.writeFileSync(file, rollout());
  const detail = await readSubagentDetail(id, sessions);
  assert.equal(detail.id, id);
  assert.equal(detail.status, "completed");
  assert.equal(detail.model, "gpt-6.2-sol");
  assert.equal(detail.reasoning_effort, "medium");
  assert.equal(detail.nickname, "Averroes");
  assert.equal(detail.agent_path, "/root/solver");
  assert.equal(detail.started_at, spawnTime);
  assert.equal(detail.finished_at, spawnTime + 4000);
  assert.equal(detail.elapsed_seconds, 3);
  assert.equal(detail.prompt, prompt);
  assert.equal(detail.summary, summary);
  assert.deepEqual(detail.usage, usage);
  const commands = detail.events.filter((event) => event.type === "command_execution");
  assert.deepEqual(commands.map(({ command, exit_code }) => ({ command, exit_code })), [
    { command: "node --test", exit_code: 3 },
  ]);
  assert.ok(detail.events.some((event) => event.type === "file_change" && event.changes.includes("src/retry.mjs")));
  assert.ok(detail.events.some((event) => event.type === "agent_message" && event.text === "Inspecting retries."));
  assert.doesNotMatch(JSON.stringify(detail.events), /Inherited|Full command output|Full diff/);
});

test("child detail handles encrypted prompts and an incomplete line in a running rollout", async (t) => {
  const { file, sessions } = fixture(t);
  fs.writeFileSync(file, rollout({ encrypted: true, complete: false }) + '\n{"type":');
  const detail = await readSubagentDetail(id, sessions);
  assert.equal(detail.status, "running");
  assert.equal(detail.finished_at, null);
  assert.ok(!detail.summary);
  assert.ok(!detail.prompt);
  assert.equal(detail.prompt_encrypted, true);
  assert.doesNotMatch(JSON.stringify(detail), /ciphertext|Inherited task/);
});

test("invalid child IDs are rejected before any session lookup", async (t) => {
  const scans = t.mock.method(fs, "readdirSync");
  for (const invalid of [null, "", "../sessions", "../../" + id, id + ".jsonl", id + "\n", "not-a-uuid"]) {
    await assert.rejects(async () => readSubagentDetail(invalid), /invalid/i);
  }
  assert.equal(scans.mock.callCount(), 0);
});

test("legacy child commands pair with their results and apply_patch shows the affected paths", async (t) => {
  const { file, sessions } = fixture(t);
  const response = (type, props) => ({ type: "response_item", payload: { type, ...props } });
  const call = (name, call_id, arguments_) => response("function_call", {
    name, call_id, arguments: JSON.stringify(arguments_),
  });
  const result = (call_id, output) => response("function_call_output", { call_id, output });
  fs.writeFileSync(file, [
    { type: "session_meta", payload: { id, model: "gpt-6.2-sol" } },
    response("message", { role: "user", content: [{ type: "input_text", text: prompt }] }),
    call("exec_command", "exec", { cmd: "node lint.mjs" }),
    call("shell_command", "shell", { command: "node smoke.mjs" }),
    result("shell", "Process exited with code 9\nOutput:\nSmoke test failed."),
    result("exec", '{"metadata":{"exit_code":0}}'),
    response("custom_tool_call", { call_id: "patch", name: "apply_patch",
      input: "*** Begin Patch\n*** Update File: lint.mjs\n*** End Patch" }),
    response("custom_tool_call_output", { call_id: "patch", output: "Success." }),
    { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: usage } } },
  ].map((record) => JSON.stringify(record)).join("\n"));
  const detail = await readSubagentDetail(id, sessions);
  assert.equal(detail.prompt, prompt);
  assert.deepEqual(detail.usage, usage);
  assert.deepEqual(detail.events, [
    { type: "command_execution", command: "node lint.mjs", exit_code: 0 },
    { type: "command_execution", command: "node smoke.mjs", exit_code: 9 },
    { type: "file_change", changes: ["lint.mjs"] },
  ]);
});

test("large child rollouts return a bounded timeline with the most recent events", async (t) => {
  const { file, sessions } = fixture(t);
  const commands = Array.from({ length: 250 }, (_, i) => JSON.stringify({
    type: "event_msg", payload: { type: "item_completed", thread_id: id,
      item: { type: "CommandExecution", id: `command-${i}`, command: ["node", `task-${i}.mjs`], exit_code: 0 },
    },
  }));
  fs.writeFileSync(file, rollout({ complete: false }) + "\n" + commands.join("\n"));
  const { events } = await readSubagentDetail(id, sessions);
  assert.ok(events.length > 0 && events.length <= 100);
  assert.equal(events.at(-1).command, "node task-249.mjs");
  assert.ok(events.every((event) => event.command !== "node task-0.mjs"));
});

test("repeated detail reads reuse an unchanged rollout and detect appends", async (t) => {
  const { file, sessions } = fixture(t);
  fs.writeFileSync(file, rollout({ complete: false }));
  const first = await readSubagentDetail(id, sessions);
  const opens = t.mock.method(fs, "openSync");
  const scans = t.mock.method(fs, "readdirSync");
  const second = await readSubagentDetail(id, sessions);
  assert.deepEqual(second.events, first.events);
  assert.equal(opens.mock.callCount(), 0);
  assert.equal(scans.mock.callCount(), 0);
  fs.appendFileSync(file, "\n" + JSON.stringify({
    timestamp: new Date(spawnTime + 5000).toISOString(),
    type: "event_msg",
    payload: { type: "task_complete", turn_id: turnId, last_agent_message: summary },
  }));
  assert.equal((await readSubagentDetail(id, sessions)).summary, summary);
});

test("archived child detail reads Zstandard JSONL or reports an archived rollout", async (t) => {
  const { file, sessions } = fixture(t);
  const canDecompress = typeof zlib.zstdDecompressSync === "function";
  const data = canDecompress ? zlib.zstdCompressSync(rollout()) : Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  fs.writeFileSync(file + ".zst", data);
  const detail = await readSubagentDetail(id, sessions);
  assert.equal(detail.id, id);
  if (canDecompress) {
    assert.equal(detail.prompt, prompt);
    assert.equal(detail.summary, summary);
    assert.deepEqual(detail.usage, usage);
  } else {
    assert.equal(detail.archived, true);
  }
});

async function loadSidecarRoutes(home) {
  const project = fileURLToPath(new URL("../", import.meta.url));
  const panelDir = path.join(home, "sidecars", "panel");
  const sdkDir = path.join(panelDir, "node_modules", "sidecar_sdk");
  fs.mkdirSync(sdkDir, { recursive: true });
  fs.cpSync(path.join(project, "server"), path.join(home, "server"), { recursive: true });
  const main = path.join(panelDir, "main.mjs");
  fs.copyFileSync(path.join(project, "sidecars", "panel", "main.mjs"), main);
  fs.writeFileSync(path.join(sdkDir, "package.json"), '{"type":"module","exports":"./stub.mjs"}');
  const stub = path.join(sdkDir, "stub.mjs");
  fs.writeFileSync(stub, `
    export const routes = new Map();
    export class Response {}
    export class SidecarApp {
      page() {}
      api(path, handler, method) { routes.set(path, { handler, method }); }
      run() {}
    }
  `);
  const previousHome = process.env.CODEX_HOME;
  const previousDataDir = process.env.CODEX_EXECUTOR_DATA_DIR;
  process.env.CODEX_HOME = home;
  process.env.CODEX_EXECUTOR_DATA_DIR = path.join(home, "data");
  try {
    await import(pathToFileURL(main).href);
  } finally {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    if (previousDataDir === undefined) delete process.env.CODEX_EXECUTOR_DATA_DIR;
    else process.env.CODEX_EXECUTOR_DATA_DIR = previousDataDir;
  }
  const { routes } = await import(pathToFileURL(stub).href);
  return routes;
}

test("sidecar registers GET child detail and reports errors for invalid, missing and root sessions", async (t) => {
  const { home, file } = fixture(t);
  fs.writeFileSync(file, rollout());
  fs.writeFileSync(file.replace(id, parentId), JSON.stringify({
    type: "session_meta", payload: { id: parentId, thread_source: "user" },
  }));
  const routes = await loadSidecarRoutes(home);
  const route = routes.get("/api/subagent");
  assert.equal(route?.method, "GET");
  const reply = await route.handler({ id });
  assert.equal(reply.ok, true);
  assert.equal(reply.detail.id, id);
  assert.equal(reply.detail.summary, summary);
  for (const data of [{}, { id: "./" + id }, { id: parentId }, { id: "8ba2720c-3d52-4d1c-8e58-89a80cebe8e9" }]) {
    const error = await route.handler(data);
    assert.equal(error.ok, false);
    assert.equal(typeof error.error, "string");
    assert.ok(error.error.length > 0);
  }
});

test("sidecar settings API persists subagent defaults and validates updates", async (t) => {
  const { home } = fixture(t);
  const routes = await loadSidecarRoutes(home);
  const { handler: save, method } = routes.get("/api/settings");
  const { handler: state } = routes.get("/api/state");
  assert.equal(method, "GET");
  const chosen = { subagent_model: "team/model", subagent_reasoning_effort: "turbo" };
  const saved = save(chosen);
  assert.equal(saved.ok, true);
  assert.equal(saved.settings.subagent_model, chosen.subagent_model);
  assert.equal(saved.settings.subagent_reasoning_effort, chosen.subagent_reasoning_effort);
  assert.match(save({ subagent_model: "hydrogen", subagent_reasoning_effort: "high" }).error, /Invalid subagent_model/);
  assert.match(save({ subagent_reasoning_effort: "turbo\n" }).error, /Invalid subagent_reasoning_effort/);
  assert.deepEqual(state({}).settings, saved.settings);
  const stored = JSON.parse(fs.readFileSync(path.join(home, "data", "settings.json"), "utf8"));
  assert.deepEqual(stored, saved.settings);
  const cleared = save({ subagent_model: "", subagent_reasoning_effort: "" });
  assert.equal(cleared.settings.subagent_model, "");
  assert.equal(cleared.settings.subagent_reasoning_effort, "");
});
