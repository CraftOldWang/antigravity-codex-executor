import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { promisify } from "node:util";

const serverPath = fileURLToPath(new URL("../server/codex-mcp-server.mjs", import.meta.url));
const controlUrl = new URL("../server/codex-job-control.mjs", import.meta.url).href;
const fakeCodex = fs.readFileSync(new URL("fixtures/mock-codex.txt", import.meta.url), "utf8");

function startMcp(t, fakeCli = fakeCodex, scenario = "default") {
  const tempRoot = path.resolve(os.tmpdir());
  const cwd = fs.mkdtempSync(path.join(tempRoot, "codex-executor-test-"));
  assert.equal(path.dirname(cwd), tempRoot);
  const cliPath = path.join(cwd, "codex.mjs");
  const dataDir = path.join(cwd, "data");
  const settingsPath = path.join(dataDir, "settings.json");
  const mockLog = path.join(cwd, "app-server.jsonl");
  const env = {
    ...process.env,
    CODEX_BIN: cliPath,
    CODEX_EXECUTOR_DATA_DIR: dataDir,
    CODEX_HOME: path.join(cwd, "codex-home"),
    CODEX_EXECUTOR_MOCK_LOG: mockLog,
    CODEX_EXECUTOR_MOCK_SCENARIO: scenario,
  };
  fs.writeFileSync(cliPath, fakeCli);
  const server = spawn(process.execPath, [serverPath], {
    cwd, env,
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const closed = once(server, "close");
  const pending = new Map();
  createInterface({ input: server.stdout }).on("line", (line) => {
    const response = JSON.parse(line);
    if (response.id === undefined) return;
    const request = pending.get(response.id);
    pending.delete(response.id);
    if (response.error) request.reject(new Error(JSON.stringify(response.error)));
    else request.resolve(response.result);
  });
  server.on("close", () => {
    for (const { reject } of pending.values()) reject(new Error("MCP server exited before responding"));
    pending.clear();
  });
  let id = 0;
  t.after(async () => {
    server.stdin.end();
    await closed;
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  function request(method, params) {
    const requestId = ++id;
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
    });
  }

  async function call(name, args) {
    const result = await request("tools/call", { name, arguments: args });
    return { ...result, payload: JSON.parse(result.content[0].text) };
  }

  function readSnapshot(jobId) {
    return JSON.parse(fs.readFileSync(path.join(dataDir, "jobs", `${jobId}.json`), "utf8"));
  }

  function trace() {
    if (!fs.existsSync(mockLog)) return [];
    return fs.readFileSync(mockLog, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  }

  async function sidecarControl(jobId, action, prompt) {
    const script = `
      import { requestJobControl } from ${JSON.stringify(controlUrl)};
      console.log(JSON.stringify(await requestJobControl(...JSON.parse(process.argv[1]))));
    `;
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--input-type=module", "--eval", script, "--", JSON.stringify([jobId, action, prompt]),
    ], { cwd, env, windowsHide: true });
    return JSON.parse(stdout);
  }

  async function run(args) {
    const offset = trace().length;
    const result = await call("codex", { cwd, skip_git_repo_check: true, ...args });
    const job = result.payload;
    assert.equal(job.status, "completed", JSON.stringify(job));
    const snapshot = readSnapshot(job.job_id);
    const log = trace().slice(offset);
    if (log.length === 0) return { job, snapshot, ...JSON.parse(job.summary) };
    const requests = log.flatMap(({ request }) => request ? [request] : []);
    const thread = requests.find(({ method }) => method === "thread/start" || method === "thread/resume");
    const turn = requests.find(({ method }) => method === "turn/start" || method === "review/start");
    return { job, snapshot, argv: log[0].argv, requests, thread, turn };
  }

  return { call, request, run, settingsPath, cwd, readSnapshot, trace, sidecarControl };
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
  assert.match(codex.properties.model.description, /gpt-6\.3-astra/);
  assert.match(codex.properties.model.description, /gpt-6\.2-sol/);
  assert.equal(codex.properties.auto_review.type, "boolean");
  assert.equal(info.properties.set_defaults.properties.auto_review.type, "boolean");
  const controls = tools.find(({ name }) => name === "codex_job").inputSchema.properties;
  assert.ok(controls.action.enum.includes("steer"));
  assert.equal(controls.prompt.type, "string");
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
  assert.equal(inherited.thread.params.model, "test-model");
  assert.equal(inherited.thread.params.approvalsReviewer, "auto_review");
  assert.equal(inherited.thread.params.approvalPolicy, "on-request");
  assert.ok(configOverrides(inherited.argv).includes('model_reasoning_effort="high"'));
  const overridden = await run({ prompt: "Override the panel setting", auto_review: false });
  assert.equal(overridden.thread.params.approvalsReviewer, "user");
  assert.equal(overridden.thread.params.approvalPolicy, "never");
  assert.equal(overridden.snapshot.auto_review, false);
  assert.equal((await setDefaults({ sandbox: "read-only" })).effective_defaults.auto_review, false);
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, "utf8")).auto_review, true);
  const readOnly = await run({ prompt: "Inherit the read-only sandbox" });
  assert.equal(readOnly.thread.params.sandbox, "read-only");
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

test("subagent defaults round-trip through MCP and settings.json", { timeout: 20_000 }, async (t) => {
  const { call, request, settingsPath, cwd } = startMcp(t);
  const { tools } = await request("tools/list");
  const codex = tools.find(({ name }) => name === "codex").inputSchema.properties;
  const defaults = tools.find(({ name }) => name === "codex_info").inputSchema.properties.set_defaults.properties;
  for (const schema of [codex, defaults]) {
    assert.equal(schema.subagent_model.type, "string");
    for (const key of ["reasoning_effort", "subagent_reasoning_effort"]) {
      assert.equal(schema[key].type, "string");
      assert.equal(schema[key].enum, undefined);
      assert.match(schema[key].description, /model/i);
    }
  }

  const selectSubagentDefaults = ({ subagent_model, subagent_reasoning_effort }) => ({ subagent_model, subagent_reasoning_effort });
  const readSettings = () => JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  const empty = { subagent_model: "", subagent_reasoning_effort: "" };
  const chosen = { subagent_model: "team/gpt-6.2-sol", subagent_reasoning_effort: "high" };
  assert.deepEqual(selectSubagentDefaults((await call("codex_info", {})).payload.effective_defaults), empty);

  const { payload } = await call("codex_info", { set_defaults: {
    subagent_model: ` ${chosen.subagent_model} `, subagent_reasoning_effort: " high ",
  } });
  assert.equal(payload.updated, true);
  assert.deepEqual(selectSubagentDefaults(payload.effective_defaults), chosen);
  assert.deepEqual(selectSubagentDefaults(readSettings()), chosen);
  assert.deepEqual(selectSubagentDefaults((await call("codex_info", {})).payload.effective_defaults), chosen);

  const invalid = [
    ...["hydrogen", "Hydrogen", "gemini-4-hydrogen-medium", "agy", "claude-opus", 'model"\n[agents]']
      .map((model) => [{ subagent_model: model }, /Invalid subagent_model/]),
    [{ subagent_model: null }, /subagent_model must be a string/],
    [{ subagent_reasoning_effort: 3 }, /subagent_reasoning_effort must be a string/],
  ];
  for (const [patch, error] of invalid) {
    for (const result of [
      await call("codex_info", { set_defaults: patch }),
      await call("codex", { cwd, prompt: "Validate overrides", ...patch }),
    ]) {
      assert.equal(result.isError, true);
      assert.match(result.payload.error, error);
    }
  }
  assert.deepEqual(selectSubagentDefaults(readSettings()), chosen);
  assert.deepEqual(selectSubagentDefaults((await call("codex_info", { set_defaults: empty })).payload.effective_defaults), empty);
  assert.deepEqual(selectSubagentDefaults(readSettings()), empty);

  fs.writeFileSync(settingsPath, JSON.stringify({ subagent_model: "hydrogen", subagent_reasoning_effort: "turbo" }));
  assert.deepEqual(selectSubagentDefaults((await call("codex_info", {})).payload.effective_defaults),
    { subagent_model: "", subagent_reasoning_effort: "turbo" });
});

test("Codex jobs pass native subagent defaults and persist the selected values", { timeout: 20_000 }, async (t) => {
  const { call, run } = startMcp(t);
  const model = "gpt-6.2-astra";
  const subagent_model = "gpt-6.2-sol";
  const subagent_reasoning_effort = "medium";
  const saved = await call("codex_info", { set_defaults: { model, subagent_model, subagent_reasoning_effort, max_threads: 4 } });
  assert.equal(saved.payload.ok, true);
  const defaultsFrom = (argv) => configOverrides(argv).filter((value) => value.startsWith("agents.default_subagent_"));

  for (const policy of [undefined, "prefer", "default", "off"]) {
    const { argv, snapshot, job, thread, turn } = await run({ prompt: "Use the subagent defaults", subagent_policy: policy });
    assert.equal(thread.params.model, model);
    const appServerIndex = argv.indexOf("app-server");
    assert.ok(appServerIndex > 0);
    assert.equal(argv.includes("-m"), false);
    assert.ok(configOverrides(argv.slice(0, appServerIndex)).includes("agents.max_threads=4"));
    assert.equal(argv.includes("--enable"), policy === undefined || policy === "prefer");
    assert.equal(argv.includes("--disable"), policy === "off");
    if (policy !== "default") {
      const position = argv.indexOf(policy === "off" ? "--disable" : "--enable");
      assert.ok(position < appServerIndex);
      assert.equal(argv[position + 1], "multi_agent");
    }
    if (policy === "prefer") assert.match(turn.params.input[0].text, /Subagent Orchestration Hint/);
    else assert.equal(turn.params.input[0].text, "Use the subagent defaults");
    assert.deepEqual(defaultsFrom(argv), policy === "off" ? [] : [
      'agents.default_subagent_model="gpt-6.2-sol"',
      'agents.default_subagent_reasoning_effort="medium"',
    ]);
    assert.equal(snapshot.effective_config.subagent_policy, policy ?? "auto");
    assert.equal(snapshot.effective_config.subagent_model, subagent_model);
    assert.equal(snapshot.effective_config.subagent_reasoning_effort, subagent_reasoning_effort);
    const status = await call("codex_job", { job_id: job.job_id, action: "status", detail: "full" });
    assert.deepEqual(status.payload.effective_config, snapshot.effective_config);
  }

  const resume = await run({ session_id: "last", prompt: "Use higher effort", subagent_reasoning_effort: "high" });
  assert.deepEqual(defaultsFrom(resume.argv), [
    'agents.default_subagent_model="gpt-6.2-sol"', 'agents.default_subagent_reasoning_effort="high"',
  ]);
  assert.equal(resume.snapshot.effective_config.subagent_reasoning_effort, "high");
  const review = await run({ mode: "review", review_target: "base:main", subagent_model: "team/reviewer:v2", subagent_reasoning_effort: "" });
  assert.deepEqual(defaultsFrom(review.argv), ['agents.default_subagent_model="team/reviewer:v2"']);
  assert.equal(review.snapshot.effective_config.subagent_model, "team/reviewer:v2");
  assert.equal(review.snapshot.effective_config.subagent_reasoning_effort, "");
  const cleared = await run({ prompt: "Use Codex defaults", subagent_model: "", subagent_reasoning_effort: "" });
  assert.deepEqual(defaultsFrom(cleared.argv), []);
  assert.equal(cleared.snapshot.effective_config.subagent_model, "");
  assert.equal(cleared.snapshot.effective_config.subagent_reasoning_effort, "");
  assert.equal((await call("codex_info", {})).payload.effective_defaults.subagent_reasoning_effort, "medium");

  await call("codex_info", { set_defaults: {
    extra_config: 'agents.default_subagent_model="extra-model"\nagents.default_subagent_reasoning_effort="low"',
  } });
  const advanced = await run({ prompt: "Use explicit overrides", subagent_model, subagent_reasoning_effort: "high" });
  assert.deepEqual(defaultsFrom(advanced.argv).slice(-2), [
    'agents.default_subagent_model="gpt-6.2-sol"', 'agents.default_subagent_reasoning_effort="high"',
  ]);
  const off = await run({ prompt: "Run without subagents", subagent_policy: "off" });
  assert.deepEqual(defaultsFrom(off.argv), []);
});

test("App-server approvals, sandbox, routing and job snapshots", { timeout: 30_000 }, async (t) => {
  const { call, cwd, run } = startMcp(t);
  const modes = [
    ["exec", { prompt: "Start a job" }],
    ["resume", { session_id: "last", prompt: "Continue the job" }],
    ["review", { mode: "review", review_target: "base:main" }],
  ];
  for (const [kind, options] of modes) {
    for (const sandbox of ["read-only", "workspace-write", "danger-full-access"]) {
      for (const auto_review of [false, true]) {
        await t.test(`${kind} / ${sandbox} / auto_review=${auto_review}`, async () => {
          const { argv, requests, thread, turn, snapshot } = await run({ ...options, sandbox, auto_review });
          const enabled = auto_review && sandbox === "workspace-write" && kind !== "review";
          const methods = requests.map(({ method }) => method);
          assert.deepEqual(methods, [
            "initialize", "initialized",
            ...(kind === "resume" ? ["thread/list", "thread/resume"] : ["thread/start"]),
            kind === "review" ? "review/start" : "turn/start",
          ]);
          assert.ok(requests[0].params.clientInfo.name);
          assert.equal(requests[1].id, undefined);
          assert.deepEqual(argv.slice(-1), ["app-server"]);
          assert.equal(argv.includes("--approve-for-me"), false);
          assert.equal(argv.includes("--dangerously-bypass-approvals-and-sandbox"), false);
          assert.equal(argv.includes("--worktree"), false);
          assert.equal(thread.params.cwd, cwd);
          assert.equal(thread.params.sandbox, sandbox);
          assert.equal(thread.params.approvalPolicy, enabled ? "on-request" : "never");
          assert.equal(thread.params.approvalsReviewer, enabled ? "auto_review" : "user");
          if (kind === "resume") {
            const list = requests.find(({ method }) => method === "thread/list").params;
            assert.equal(list.cwd, cwd);
            assert.equal(list.limit, 1);
            assert.equal(list.sortKey, "updated_at");
            assert.equal(thread.params.threadId, "mock-last");
            assert.equal(turn.params.threadId, "mock-last");
            assert.equal(snapshot.session_id, "mock-last");
          } else {
            assert.equal(turn.params.threadId, "mock-session");
          }
          if (kind === "review") assert.deepEqual(turn.params.target, { type: "baseBranch", branch: "main" });
          else assert.deepEqual(turn.params.input, [{ type: "text", text: options.prompt, text_elements: [] }]);
          assert.equal(snapshot.kind, kind);
          assert.equal(snapshot.turn_id, "current-turn");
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
  assert.equal(target.thread.params.sandbox, "read-only");
  assert.equal(target.thread.params.approvalPolicy, "never");
  assert.equal(target.thread.params.approvalsReviewer, "user");
  assert.equal(target.turn.method, "turn/start");
  assert.equal(target.argv.includes("--worktree"), false);
  assert.match(target.turn.params.input[0].text, /Inspect commit 'abcdef'/);
  assert.match(target.turn.params.input[0].text, /Focus on tests/);
  assert.equal(target.snapshot.effective_config.sandbox, "read-only");
  assert.equal(target.snapshot.auto_review, false);

  const defaultReview = await run({ mode: "review" });
  assert.equal(defaultReview.turn.method, "review/start");
  assert.deepEqual(defaultReview.turn.params.target, { type: "uncommittedChanges" });
  assert.equal(defaultReview.job.summary, "Mock review findings");
  const promptedReview = await run({ mode: "review", prompt: "Check cleanup", sandbox: "read-only" });
  assert.equal(promptedReview.turn.method, "review/start");
  assert.deepEqual(promptedReview.turn.params.target, { type: "custom", instructions: "Check cleanup" });
  const commitReview = await run({ mode: "review", review_target: "commit:abcdef" });
  assert.deepEqual(commitReview.turn.params.target, { type: "commit", sha: "abcdef", title: null });
  const resume = await run({ session_id: "mock-session", prompt: "Continue by session ID" });
  assert.equal(resume.thread.method, "thread/resume");
  assert.equal(resume.thread.params.threadId, "mock-session");
  assert.equal(resume.requests.some(({ method }) => method === "thread/list"), false);
});

test("Managed worktrees keep the CLI bridge and effective approvals", { timeout: 20_000 }, async (t) => {
  const { run } = startMcp(t);
  for (const sandbox of ["read-only", "workspace-write", "danger-full-access"]) {
    for (const auto_review of [false, true]) {
      const { argv, prompt, snapshot } = await run({ prompt: "Use a worktree", sandbox, auto_review, worktree: true });
      const enabled = auto_review && sandbox === "workspace-write";
      assert.equal(argv[0], "exec");
      assert.deepEqual(argv.slice(3, 5), ["-s", sandbox]);
      assert.ok(argv.includes("--json"));
      assert.ok(argv.includes("--worktree"));
      assert.equal(argv.includes("--approve-for-me"), false);
      assert.equal(argv.includes("--dangerously-bypass-approvals-and-sandbox"), false);
      assert.deepEqual(configOverrides(argv), [
        `approvals_reviewer="${enabled ? "auto_review" : "user"}"`,
        `approval_policy="${enabled ? "on-request" : "never"}"`,
      ]);
      assert.equal(prompt, "Use a worktree");
      assert.equal(snapshot.effective_config.sandbox, sandbox);
      assert.equal(snapshot.auto_review, enabled);
    }
  }
});

test("Named profiles use the CLI with an explicit profile selector", { timeout: 15_000 }, async (t) => {
  const { run } = startMcp(t);
  const { argv, prompt, snapshot } = await run({ prompt: "Use a profile", profile: "team" });
  assert.deepEqual(argv.slice(0, 3), ["-p", "team", "exec"]);
  assert.ok(argv.includes("--json"));
  assert.equal(prompt, "Use a profile");
  assert.equal(snapshot.effective_config.profile, "team");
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

test("MCP and Sidecar steer a live turn while the original request waits", { timeout: 20_000 }, async (t) => {
  const { call, cwd, readSnapshot, trace, sidecarControl } = startMcp(t, fakeCodex, "live");
  let settled = false;
  const original = call("codex", {
    cwd, prompt: "Start live work", sandbox: "workspace-write", auto_review: true, skip_git_repo_check: true,
  })
    .finally(() => { settled = true; });
  original.catch(() => {});

  const deadline = Date.now() + 7000;
  let jobId;
  while (!jobId && Date.now() < deadline) {
    const { payload } = await call("codex_job", { action: "list", scope: "all" });
    jobId = payload.jobs[0]?.job_id;
    if (!jobId) await delay(25);
  }
  assert.ok(jobId, "The running job is visible while codex waits");
  const running = await waitForSnapshot(readSnapshot, jobId, (s) => s.subagents?.length === 2);
  assert.equal(running.status, "running");
  assert.equal(running.turn_id, "current-turn");
  assert.deepEqual(running.subagents, [
    { id: "child-a", status: "started", agent_path: "/root/solver", model: "mock-child-model" },
    { id: "child-b", status: "running" },
  ]);
  assert.equal(fs.existsSync(path.join(cwd, "codex-home", "sessions")), false);
  const commands = running.recent_events.filter(({ type }) => type === "command_execution");
  assert.equal(commands.length, 1);
  const [command] = commands;
  assert.equal(command.command, "node --version");
  assert.equal(command.exit_code, 0);
  const change = running.recent_events.find(({ type }) => type === "file_change");
  assert.deepEqual(change.changes, ["add:test.mjs"]);
  const tool = running.recent_events.find(({ type }) => type === "mcp_tool_call");
  assert.deepEqual({ server: tool.server, tool: tool.tool, status: tool.status }, {
    server: "mock-mcp", tool: "read", status: "completed",
  });
  const reviews = running.recent_events.filter(({ type }) => type === "auto_review");
  assert.deepEqual(reviews.map(({ status }) => status), ["inProgress", "approved"]);
  assert.equal(reviews[1].action, "mcpToolCall");
  assert.equal(reviews[1].risk_level, "low");

  for (const prompt of [undefined, "  \n"]) {
    const invalid = await call("codex_job", { action: "steer", job_id: jobId, prompt });
    assert.equal(invalid.isError, true);
    assert.match(invalid.payload.error, /prompt/i);
  }
  assert.equal(trace().some(({ request }) => request?.method === "turn/steer"), false);

  const prompts = ["Focus on a different file\nKeep going", "Use the simpler fix"];
  const steer = await Promise.race([
    call("codex_job", { action: "steer", job_id: jobId, prompt: prompts[0] }),
    delay(3500, undefined, { ref: false }).then(() => assert.fail("Steer waited for the original turn")),
  ]);
  assert.equal(steer.isError, undefined);
  assert.equal(steer.payload.steered, true);
  assert.equal(steer.payload.status, "running");
  assert.equal(settled, false);
  const sidecarSteer = await sidecarControl(jobId, "steer", prompts[1]);
  assert.equal(sidecarSteer.steered, true);
  assert.equal(sidecarSteer.status, "running");
  assert.equal(settled, false);

  assert.deepEqual(trace().flatMap(({ request }) => request?.method === "turn/steer" ? [request.params] : []),
    prompts.map((text) => ({ threadId: "mock-session", expectedTurnId: "current-turn", input: [{ type: "text", text, text_elements: [] }] })));
  const steered = await waitForSnapshot(readSnapshot, jobId, (s) => s.recent_events.filter(({ type }) => type === "steer").length === 2);
  assert.deepEqual(steered.recent_events.filter(({ type }) => type === "steer").map(({ type, text }) => ({ type, text })),
    prompts.map((text) => ({ type: "steer", text })));

  fs.writeFileSync(path.join(cwd, "finish"), "");
  const { payload: completed } = await original;
  assert.equal(completed.status, "completed");
  assert.equal(completed.summary, "Mock final answer\nSecond line");
  const final = readSnapshot(jobId);
  assert.deepEqual(final.subagents, [
    { ...running.subagents[0], status: "completed" },
    { ...running.subagents[1], status: "errored" },
  ]);
  assert.equal(final.recent_events.findLast(({ type }) => type === "agent_message").text, completed.summary);

  const inactive = await call("codex_job", { action: "steer", job_id: jobId, prompt: "Too late" });
  assert.equal(inactive.isError, true);
  assert.match(inactive.payload.error, /active|running/i);
  assert.equal(trace().filter(({ request }) => request?.method === "turn/steer").length, 2);
});

test("Concurrent jobs have independent servers and a rejected steer leaves no event", { timeout: 15000 }, async t => {
  const { call, cwd, readSnapshot, trace } = startMcp(t, fakeCodex, "interrupt");
  const launch = async prompt => {
    const { payload } = await call("codex", { cwd, prompt, wait_seconds: 0, skip_git_repo_check: true });
    return waitForSnapshot(readSnapshot, payload.job_id, s => s.turn_id);
  };
  const [a, b] = await Promise.all([launch("first"), launch("second")]);
  assert.notEqual(a.pid, b.pid);
  const control = (job, action, prompt) => call("codex_job", { job_id: job.job_id, action, prompt });
  const rejected = await control(b, "steer", "reject");
  assert.equal(rejected.isError, true);
  assert.match(rejected.payload.error, /Mock steering rejected/);
  assert.equal(readSnapshot(b.job_id).recent_events.some(e => e.type === "steer"), false);
  const cancelled = await Promise.all([control(a, "cancel"), control(a, "cancel")]);
  assert.ok(cancelled.every(r => r.payload.status === "cancelled"));
  assert.equal((await control(b, "steer", "still running")).payload.steered, true);
  assert.deepEqual(trace().filter(e => e.request?.method === "turn/interrupt").map(e => e.pid), [a.pid]);
  await control(b, "cancel");
});

for (const [scenario, message] of [
  ["review-error", /Unknown base branch/], ["failed", /Turn failed in mock/], ["disconnect", /closed|exited/],
]) {
  test(`App-server failure is terminal even on a clean process exit (${scenario})`, { timeout: 10000 }, async t => {
    const { call, cwd } = startMcp(t, fakeCodex, scenario);
    const task = scenario === "review-error" ? { mode: "review", review_target: "base:missing" } : { prompt: "test" };
    const result = await call("codex", { cwd, ...task, skip_git_repo_check: true });
    assert.equal(result.isError, true);
    assert.equal(result.payload.status, "failed");
    assert.match(result.payload.error, message);
  });
}

for (const scenario of ["usage-with-baseline", "usage-without-baseline"]) {
  test(`Resume reports only the new turn's usage (${scenario})`, { timeout: 15_000 }, async (t) => {
    const { run } = startMcp(t, fakeCodex, scenario);
    const { snapshot } = await run({ session_id: "previous-session", prompt: "Continue" });
    assert.equal(snapshot.session_id, "previous-session");
    assert.equal(snapshot.turn_id, "current-turn");
    assert.deepEqual(snapshot.usage, {
      input_tokens: 13, cached_input_tokens: 5, output_tokens: 6, total_tokens: 19,
    });
  });
}

for (const control of ["MCP", "Sidecar", "unresponsive app-server"]) {
  test(`${control} cancellation persists the active turn's usage`, { timeout: 15_000 }, async (t) => {
    const fallback = control === "unresponsive app-server";
    const { call, cwd, readSnapshot, trace, sidecarControl } = startMcp(t, fakeCodex, fallback ? "unresponsive" : "interrupt");
    const { payload: job } = await call("codex", { cwd, prompt: "Hold this turn", skip_git_repo_check: true, wait_seconds: 0 });
    const running = await waitForSnapshot(readSnapshot, job.job_id, (s) => s.turn_id === "current-turn" && s.usage?.input_tokens === 13);
    assert.equal(running.status, "running");

    const started = Date.now();
    const cancelled = control === "Sidecar"
      ? await sidecarControl(job.job_id, "cancel")
      : (await call("codex_job", { action: "cancel", job_id: job.job_id, detail: "full" })).payload;
    assert.equal(cancelled.status, "cancelled", JSON.stringify(cancelled));
    if (fallback) assert.ok(Date.now() - started >= 4750, "Codex gets five seconds to interrupt");
    assert.deepEqual(trace().filter(({ request }) => request?.method === "turn/interrupt").map(({ request }) => request.params), [
      { threadId: "mock-session", turnId: "current-turn" },
    ]);
    const final = readSnapshot(job.job_id);
    assert.equal(final.status, "cancelled");
    assert.equal(final.turn_id, "current-turn");
    assert.ok(final.finished_at >= final.started_at);
    const expected = fallback
      ? { input_tokens: 13, cached_input_tokens: 4, output_tokens: 2, total_tokens: 15 }
      : { input_tokens: 17, cached_input_tokens: 6, output_tokens: 4, total_tokens: 21 };
    assert.deepEqual(final.usage, expected);
    if (control !== "Sidecar") assert.deepEqual(cancelled.usage, expected);
  });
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
  const { payload: job } = await call("codex", {
    cwd, prompt: "spawn", sandbox: "read-only", wait_seconds: 0, worktree: true, skip_git_repo_check: true,
  });
  const running = await waitForSnapshot(readSnapshot, job.job_id, (s) => s.subagents?.length === 2);
  assert.equal(running.status, "running");
  assert.deepEqual(running.subagents, [{ id: "child-a", status: "running" }, { id: "child-b", status: "spawned" }]);
  fs.writeFileSync(path.join(cwd, "finish"), "");
  const { payload: completed } = await call("codex_job", { action: "wait", job_id: job.job_id, detail: "full" });
  assert.equal(completed.status, "completed");
  assert.deepEqual(completed.subagents, [{ id: "child-a", status: "completed" }, { id: "child-b", status: "errored" }]);
  assert.deepEqual(readSnapshot(job.job_id).subagents, completed.subagents);
});

test("rollout-only subagents appear while stdout is quiet and flush again on completion", { timeout: 20_000 }, async (t) => {
  const { call, cwd, readSnapshot } = startMcp(t, `
    import fs from "node:fs";
    import path from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    const dir = path.join(process.env.CODEX_HOME, "sessions", "2026", "12", "09");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "rollout-2026-12-09T09-29-21-live-session.jsonl");
    const record = (payload, type = "event_msg") =>
      JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\\n";
    const activity = (kind) => record({ type: "item_completed", thread_id: "live-session", turn_id: "current",
      item: { type: "SubAgentActivity", kind, agent_thread_id: "child", agent_path: "/root/solver" }
    });
    fs.writeFileSync(path.join(dir, "rollout-2026-12-09T09-29-22-child.jsonl"),
      record({ agent_nickname: "Averroes" }, "session_meta") +
      record({ model: "gpt-6.2-sol" }, "turn_context"));
    fs.writeFileSync(file, record({ type: "task_started", turn_id: "current" }) + activity("started"));
    console.log(JSON.stringify({ type: "thread.started", thread_id: "live-session" }));
    while (!fs.existsSync("finish")) await delay(25);
    fs.appendFileSync(file, activity("completed"));
  `);
  const { payload: job } = await call("codex", {
    cwd, prompt: "spawn", sandbox: "read-only", wait_seconds: 0, worktree: true, skip_git_repo_check: true,
  });
  const running = await waitForSnapshot(readSnapshot, job.job_id, (s) => s.subagents?.length === 1);
  const child = { id: "child", nickname: "Averroes", agent_path: "/root/solver", model: "gpt-6.2-sol" };
  assert.equal(running.status, "running");
  assert.deepEqual(running.subagents, [{ ...child, status: "started" }]);
  fs.writeFileSync(path.join(cwd, "finish"), "");
  const { payload: completed } = await call("codex_job", { action: "wait", job_id: job.job_id, detail: "full" });
  assert.equal(completed.status, "completed");
  assert.deepEqual(completed.subagents, [{ ...child, status: "completed" }]);
  assert.deepEqual(readSnapshot(job.job_id).subagents, completed.subagents);
});

test("MCP cancellation and failed exit persist rollout subagents and recovered turn usage", { timeout: 20_000 }, async (t) => {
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
    const subagent = JSON.stringify({ timestamp, type: "event_msg", payload: {
      type: "item_completed", thread_id: session, turn_id: "current",
      item: { type: "SubAgentActivity", kind: mode === "fail" ? "failed" : "started",
        agent_thread_id: "child", agent_path: "/root/solver" }
    } });
    fs.writeFileSync(path.join(dir, "rollout-2026-06-11T12-34-56-" + session + ".jsonl"),
      [subagent, record("current", 9), record("other", 500)].join("\\n"));
    console.log(JSON.stringify({ type: "thread.started", thread_id: session }));
    console.log(JSON.stringify({ type: "turn.started", turn_id: "current" }));
    if (mode === "fail") process.exitCode = 1;
    else await delay(15_000);
  `);
  for (const action of ["cancel", "fail"]) {
    const { payload: job } = await call("codex", {
      cwd, prompt: action, sandbox: "read-only", subagent_policy: "off", wait_seconds: action === "cancel" ? 0 : -1,
      worktree: true, skip_git_repo_check: true,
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
    assert.deepEqual(snapshot.subagents, [
      { id: "child", agent_path: "/root/solver", status: action === "cancel" ? "started" : "failed" },
    ]);
    assert.deepEqual(finished.subagents, snapshot.subagents);
  }
});

test("codex_info reports the model cache's per-model levels, descriptions and defaults", async (t) => {
  const { call, cwd } = startMcp(t);
  const home = path.join(cwd, "codex-home");
  fs.mkdirSync(home, { recursive: true });
  const levels = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"].map(
    (effort) => ({ effort, description: `Description of ${effort}` }));
  fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-6.3-astra", default_reasoning_level: "medium", supported_reasoning_levels: levels, visibility: "list" },
    { slug: "gpt-6.2-sol", default_reasoning_level: "low", supported_reasoning_levels: levels.slice(0, -1), visibility: "list" },
    { slug: "team-model", default_reasoning_level: "turbo", visibility: "hide",
      supported_reasoning_levels: [{ effort: "turbo", description: "Custom" }] },
  ] }));
  const { payload: { models } } = await call("codex_info", { include: ["models"] });
  assert.deepEqual(models.model_capabilities["gpt-6.3-astra"], { default_effort: "medium", levels, visibility: "list" });
  assert.deepEqual(models.model_capabilities["gpt-6.2-sol"], { default_effort: "low", levels: levels.slice(0, -1), visibility: "list" });
  assert.equal(models.model_capabilities["team-model"].visibility, "hide");
  assert.equal(models.model_capabilities["team-model"].levels[0].effort, "turbo");
  assert.ok(models.available.includes("gpt-6.3-astra"));
  assert.ok(!models.available.includes("persistent"));
  assert.equal((await call("codex_info", {})).payload.models, undefined);
});

test("open effort identifiers survive settings, codex_info and CLI overrides", { timeout: 20_000 }, async (t) => {
  const { call, run, settingsPath, cwd } = startMcp(t);
  // The cache drives suggestions only. The CLI may already support newer levels.
  const home = path.join(cwd, "codex-home");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [
    { slug: "team-model", supported_reasoning_levels: [{ effort: "medium" }] },
  ] }));
  const efforts = ["max", "ultra", "persistent", "future-v2_1"];
  const flags = (argv) => configOverrides(argv).filter((value) => value.includes("reasoning_effort="));
  for (const [i, main] of efforts.entries()) {
    const child = efforts[(i + 1) % efforts.length];
    const saved = await call("codex_info", { set_defaults: {
      model: "team-model", subagent_model: "team-model",
      reasoning_effort: ` ${main} `, subagent_reasoning_effort: ` ${child} `,
    } });
    assert.equal(saved.payload.updated, true);
    const reread = await call("codex_info", { set_defaults: { auto_review: false } });
    for (const settings of [saved.payload.effective_defaults, reread.payload.effective_defaults,
      JSON.parse(fs.readFileSync(settingsPath, "utf8"))]) {
      assert.equal(settings.reasoning_effort, main);
      assert.equal(settings.subagent_reasoning_effort, child);
    }
    assert.deepEqual(flags((await run({ prompt: "Inherit" })).argv), [
      `model_reasoning_effort="${main}"`, `agents.default_subagent_reasoning_effort="${child}"`,
    ]);
    assert.deepEqual(flags((await run({ prompt: "Override", reasoning_effort: child, subagent_reasoning_effort: main })).argv), [
      `model_reasoning_effort="${child}"`, `agents.default_subagent_reasoning_effort="${main}"`,
    ]);
  }
  assert.deepEqual(flags((await run({ prompt: "Inherit CLI defaults", reasoning_effort: "", subagent_reasoning_effort: "" })).argv), []);
});

test("unsafe efforts are rejected before trimming, saving or launching Codex", async (t) => {
  const { call, cwd, settingsPath } = startMcp(t);
  await call("codex_info", { set_defaults: { reasoning_effort: "future", subagent_reasoning_effort: "max" } });
  const before = fs.readFileSync(settingsPath, "utf8");
  for (const key of ["reasoning_effort", "subagent_reasoning_effort"]) {
    for (const value of ["max\n", "\rhigh", "\tlow", "ul\0tra", "a\x7fb", "a\nb", 'a"b', "a'b", "a\\b", "a=b", 3]) {
      const patch = { [key]: value };
      for (const result of [
        await call("codex_info", { set_defaults: patch }),
        await call("codex", { cwd, prompt: "Validate", ...patch }),
      ]) {
        assert.equal(result.isError, true, JSON.stringify(patch));
        assert.match(result.payload.error, new RegExp(key));
      }
    }
  }
  assert.equal(fs.readFileSync(settingsPath, "utf8"), before);
});
