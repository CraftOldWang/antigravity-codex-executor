import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const html = readFileSync(new URL("../sidecars/panel/index.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

// Run the panel's own script and drive the same requests and clicks as the sidecar.
function openPanel(conversationId = "conv") {
  const nodes = new Map();
  function element() {
    const listeners = new Map();
    return {
      classList: { add() {}, remove() {} },
      querySelectorAll: () => [],
      addEventListener(name, fn) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(fn);
      },
      dispatch(name, target = this) {
        for (const fn of listeners.get(name) || []) fn({ target });
      },
      setAttribute(name, value) { this[name] = value; },
      click() { if (!this.disabled) this.dispatch("click"); },
      change() { if (!this.disabled) this.dispatch("change"); },
    };
  }
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) {
    nodes.set(id, element());
  }
  const node = (id) => nodes.get(id);
  for (const id of ["effort-tabs", "subagent-effort-tabs"]) {
    const group = node(id);
    let tabs = [];
    Object.defineProperty(group, "innerHTML", {
      set(markup) {
        tabs = Array.from(markup.matchAll(/<button ([^>]*)>([^<]*)<\/button>/g), ([, attrs, textContent]) => {
          const attr = (name) => attrs.match(new RegExp(name + '="([^"]*)"'))?.[1];
          return {
            textContent, dataset: { effort: attr("data-effort") }, title: attr("title"),
            "aria-pressed": attr("aria-pressed"), disabled: /\bdisabled\b/.test(attrs),
            closest(selector) { return selector === "button[data-effort]" ? this : null; },
            click() { if (!this.disabled) group.dispatch("click", this); },
          };
        });
      },
    });
    group.querySelectorAll = () => tabs;
  }
  node("config").contains = () => false;
  node("cfg-threads").options = [{ value: "0" }];
  const requests = [];
  const clock = new Date(2026, 10, 27, 12, 0);
  class PanelDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock.getTime()])); }
  }
  vm.runInNewContext(script, {
    window: { sidecar: { conversationId, fetch: (url) => new Promise((resolve) => {
      const { pathname, searchParams } = new URL(url, "http://panel");
      requests.push({
        pathname,
        query: Object.fromEntries(searchParams),
        respond: (data) => resolve({ json: async () => ({ ok: true, ...data }) }),
      });
    }) } },
    document: {
      activeElement: { closest: () => null, matches: () => false },
      addEventListener() {},
      getElementById: node,
    },
    location: { search: "" },
    URLSearchParams, Date: PanelDate, TextEncoder, setInterval() {}, setTimeout() {}, clearTimeout() {},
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

test("the subagent model and effort controls render, save, and preserve values while off", async () => {
  const { node, requests, respond } = openPanel();
  const model = node("cfg-subagent-model");
  const tabs = () => node("subagent-effort-tabs").querySelectorAll("button");
  const codex_local = { available_models: ["gpt-6.3-astra", "gpt-6.2-sol"] };
  const settings = { subagent_policy: "auto", subagent_model: "team/model:v2", subagent_reasoning_effort: "medium" };
  await respond({ settings, codex_local });
  assert.match(html, /<label for="cfg-subagent-model">子代理模型<\/label>/);
  assert.match(html, /<span id="subagent-effort-label">子代理推理强度<\/span>/);
  assert.match(model.innerHTML, /^<option value="">跟随父模型<\/option>/);
  assert.match(model.innerHTML, /value="gpt-6\.3-astra".*value="gpt-6\.2-sol".*value="team\/model:v2"/);
  assert.equal(model.value, "team/model:v2");
  assert.deepEqual(tabs().map(({ textContent }) => textContent), ["默认", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
  assert.equal(tabs()[2]["aria-pressed"], "true");

  async function expectSave(patch) {
    assert.equal(requests.at(-1).pathname, "/api/settings");
    assert.deepEqual(requests.at(-1).query, patch);
    Object.assign(settings, patch);
    await respond({ settings, codex_local });
    assert.equal(node("saved-badge").textContent, "已保存");
  }

  model.value = "gpt-6.2-sol";
  model.change();
  await expectSave({ subagent_model: "gpt-6.2-sol" });
  tabs()[3].click();
  await expectSave({ subagent_reasoning_effort: "high" });
  assert.equal(tabs()[3]["aria-pressed"], "true");
  assert.equal(tabs()[2]["aria-pressed"], "false");

  const policy = node("cfg-subagent");
  policy.value = "off";
  policy.change();
  await expectSave({ subagent_policy: "off" });
  assert.equal(model.disabled, true);
  assert.ok(tabs().every((tab) => tab.disabled));
  assert.equal(model.value, "gpt-6.2-sol");
  assert.equal(tabs()[3]["aria-pressed"], "true");
  policy.value = "prefer";
  policy.change();
  await expectSave({ subagent_policy: "prefer" });
  assert.equal(model.disabled, false);
  assert.ok(tabs().every((tab) => !tab.disabled));

  model.value = "";
  model.change();
  await expectSave({ subagent_model: "" });
  tabs()[0].click();
  await expectSave({ subagent_reasoning_effort: "" });
  assert.equal(model.value, "");
  assert.equal(tabs()[0]["aria-pressed"], "true");
});

test("both effort groups follow model changes and retain selected uncached efforts", async () => {
  const { node, requests, respond } = openPanel();
  const main = "effort-tabs", child = "subagent-effort-tabs";
  const astra = "gpt-6.3-astra", sol = "gpt-6.2-sol";
  const levels = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"].map(
    (effort) => ({ effort, description: `Use "${effort}" <here>` }));
  const codex_local = {
    available_models: [astra, sol, "custom"],
    config_defaults: { model: astra },
    model_capabilities: {
      [astra]: { default_effort: "medium", levels },
      [sol]: { default_effort: "low", levels: levels.slice(0, -1) },
    },
    reasoning_efforts: ["low", "turbo"],
  };
  const settings = { model: "", subagent_model: "" };
  const tabs = (id) => node(id).querySelectorAll("button");
  const values = (id) => tabs(id).map((tab) => tab.dataset.effort);
  const selected = (id) => tabs(id).filter((tab) => tab["aria-pressed"] === "true").map((tab) => tab.dataset.effort);
  const save = async (id, key, value) => {
    const before = requests.length;
    if (id === main || id === child) {
      tabs(id).find((tab) => tab.dataset.effort === value).click();
    } else {
      node(id).value = value;
      node(id).change();
    }
    assert.equal(requests.length, before + 1);
    assert.deepEqual(requests.at(-1).query, { [key]: value });
    settings[key] = value;
    await respond({ settings, codex_local });
  };
  await respond({ settings, codex_local });
  const all = ["", ...levels.map(({ effort }) => effort)];
  for (const id of [main, child]) {
    assert.deepEqual(values(id), all);
    assert.deepEqual(selected(id), [""]);
    assert.equal(tabs(id).at(-1).title, "Use &quot;persistent&quot; &lt;here&gt;");
  }
  await save("cfg-model", "model", sol);
  assert.deepEqual(values(main), all.slice(0, -1));
  assert.deepEqual(values(child), all.slice(0, -1));
  await save("cfg-subagent-model", "subagent_model", astra);
  assert.deepEqual(values(child), all);
  assert.deepEqual(values(main), all.slice(0, -1));
  await save(child, "subagent_reasoning_effort", "persistent");
  await save("cfg-subagent-model", "subagent_model", "");
  assert.deepEqual(selected(child), ["persistent"]);
  await save(child, "subagent_reasoning_effort", "ultra");
  assert.deepEqual(values(child), all.slice(0, -1));
  await save("cfg-model", "model", "");
  await save(main, "reasoning_effort", "persistent");
  await save("cfg-model", "model", sol);
  assert.deepEqual(selected(main), ["persistent"]);
  assert.deepEqual(selected(child), ["ultra"]);
  await save("cfg-model", "model", "custom");
  assert.deepEqual(values(main), ["", "low", "turbo", "persistent"]);
  assert.deepEqual(values(child), ["", "low", "turbo", "ultra"]);

  const reloaded = openPanel();
  await reloaded.respond({ settings: { reasoning_effort: "future", subagent_reasoning_effort: "future-child" }, codex_local });
  for (const [id, expected] of [[main, "future"], [child, "future-child"]]) {
    const active = reloaded.node(id).querySelectorAll("button").filter((tab) => tab["aria-pressed"] === "true");
    assert.deepEqual(active.map((tab) => tab.dataset.effort), [expected]);
  }
});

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

test("cards show the child count and escape tooltip metadata, with a fallback for legacy children", async () => {
  const { node, respond } = openPanel();
  await respond({ jobs: [
    { job_id: "a", subagents: [
      { id: "child-a", nickname: "Averroes", agent_path: "/root/solver", model: "gpt-6.2-sol", status: "completed" },
      { id: 'child-"b', status: "<running>" },
      { id: "child-c", agent_path: "/root/other" },
    ] },
    { job_id: "b", subagents: [] },
    { job_id: "legacy" },
  ] });
  const cards = node("jobs-container").innerHTML;
  assert.deepEqual(cards.match(/子代理 ×\d+/g), ["子代理 ×3"]);
  assert.match(cards, /title="Averroes \/ \/root\/solver · gpt-6\.2-sol · completed\nchild-&quot;b · &lt;running&gt;\n\/root\/other"/);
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

test("legacy agy snapshots render read-only by worker or kind while Codex can resume", async () => {
  const job = { job_id: "history", session_id: "old-session", summary: "Saved reply", status: "completed" };
  for (const legacy of [{ worker: "agy", kind: "exec" }, { kind: "agy" }, { worker: "agy", status: "running" }]) {
    const { node, respond } = openPanel();
    await respond({ jobs: [{ ...job, ...legacy }] });
    const card = node("jobs-container").innerHTML;
    assert.match(card, /Saved reply/);
    assert.doesNotMatch(card, /data-resume|data-cancel|Codex 回复/);
  }
  const { node, respond } = openPanel();
  await respond({ jobs: [{ ...job, worker: "codex" }] });
  assert.match(node("jobs-container").innerHTML, /data-resume="codex resume old-session"/);
  assert.match(node("jobs-container").innerHTML, /Codex 回复/);
});
