import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const serverPath = fileURLToPath(new URL("../server/codex-mcp-server.mjs", import.meta.url));
const fakeCodex = `
  import fs from "node:fs";
  const argv = process.argv.slice(2);
  if (argv[0] === "--version") {
    console.log("codex-cli 0.167.2");
  } else {
    const prompt = fs.readFileSync(0, "utf8");
    const output = argv[argv.indexOf("-o") + 1];
    fs.writeFileSync(output, JSON.stringify({ argv, prompt }));
    console.log(JSON.stringify({ type: "thread.started", thread_id: "mock-session" }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 3, output_tokens: 2 } }));
  }
`;

function startMcp(t, fakeCli = fakeCodex, mockAgy = false) {
  const tempRoot = path.resolve(os.tmpdir());
  const cwd = fs.mkdtempSync(path.join(tempRoot, "codex-executor-test-"));
  assert.equal(path.dirname(cwd), tempRoot);
  const cliPath = path.join(cwd, "codex.mjs");
  const dataDir = path.join(cwd, "data");
  const settingsPath = path.join(dataDir, "settings.json");
  fs.writeFileSync(cliPath, fakeCli);
  const serverArgs = [serverPath];
  if (mockAgy) {
    const preload = path.join(cwd, "mock-agy.cjs");
    fs.writeFileSync(preload, `
      const cp = require("node:child_process");
      const spawn = cp.spawn;
      cp.spawn = (command, argv, options) => {
        if (command !== "wsl.exe" && command !== "mock-agy") return spawn(command, argv, options);
        return spawn(process.execPath, [process.env.CODEX_BIN, ...argv], options);
      };
      require("node:module").syncBuiltinESMExports();
    `);
    serverArgs.unshift("--require", preload);
  }
  const server = spawn(process.execPath, serverArgs, {
    cwd,
    env: {
      ...process.env,
      CODEX_BIN: cliPath,
      AGY_BIN: "mock-agy",
      AGY_WSL_BIN: "/test/agy",
      AGY_WSL_DISTRO: "test-distro",
      CODEX_EXECUTOR_DATA_DIR: dataDir,
      CODEX_HOME: path.join(cwd, "codex-home"),
    },
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const closed = once(server, "close");
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  let id = 0;
  t.after(async () => {
    server.stdin.end();
    await closed;
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  async function request(method, params) {
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const line = await lines.next();
    assert.equal(line.done, false, "MCP server returned a response");
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    assert.equal(response.error, undefined);
    return response.result;
  }

  async function call(name, args) {
    const result = await request("tools/call", { name, arguments: args });
    return { ...result, payload: JSON.parse(result.content[0].text) };
  }

  function readSnapshot(jobId) {
    return JSON.parse(fs.readFileSync(path.join(dataDir, "jobs", `${jobId}.json`), "utf8"));
  }

  async function run(args) {
    const result = await call("codex", { cwd, skip_git_repo_check: true, ...args });
    const job = result.payload;
    assert.equal(job.status, "completed", JSON.stringify(job));
    const snapshot = readSnapshot(job.job_id);
    return { job, snapshot, ...JSON.parse(job.summary) };
  }

  return { call, request, run, settingsPath, cwd, readSnapshot };
}

function configOverrides(argv) {
  return argv.flatMap((arg, index) => arg === "-c" ? [argv[index + 1]] : []);
}

test("MCP schemas and settings round-trip", { timeout: 20_000 }, async (t) => {
  const { call, request, run, settingsPath } = startMcp(t);
  const { tools } = await request("tools/list");
  assert.deepEqual(tools.map(({ name }) => name), ["codex", "codex_job", "codex_info"]);
  const codex = tools.find(({ name }) => name === "codex").inputSchema;
  const info = tools.find(({ name }) => name === "codex_info").inputSchema;
  assert.match(codex.properties.model.description, /gpt-6\.2-astra/);
  assert.match(codex.properties.model.description, /gpt-6\.2-sol/);
  assert.equal(codex.properties.auto_review.type, "boolean");
  assert.equal(info.properties.set_defaults.properties.auto_review.type, "boolean");
  assert.equal((await call("codex_info", {})).payload.effective_defaults.auto_review, false);

  const setDefaults = async (set_defaults) => (await call("codex_info", { set_defaults })).payload;
  const extra_config = 'approvals_reviewer="user"\napproval_policy="never"\nsandbox_mode="workspace-write"';
  const enabled = await setDefaults({ auto_review: true, extra_config, model: "test-model", reasoning_effort: "high" });
  assert.equal(enabled.updated, true);
  assert.equal(enabled.effective_defaults.auto_review, true);
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, "utf8")).auto_review, true);
  assert.equal((await call("codex_info", {})).payload.effective_defaults.auto_review, true);

  const inherited = await run({ prompt: "Inherit the panel setting" });
  assert.equal(inherited.snapshot.auto_review, true);
  assert.equal(inherited.snapshot.effective_config.model, "test-model");
  assert.equal(inherited.snapshot.effective_config.reasoning_effort, "high");
  assert.equal(inherited.job.session_id, "mock-session");
  assert.equal(inherited.snapshot.usage.total_tokens, 5);
  assert.deepEqual(configOverrides(inherited.argv).slice(-2), [
    'approvals_reviewer="auto_review"',
    'approval_policy="on-request"',
  ]);
  assert.equal((await run({ prompt: "Override the panel setting", auto_review: false })).snapshot.auto_review, false);
  assert.equal((await setDefaults({ sandbox: "read-only" })).effective_defaults.auto_review, false);
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, "utf8")).auto_review, true);
  const readOnly = await run({ prompt: "Inherit the read-only sandbox" });
  assert.equal(readOnly.argv[readOnly.argv.indexOf("-s") + 1], "read-only");
  assert.equal(readOnly.snapshot.auto_review, false);

  const invalid = await call("codex_info", { set_defaults: { auto_review: "false" } });
  assert.equal(invalid.isError, true);
  assert.match(invalid.payload.error, /auto_review must be a boolean/);
  assert.equal((await setDefaults({ auto_review: false, sandbox: "workspace-write" })).effective_defaults.auto_review, false);
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, "utf8")).auto_review, false);
  assert.equal((await run({ prompt: "Override a disabled default", auto_review: true })).snapshot.auto_review, true);

  fs.writeFileSync(settingsPath, JSON.stringify({ sandbox: "workspace-write" }));
  assert.equal((await call("codex_info", {})).payload.effective_defaults.auto_review, false);
  fs.writeFileSync(settingsPath, JSON.stringify({ auto_review: "true", sandbox: "workspace-write" }));
  assert.equal((await call("codex_info", {})).payload.effective_defaults.auto_review, false);
});

test("CLI arguments and job snapshots", { timeout: 20_000 }, async (t) => {
  const { call, run } = startMcp(t);
  const modes = [
    ["exec", { prompt: "Start a job" }],
    ["resume", { session_id: "last", prompt: "Continue the job" }],
    ["review", { mode: "review", review_target: "base:main" }],
  ];
  for (const [kind, options] of modes) {
    for (const sandbox of ["read-only", "workspace-write", "danger-full-access"]) {
      for (const auto_review of [false, true]) {
        await t.test(`${kind} / ${sandbox} / auto_review=${auto_review}`, async () => {
          const { argv, prompt, snapshot } = await run({ ...options, sandbox, auto_review, worktree: true });
          const enabled = auto_review && sandbox === "workspace-write" && kind !== "review";
          assert.equal(argv[0], "exec");
          assert.deepEqual(argv.slice(3, 5), ["-s", sandbox]);
          assert.equal(argv.includes("--approve-for-me"), false);
          assert.equal(argv.includes("--dangerously-bypass-approvals-and-sandbox"), false);
          assert.equal(argv.includes("--worktree"), kind === "exec");
          const overrides = configOverrides(argv);
          assert.deepEqual(overrides, enabled
            ? ['approvals_reviewer="auto_review"', 'approval_policy="on-request"']
            : ['approvals_reviewer="user"']);
          if (kind === "resume") {
            assert.equal(argv[5], "resume");
            assert.equal(argv.includes("--last"), true);
          } else if (kind === "review") {
            assert.deepEqual(argv.slice(5, 8), ["review", "--base", "main"]);
          }
          assert.equal(prompt, options.prompt ?? "");
          assert.equal(snapshot.kind, kind);
          assert.equal(snapshot.effective_config.sandbox, sandbox);
          assert.equal(snapshot.effective_config.auto_review, enabled);
          assert.equal(snapshot.auto_review, enabled);
        });
      }
    }
  }

  const invalid = await call("codex", { cwd: process.cwd(), prompt: "Invalid", auto_review: "true" });
  assert.equal(invalid.isError, true);
  assert.match(invalid.payload.error, /auto_review must be a boolean/);

  const target = await run({
    mode: "review",
    review_target: "commit:abcdef",
    prompt: "Focus on tests",
    sandbox: "workspace-write",
    worktree: true,
    auto_review: true,
  });
  assert.deepEqual(target.argv.slice(3, 5), ["-s", "read-only"]);
  assert.equal(target.argv.includes("review"), false);
  assert.equal(target.argv.includes("--worktree"), false);
  assert.deepEqual(configOverrides(target.argv), ['approvals_reviewer="user"']);
  assert.match(target.prompt, /Inspect commit 'abcdef'/);
  assert.match(target.prompt, /Focus on tests/);
  assert.equal(target.snapshot.effective_config.sandbox, "read-only");
  assert.equal(target.snapshot.auto_review, false);

  const defaultReview = await run({ mode: "review" });
  assert.deepEqual(defaultReview.argv.slice(5, 7), ["review", "--uncommitted"]);
  const promptedReview = await run({ mode: "review", prompt: "Check cleanup", sandbox: "read-only" });
  assert.equal(promptedReview.argv[5], "review");
  assert.equal(promptedReview.prompt, "Check cleanup");
  const resume = await run({ session_id: "mock-session", prompt: "Continue by session ID" });
  assert.deepEqual(resume.argv.slice(-2), ["mock-session", "-"]);
});

async function waitForSnapshot(readSnapshot, jobId, matches) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const snapshot = readSnapshot(jobId);
    if (matches(snapshot)) return snapshot;
    await delay(25);
  }
  assert.fail(`Timed out waiting for snapshot ${jobId}`);
}

test("spawn and wait events persist distinct child statuses while running and after exit", { timeout: 20_000 }, async (t) => {
  const { call, cwd, readSnapshot } = startMcp(t, `
    import fs from "node:fs";
    import { setTimeout as delay } from "node:timers/promises";
    const emit = (type, item) => console.log(JSON.stringify({ type, item: { type: "collab_tool_call", ...item } }));
    emit("item.started", { tool: "spawn_agent", receiver_thread_ids: ["child-a"] });
    emit("item.completed", { tool: "spawn_agent", receiver_thread_ids: ["child-a", "child-b"], status: "completed" });
    emit("item.started", { tool: "wait", agents_states: { "child-a": { status: "running" } } });
    while (!fs.existsSync("finish")) await delay(25);
    emit("item.completed", { tool: "wait", agents_states: {
      "child-a": { status: "completed", message: "work done" },
      "child-b": { status: "errored" },
      "old-child": { status: "completed" }
    } });
  `);
  const { payload: job } = await call("codex", { cwd, prompt: "spawn", sandbox: "read-only", wait_seconds: 0 });
  const running = await waitForSnapshot(readSnapshot, job.job_id, (s) => s.subagents?.length === 2);
  assert.equal(running.status, "running");
  assert.deepEqual(running.subagents, [{ id: "child-a", status: "running" }, { id: "child-b", status: "spawned" }]);
  fs.writeFileSync(path.join(cwd, "finish"), "");
  const { payload: completed } = await call("codex_job", { action: "wait", job_id: job.job_id, detail: "full" });
  assert.equal(completed.status, "completed");
  assert.deepEqual(completed.subagents, [{ id: "child-a", status: "completed" }, { id: "child-b", status: "errored" }]);
  assert.deepEqual(readSnapshot(job.job_id).subagents, completed.subagents);
});

test("MCP cancellation and failed exit persist recovered turn usage", { timeout: 20_000 }, async (t) => {
  const { call, cwd, readSnapshot } = startMcp(t, `
    import fs from "node:fs";
    import path from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    const mode = fs.readFileSync(0, "utf8");
    const session = "session-" + mode;
    const dir = path.join(process.env.CODEX_HOME, "sessions", "2026", "06", "11");
    fs.mkdirSync(dir, { recursive: true });
    const timestamp = new Date().toISOString();
    const record = (id, tokens) => JSON.stringify({ timestamp, type: "token_usage_record", payload: {
      turn_id: id, turn_token_usage: { input_tokens: tokens, cached_input_tokens: 2, output_tokens: 3 }
    } });
    fs.writeFileSync(path.join(dir, "rollout-2026-06-11T12-34-56-" + session + ".jsonl"),
      [record("current", 9), record("other", 500)].join("\\n"));
    console.log(JSON.stringify({ type: "thread.started", thread_id: session }));
    console.log(JSON.stringify({ type: "turn.started", turn_id: "current" }));
    if (mode === "fail") process.exitCode = 1;
    else await delay(15_000);
  `);
  for (const action of ["cancel", "fail"]) {
    const { payload: job } = await call("codex", {
      cwd, prompt: action, sandbox: "read-only", subagent_policy: "off", wait_seconds: action === "cancel" ? 0 : -1,
    });
    if (action === "cancel") await waitForSnapshot(readSnapshot, job.job_id, (s) => s.turn_id === "current");
    const { payload: finished } = await call("codex_job", {
      action: action === "cancel" ? "cancel" : "status", job_id: job.job_id, detail: "full",
    });
    const snapshot = await waitForSnapshot(readSnapshot, job.job_id, (s) => s.exit_code != null);
    assert.equal(snapshot.status, action === "cancel" ? "cancelled" : "failed");
    assert.ok(snapshot.finished_at >= snapshot.started_at);
    assert.equal(snapshot.turn_id, "current");
    assert.equal(snapshot.usage?.input_tokens, 9);
    assert.equal(snapshot.usage?.cached_input_tokens, 2);
    assert.equal(snapshot.usage?.output_tokens, 3);
    assert.deepEqual(finished.usage, snapshot.usage);
  }
});

test("Hydrogen routing, sandbox flags, worker affinity and cumulative usage", async (t) => {
  const fakeWorker = `
    import fs from "node:fs";
    const argv = process.argv.slice(2);
    if (argv.includes("--sandbox")) {
      const count = Number(JSON.parse(fs.readFileSync(0, "utf8")).message.content);
      console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS",
        conversation_id: "hydrogen-session", response: JSON.stringify({ argv }),
        usage: { input_tokens: count, output_tokens: 2, thinking_tokens: 100 - count }
      } }));
    } else { ${fakeCodex.replace('import fs from "node:fs";', '')} }
  `;
  const { call, run, cwd } = startMcp(t, fakeWorker, true);
  const session_id = "hydrogen-session";
  const info = await call("codex_info", { include: ["models"], set_defaults: { reasoning_effort: "low" } });
  assert.ok(info.payload.models.available.includes("hydrogen"));
  for (const [model, requested, effort] of [
    ["hydrogen", undefined, "xhigh"], ["hydrogen", "minimal", "xhigh"],
    ...["low", "medium", "high", "xhigh"].flatMap((tier) =>
      [["hydrogen", tier, tier], [`gemini-4-hydrogen-${tier}`, undefined, tier]]),
    ["gemini-4-hydrogen-low", "high", "high"],
  ]) {
    const { argv, snapshot } = await run({ model, reasoning_effort: requested, prompt: "10" });
    const prefix = process.platform === "win32"
      ? ["--distribution", "test-distro", "--cd", cwd, "--exec", "/test/agy"] : [];
    assert.deepEqual(argv, [...prefix, "--sandbox", "--mode", "accept-edits", "--input-format", "stream-json",
      "--output-format", "stream-json", "--model", `gemini-4-hydrogen-${effort}`, "--effort", effort]);
    assert.equal(snapshot.worker, "agy");
  }
  for (const count of [20, 30]) {
    const { argv, snapshot } = await run({ session_id, sandbox: "read-only", prompt: String(count) });
    assert.equal(argv[argv.indexOf("--mode") + 1], "plan");
    assert.deepEqual(argv.slice(-2), ["--conversation", session_id]);
    assert.equal(argv.includes("--dangerously-skip-permissions"), false);
    assert.deepEqual(snapshot.usage, { input_tokens: 10, output_tokens: 0, cached_input_tokens: 0,
      reasoning_output_tokens: 0, total_tokens: 10 });
  }
  await run({ model: "gpt-6.2-sol", prompt: "codex" });
  await call("codex_info", { set_defaults: { model: "hydrogen" } });
  assert.equal((await run({ prompt: "10" })).snapshot.worker, "agy");
  assert.equal((await run({ session_id: "mock-session", prompt: "resume" })).snapshot.worker, "codex");
  for (const [args, message] of [
    [{ session_id, model: "gpt-6.2-astra" }, /belongs to the agy worker/],
    [{ session_id: "mock-session", model: "hydrogen" }, /belongs to the codex worker/],
    [{ sandbox: "danger-full-access" }, /Hydrogen.*danger-full-access/],
    [{ mode: "review" }, /Codex-only.*exec.*read-only/],
    ...["claude-opus", "gemini-3.8-flash-high", "gpt-oss-120b", "gemini-4-hydrogen-max"]
      .map((model) => [{ model }, /Only Hydrogen/]),
  ]) {
    const result = await call("codex", { cwd, prompt: "10", ...args });
    assert.equal(result.isError, true);
    assert.match(result.payload.error, message);
  }
});
