import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { AppServerClient, textInput } from "../server/codex-app-server-client.mjs";
import { killPidTree } from "../server/codex-shared.mjs";

function fakeServer(t, onNotification, onDisconnect) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const client = new AppServerClient(child, onNotification, onDisconnect);
  const lines = createInterface({ input: child.stdin })[Symbol.asyncIterator]();
  t.after(() => {
    client.close();
    child.stdout.destroy();
  });

  return {
    child,
    client,
    send(message) {
      child.stdout.write(`${JSON.stringify(message)}\n`);
    },
    async receive() {
      const line = await lines.next();
      assert.equal(line.done, false, "client sent a message");
      return JSON.parse(line.value);
    },
  };
}

test("initializes and sends turn controls with the active turn ID", { timeout: 2000 }, async (t) => {
  const { client, send, receive } = fakeServer(t);
  const initialization = client.initialize();
  const initialize = await receive();
  assert.equal(initialize.method, "initialize");
  assert.equal(initialize.params.clientInfo.name, "codex-executor");
  assert.equal(initialize.params.capabilities.experimentalApi, true);
  assert.equal(initialize.params.capabilities.requiredHumanApproval, false);
  const info = { userAgent: "Codex test server" };
  send({ id: initialize.id, result: info });
  assert.deepEqual(await initialization, info);
  assert.deepEqual(await receive(), { method: "initialized" });

  const prompt = "继续 🚀\nNext step";
  const steered = client.steer("thread-1", "turn-1", prompt);
  const steer = await receive();
  assert.equal(steer.method, "turn/steer");
  assert.deepEqual(steer.params, { threadId: "thread-1", expectedTurnId: "turn-1", input: textInput(prompt) });
  assert.deepEqual(steer.params.input, [{ type: "text", text: prompt, text_elements: [] }]);
  send({ id: steer.id, result: { turnId: "turn-1" } });
  assert.deepEqual(await steered, { turnId: "turn-1" });

  const interrupted = client.interrupt("thread-1", "turn-1");
  const interrupt = await receive();
  assert.equal(interrupt.method, "turn/interrupt");
  assert.deepEqual(interrupt.params, { threadId: "thread-1", turnId: "turn-1" });
  send({ id: interrupt.id, result: {} });
  await interrupted;
});

test("correlates out-of-order responses and decodes split UTF-8 notifications", { timeout: 2000 }, async (t) => {
  const notifications = [];
  const { child, client, send, receive } = fakeServer(t, (...entry) => notifications.push(entry));
  const first = client.request("thread/list", {});
  const second = client.request("thread/read", { threadId: "missing" });
  const expectedError = assert.rejects(second, {
    message: "Codex app-server thread/read: thread missing",
    code: -32000,
    data: { reason: "not found" },
  });
  const firstRequest = await receive();
  const secondRequest = await receive();
  assert.notEqual(firstRequest.id, secondRequest.id);

  child.stdout.write("bad json\nnull\n[]\n\n");
  send({ id: 999, result: {} });
  send({ id: String(firstRequest.id), result: "different ID" });
  send({ id: secondRequest.id, error: { code: -32000, message: "thread missing", data: { reason: "not found" } } });
  await expectedError;
  const params = { delta: "确认 🚀" };
  const notification = Buffer.from(`${JSON.stringify({ method: "item/agentMessage/delta", params })}\r\n`);
  const split = notification.indexOf(Buffer.from("🚀")) + 1;
  child.stdout.write(notification.subarray(0, split));
  assert.deepEqual(notifications, []);
  child.stdout.write(notification.subarray(split));
  send({ id: firstRequest.id, result: { data: [] } });
  assert.deepEqual(await first, { data: [] });
  assert.deepEqual(notifications, [["item/agentMessage/delta", params]]);
});

test("replies to server requests like headless codex exec", { timeout: 2000 }, async (t) => {
  const notifications = [];
  const { client, send, receive } = fakeServer(t, (...entry) => notifications.push(entry));
  const models = client.request("model/list", {});
  const modelsRequest = await receive();
  const params = { threadId: "current", conversationId: "legacy" };
  const rejections = [
    ["item/commandExecution/requestApproval", "command execution approval is", "current"],
    ["item/fileChange/requestApproval", "file change approval is", "current"],
    ["item/permissions/requestApproval", "permissions approval is", "current"],
    ["item/tool/requestUserInput", "request_user_input is", "current"],
    ["item/tool/call", "dynamic tool calls are", "current"],
    ["applyPatchApproval", "apply_patch approval is", "legacy"],
    ["execCommandApproval", "exec command approval is", "legacy"],
    ["account/chatgptAuthTokens/refresh", "chatgpt auth token refresh is"],
    ["attestation/generate", "attestation generation is"],
  ];
  for (const [method, label, threadId] of rejections) {
    const id = method.startsWith("item/") ? modelsRequest.id : method;
    send({ method, id, params });
    const context = threadId ? ` for thread \`${threadId}\`` : "";
    assert.deepEqual(await receive(), { id, error: { code: -32000, message: `${label} not supported in exec mode${context}` } });
  }

  for (const [mode, kind, metadata] of [
    ["form", "mcp_tool_call", { codex_approval_cancellation_reason: "non_interactive" }],
    ["form", "browser_auth", null],
    ["openai/form", "mcp_tool_call", null],
    ["url", undefined, null],
  ]) {
    send({ id: "elicitation", method: "mcpServer/elicitation/request", params: { mode, _meta: { codex_approval_kind: kind } } });
    assert.deepEqual(await receive(), { id: "elicitation", result: { action: "cancel", content: null, _meta: metadata } });
  }
  send({ id: "unknown", method: "future/request" });
  const unknown = await receive();
  assert.equal(unknown.id, "unknown");
  assert.equal(unknown.error.code, -32601);

  send({ id: modelsRequest.id, result: { data: [] } });
  assert.deepEqual(await models, { data: [] });
  assert.deepEqual(notifications, []);
});

test("rejects malformed and timed-out replies while keeping the client usable", { timeout: 2000 }, async (t) => {
  const { client, send, receive } = fakeServer(t);
  const malformed = assert.rejects(client.request("thread/read", {}), /Invalid Codex app-server response/);
  send({ id: (await receive()).id, error: { code: -32000 } });
  await malformed;

  const timedOut = assert.rejects(client.request("thread/list", {}, 20), /thread\/list timed out after 20 ms/);
  const oldId = (await receive()).id;
  await timedOut;
  const current = client.request("thread/list", {});
  const currentId = (await receive()).id;
  send({ id: oldId, result: "late" });
  send({ id: currentId, result: null });
  assert.equal(await current, null);
});

test("closing rejects every pending request and ends stdin", { timeout: 2000 }, async (t) => {
  const { child, client } = fakeServer(t, undefined, () => assert.fail("explicit close triggered disconnect"));
  const pending = [client.request("thread/list"), client.request("model/list")];
  client.close();
  client.close();
  assert.equal(child.stdin.writableEnded, true);
  await Promise.all(pending.map((reply) => assert.rejects(reply, /Codex app-server client closed/)));
  await assert.rejects(client.request("model/list"), /Codex app-server client closed/);
});

test("child and transport failures reject pending calls immediately", { timeout: 2000 }, async (t) => {
  for (const [fail, message] of [
    [(child) => child.emit("close", 1, null), /exited \(code 1\)/],
    [(child) => child.emit("error", new Error("spawn failed")), /spawn failed/],
    [(child) => child.stdout.end(), /closed stdout/],
    [(child) => child.stdin.destroy(new Error("broken pipe")), /broken pipe/],
  ]) {
    const errors = [];
    const { child, client } = fakeServer(t, undefined, (error) => errors.push(error));
    const pending = assert.rejects(client.request("model/list"), message);
    fail(child);
    await pending;
    child.emit("close", 1, null);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, message);
  }
});

function codexLaunch() {
  const configured = process.env.CODEX_BIN?.trim();
  const isWindows = process.platform === "win32";
  const candidates = (process.env.PATH ?? "").split(path.delimiter)
    .map((directory) => directory.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean)
    .flatMap((directory) => isWindows ? [
      path.join(directory, "codex.exe"),
      path.join(directory, "node_modules", "@openai", "codex", "bin", "codex.js"),
    ] : [path.join(directory, "codex")]);
  const executable = configured || candidates.find((candidate) => fs.existsSync(candidate));
  if (!executable) return null;
  if (/\.[cm]?js$/i.test(executable)) return [process.execPath, path.resolve(executable)];
  return [executable];
}

test("real Codex app-server initializes and lists models in a temporary CODEX_HOME", { timeout: 45_000 }, async (t) => {
  const launch = codexLaunch();
  if (!launch) return t.skip("Codex CLI unavailable on PATH");
  const [command, ...prefix] = launch;
  const tempRoot = path.resolve(os.tmpdir());
  const codexHome = fs.mkdtempSync(path.join(tempRoot, "codex-app-server-test-"));
  assert.equal(path.dirname(codexHome), tempRoot);
  const env = { ...process.env, CODEX_HOME: codexHome, CODEX_SQLITE_HOME: codexHome };
  delete env.OPENAI_API_KEY;
  delete env.CODEX_API_KEY;
  const child = spawn(command, [...prefix, "app-server"], {
    cwd: codexHome,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4096); });
  const client = new AppServerClient(child);
  t.after(async () => {
    client.close();
    const timer = setTimeout(() => killPidTree(child.pid), 3000);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
      fs.rmSync(codexHome, { recursive: true, force: true });
    }
  });

  try {
    const initialized = await client.initialize();
    assert.match(initialized.userAgent, /codex/i);
    assert.equal(fs.realpathSync.native(initialized.codexHome), fs.realpathSync.native(codexHome));
    const models = await client.request("model/list", { limit: 1 }, 10_000);
    assert.ok(models.data.length > 0, "the app-server returned at least one model");
    assert.equal(typeof models.data[0].model, "string");
  } catch (error) {
    if (stderr) t.diagnostic(stderr);
    throw error;
  }
});
