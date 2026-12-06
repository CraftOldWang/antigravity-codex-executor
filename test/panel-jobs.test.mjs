import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const html = readFileSync(new URL("../sidecars/panel/index.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

// Run the panel's own script and drive the same requests and clicks as the sidecar.
function openPanel(conversationId = "conv") {
  const nodes = new Map();
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) {
    const listeners = new Map();
    nodes.set(id, {
      classList: { add() {}, remove() {} },
      querySelectorAll: () => [],
      addEventListener: (name, fn) => listeners.set(name, fn),
      setAttribute(name, value) { this[name] = value; },
      click() { if (!this.disabled) listeners.get("click")?.(); },
    });
  }
  const node = (id) => nodes.get(id);
  const requests = [];
  const clock = new Date(2026, 10, 27, 12, 0);
  class PanelDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock.getTime()])); }
  }
  vm.runInNewContext(script, {
    window: { sidecar: { conversationId, fetch: (url) => new Promise((resolve) => {
      requests.push({
        query: Object.fromEntries(new URL(url, "http://panel").searchParams),
        respond: (data) => resolve({ json: async () => ({ ok: true, ...data }) }),
      });
    }) } },
    document: {
      activeElement: { closest: () => null, matches: () => false },
      addEventListener() {},
      getElementById: node,
    },
    location: { search: "" },
    URLSearchParams, Date: PanelDate, TextEncoder, setInterval() {},
  });

  async function respond(data, index = requests.length - 1) {
    requests[index].respond({
      active_conversation_id: conversationId,
      jobs: [],
      counts: { current: 0, all: 0 },
      totals: { jobs: 0, tracked_jobs: 0, running_jobs: 0, tokens: 0 },
      page: 1, total_pages: 1,
      ...data,
    });
    await new Promise(setImmediate);
  }
  return { node, requests, respond };
}

test("job cards format local start and finish times for today, history and overnight jobs", async () => {
  const { node, respond } = openPanel();
  const today = "2026-11-27T01:02:03";
  const earlier = "2026-11-15T17:59:59";
  await respond({ jobs: [
    { job_id: "today", started_at: today, finished_at: "2026-11-27T03:04:05", elapsed_seconds: 7322 },
    { job_id: "running", status: "running", started_at: today },
    { job_id: "earlier", started_at: earlier, finished_at: "2026-11-15T18:00:02" },
    { job_id: "overnight", started_at: "2026-11-26T23:59:59", finished_at: today },
    { job_id: "legacy", started_at: "invalid", finished_at: null },
  ] });
  const cards = node("jobs-container").innerHTML;
  assert.match(cards, /01:02:03 – 03:04:05/);
  assert.match(cards, /7322 秒/);
  assert.match(cards, /01:02:03 开始/);
  assert.match(cards, /11-15 17:59 – 18:00/);
  assert.match(cards, /11-26 23:59 – 11-27 01:02/);
  assert.doesNotMatch(cards, /Invalid Date|NaN|1970/);
});

test("cards show child count and escaped statuses only for jobs with subagents", async () => {
  const { node, respond } = openPanel();
  await respond({ jobs: [
    { job_id: "a", subagents: [
      { id: "child-a", status: "completed" },
      { id: 'child-"b', status: "<running>" },
    ] },
    { job_id: "b", subagents: [] },
    { job_id: "legacy" },
  ] });
  const cards = node("jobs-container").innerHTML;
  assert.deepEqual(cards.match(/子代理 ×\d+/g), ["子代理 ×2"]);
  assert.match(cards, /title="child-a · completed\nchild-&quot;b · &lt;running&gt;"/);
});

test("scope totals and navigation reflect the full history on every page", async () => {
  const { node, requests, respond } = openPanel();
  const history = {
    counts: { current: 201, all: 501 },
    totals: { jobs: 201, tracked_jobs: 200, running_jobs: 2, tokens: 12345 },
    total_pages: 3,
  };
  assert.deepEqual(requests[0].query, { conversationId: "conv", scope: "current", page: "1" });
  await respond(history);
  assert.equal(node("prev-page").disabled, true);
  assert.equal(node("next-page").disabled, false);
  node("next-page").click();
  assert.equal(requests[1].query.page, "2");
  await respond({ ...history, page: 2, jobs: [{ job_id: "cancelled", status: "cancelled",
    usage: { input_tokens: 33, cached_input_tokens: 4, output_tokens: 7, partial: true },
  }] });
  assert.match(node("jobs-container").innerHTML, /33 输入 · 7 输出/);
  assert.equal(node("total-tokens").textContent, "12.3k");
  assert.equal(node("usage-caption").textContent, "tokens · 201 个任务");
  assert.equal(node("running-count").textContent, "运行中 2");
  assert.equal(node("scope-all").textContent, "全部会话 (501)");
  assert.equal(node("page-indicator").textContent, "第 2 / 3 页");
  node("prev-page").click();
  assert.equal(requests[2].query.page, "1");
  node("scope-all").click();
  assert.deepEqual(requests[3].query, { conversationId: "conv", scope: "all", page: "1" });
  await respond({ ...history, page: 1, total_pages: 6,
    totals: { ...history.totals, jobs: 501, tokens: 36000 } });
  await respond(history, 2);
  assert.equal(node("scope-all")["aria-pressed"], "true");
  assert.equal(node("usage-caption").textContent, "tokens · 501 个任务");
  assert.equal(node("total-tokens").textContent, "36k");
  assert.equal(node("page-indicator").textContent, "第 1 / 6 页");
});

test("an unassociated current scope cannot clear global history", async () => {
  const { node, requests, respond } = openPanel("");
  await respond({ counts: { current: 0, all: 501 } });
  assert.equal(node("pagination").hidden, true);
  assert.equal(node("btn-clear-jobs").disabled, true);
  node("btn-clear-jobs").click();
  assert.equal(requests.length, 1);
});

test("reply labels identify Hydrogen and Codex workers", async () => {
  for (const [worker, label] of [["agy", "Hydrogen 回复"], ["codex", "Codex 回复"]]) {
    const { node, respond } = openPanel();
    await respond({ jobs: [{ job_id: worker, worker, summary: "done" }] });
    assert.ok(node("jobs-container").innerHTML.includes(label));
  }
});
