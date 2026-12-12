import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

async function fixture(t, prepare) {
  const project = fileURLToPath(new URL("../", import.meta.url));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-panel-control-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const serverDir = path.join(home, "server");
  const panelDir = path.join(home, "sidecars", "panel");
  const sdkDir = path.join(panelDir, "node_modules", "sidecar_sdk");
  fs.mkdirSync(sdkDir, { recursive: true });
  fs.cpSync(path.join(project, "server"), serverDir, { recursive: true });
  const main = path.join(panelDir, "main.mjs");
  fs.copyFileSync(path.join(project, "sidecars", "panel", "main.mjs"), main);
  fs.writeFileSync(path.join(sdkDir, "package.json"), '{"type":"module","exports":"./stub.mjs"}');
  const stub = path.join(sdkDir, "stub.mjs");
  fs.writeFileSync(stub, `
    export const routes = new Map();
    export class Response {}
    export class SidecarApp {
      page() {}
      api(route, handler, method) { routes.set(method + " " + route, handler); }
      run() {}
    }
  `);
  const dataDir = path.join(home, "data");
  const previousDataDir = process.env.CODEX_EXECUTOR_DATA_DIR;
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_EXECUTOR_DATA_DIR = dataDir;
  process.env.CODEX_HOME = path.join(home, "codex");
  let store, control;
  try {
    store = await import(pathToFileURL(path.join(serverDir, "codex-shared.mjs")).href);
    control = await import(pathToFileURL(path.join(serverDir, "codex-job-control.mjs")).href);
    await import(pathToFileURL(main).href);
  } finally {
    if (previousDataDir === undefined) delete process.env.CODEX_EXECUTOR_DATA_DIR;
    else process.env.CODEX_EXECUTOR_DATA_DIR = previousDataDir;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  }
  const { routes } = await import(pathToFileURL(stub).href);
  const controlsDir = path.join(dataDir, "job-controls");
  if (prepare) prepare(controlsDir);
  return { routes, store, control, controlsDir };
}

function createJob(store, jobId, overrides = {}) {
  store.writeJobSnapshot({
    job_id: jobId,
    status: "running",
    backend: "app-server",
    session_id: "thread",
    turn_id: "turn",
    started_at: Date.now(),
    ...overrides,
  });
}

test("steer uses the registered job owner only for a live Codex turn", async (t) => {
  const { routes, store, control, controlsDir } = await fixture(t);
  const post = routes.get("POST /api/job-action");
  const get = routes.get("GET /api/job-action");
  const seen = [];
  createJob(store, "live");
  t.after(control.watchJobControls("live", ({ action, prompt }) => {
    seen.push([action, prompt]);
    return { job_id: "live", status: "running", session_id: "thread" };
  }));
  assert.equal((await get({ action: "steer", job_id: "live", prompt: "delta" })).ok, false);
  assert.equal((await post({ action: "steer", job_id: "live", prompt: " \n " })).ok, false);
  assert.deepEqual(await post({ action: "steer", job_id: "live", prompt: "   update\nonly this   " }), {
    ok: true, job: { job_id: "live", status: "running", session_id: "thread" },
  });
  assert.deepEqual(seen, [["steer", "update\nonly this"]]);
  for (const overrides of [{ backend: "exec" }, { turn_id: null }, { status: "completed" }, { worker: "agy" }]) {
    createJob(store, "unavailable", overrides);
    assert.equal((await post({ action: "steer", job_id: "unavailable", prompt: "new" })).ok, false);
  }
  assert.deepEqual(fs.readdirSync(controlsDir), []);
});

test("cancellation gives the owner time to finish and falls back only when unacknowledged", async (t) => {
  const { routes, store, control, controlsDir } = await fixture(t);
  const post = routes.get("POST /api/job-action");
  createJob(store, "owned");
  createJob(store, "rejected");
  createJob(store, "unowned");
  createJob(store, "exec-job", { backend: "exec" });
  t.after(control.watchJobControls("owned", async ({ action }) => {
    assert.equal(action, "cancel");
    // Finishing may take longer than the separate acknowledgement deadline.
    await delay(1100);
    assert.equal(store.readJobSnapshot("owned").cancel_requested, undefined);
    return { job_id: "owned", status: "cancelled" };
  }));
  t.after(control.watchJobControls("rejected", () => { throw new Error("Owner rejected the request"); }));
  const cancel = (job_id) => post({ action: "cancel", job_id });
  const [owned, rejected, unowned, execJob] = await Promise.all([cancel("owned"), cancel("rejected"), cancel("unowned"), cancel("exec-job")]);
  assert.deepEqual(owned, { ok: true, job: { job_id: "owned", status: "cancelled" } });
  assert.deepEqual(rejected, { ok: false, error: "Owner rejected the request" });
  assert.equal(store.readJobSnapshot("rejected").status, "running");
  assert.equal(unowned.job.status, "cancelled");
  assert.equal(unowned.job.cancel_requested, true);
  assert.equal(execJob.job.status, "cancelled");

  let lateCalls = 0;
  const stop = control.watchJobControls("unowned", () => { lateCalls++; });
  t.after(stop);
  await delay(250);
  assert.equal(lateCalls, 0);
  assert.deepEqual(fs.readdirSync(controlsDir), []);
});

test("the control directory rejects unsafe IDs and prunes old control files outside job history", async (t) => {
  const staleName = `elsewhere.${randomUUID()}.result.tmp`;
  const { control, controlsDir, store } = await fixture(t, (directory) => {
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, staleName);
    fs.writeFileSync(file, "stale");
    const old = new Date(Date.now() - 120000);
    fs.utimesSync(file, old, old);
  });
  await assert.rejects(control.requestJobControl("../escape", "cancel"), /Invalid job_id/);
  assert.throws(() => control.watchJobControls("../escape", () => {}), /Invalid job_id/);

  createJob(store, "active");
  t.after(control.watchJobControls("active", ({ prompt }) => ({ prompt })));
  const first = control.requestJobControl("active", "steer", "first");
  const second = control.requestJobControl("active", "steer", "second");
  const jobIds = store.readJobPage({ scope: "all" }).jobs.map(({ job_id }) => job_id);
  assert.deepEqual(jobIds, ["active"]);
  assert.deepEqual(await Promise.all([first, second]), [{ prompt: "first" }, { prompt: "second" }]);
  assert.deepEqual(fs.readdirSync(controlsDir), []);
});
