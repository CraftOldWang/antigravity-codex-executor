import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const html = readFileSync(new URL("../sidecars/panel/index.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const childId = "01a2586b-8e7c-7c72-90f7-6500a0d0b60c";
const siblingId = "01a2586b-ab19-70f2-9169-6d870e153373";
const firstChild = `[data-subagent-id="${childId}"]`;
const groupSelector = '[data-section="subagents"]';
const settle = () => new Promise(setImmediate);

// Exercise the panel's delegated listeners using only the DOM operations they need.
function openPanel() {
  let container;
  let active;
  class Element {
    constructor(tag = "", parent = null) {
      this.tag = tag;
      this.parent = parent;
      this.attrs = new Map();
      this.dataset = {};
      this.children = [];
      this.listeners = new Map();
      this.classList = { add() {}, remove() {} };
      this.markup = "";
    }
    setAttribute(name, value) {
      this.attrs.set(name, value);
      if (name.startsWith("data-")) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[key] = value;
      }
    }
    hasAttribute(name) { return this.attrs.has(name); }
    matches(selector) {
      return selector.split(/,\s*/).some((pattern) => {
        if (pattern.startsWith(".")) return this.attrs.get("class")?.split(" ").includes(pattern.slice(1));
        if (!pattern.startsWith("[")) return this.tag === pattern;
        const [, name, value] = pattern.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
        return value === undefined ? this.hasAttribute(name) : this.attrs.get(name) === value;
      });
    }
    closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector) ?? null; }
    querySelectorAll(selector) {
      return this.children.flatMap((child) => [
        ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector),
      ]);
    }
    querySelector(selector) {
      const [first, rest] = selector.split(/ (.+)/);
      const result = this.querySelectorAll(first)[0];
      return (rest ? result?.querySelector(rest) : result) ?? null;
    }
    hasChildNodes() { return Boolean(this.markup); }
    addEventListener(name, handler) { this.listeners.set(name, handler); }
    click() {
      (this.listeners.get("click") || container.listeners.get("click"))?.({ target: this });
    }
    focus() { active = this; }
    setSelectionRange(start, end, direction) {
      Object.assign(this, { selectionStart: start, selectionEnd: end, selectionDirection: direction });
    }
    scrollIntoView() { this.scrolled = true; }
    get open() { return this.hasAttribute("open"); }
    set open(value) {
      if (this.open === value) return;
      if (value) this.setAttribute("open", "");
      else this.attrs.delete("open");
      queueMicrotask(() => container.listeners.get("toggle")?.({ target: this }));
    }
    get innerHTML() { return this.markup; }
    set innerHTML(markup) {
      this.markup = markup;
      this.children = [];
      if (this === container && active.closest(".job")) active = new Element();
      const stack = [{ element: this, start: 0 }];
      for (const match of markup.matchAll(/<(\/?)([a-z][\w-]*)([^>]*)>/gi)) {
        const [, close, tag, attributes] = match;
        if (close) {
          const { element, start } = stack.pop();
          element.markup = markup.slice(start, match.index);
          if (tag === "textarea") {
            const entities = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&#39;": "'" };
            element.value = element.markup.replace(/^\n/, "").replace(/&(?:lt|gt|amp|quot|#39);/g, (entity) => entities[entity]);
          }
        } else {
          const parent = stack.at(-1).element;
          const element = new Element(tag, parent);
          parent.children.push(element);
          for (const [, attr, value] of attributes.matchAll(/([^\s=]+)(?:="([^"]*)")?/g)) {
            element.setAttribute(attr, value ?? "");
          }
          element.disabled = element.hasAttribute("disabled");
          if (!["br", "hr", "img", "input", "wbr"].includes(tag)) {
            stack.push({ element, start: match.index + match[0].length });
          }
        }
      }
    }
  }

  const nodes = new Map(Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, new Element()]));
  container = nodes.get("jobs-container");
  active = new Element();
  const requests = [];
  let tick;
  vm.runInNewContext(script, {
    window: { sidecar: { conversationId: "conv", fetch: (url, options) => new Promise((resolve) => {
      const { pathname, searchParams } = new URL(url, "http://panel");
      requests.push({
        pathname, query: Object.fromEntries(searchParams), signal: options?.signal, method: options?.method,
        body: options?.body,
        respond(data) { resolve({ json: async () => ({ ok: true, ...data }) }); },
      });
    }) } },
    document: {
      get activeElement() { return active; },
      addEventListener() {},
      getElementById: (id) => nodes.get(id),
    },
    location: { search: "" }, URLSearchParams, TextEncoder, AbortController,
    setInterval(callback, interval) {
      assert.equal(interval, 1500);
      tick = callback;
    },
  });
  const detailRequests = () => requests.filter((request) => request.pathname === "/api/subagent");
  async function state(jobOverrides = {}) {
    const request = requests.at(-1);
    assert.equal(request.pathname, "/api/state");
    request.respond({
      active_conversation_id: "conv",
      jobs: [{ job_id: "job", status: "running", subagents: [
        { id: childId, nickname: "Averroes", agent_path: "/root/solver", model: "gpt-6.2-sol", status: "running" },
        { id: siblingId, nickname: "Sagan", status: "running" },
      ], ...jobOverrides }],
      counts: { current: 1, all: 1 },
      totals: { jobs: 1, running_jobs: 1, tokens: 0 },
      page: 1, total_pages: 1,
    });
    await settle();
  }
  return { container, state, detailRequests, tick, requests, active: () => active, node: (id) => nodes.get(id) };
}

test("steer preserves a draft and caret across polling, retries errors, and posts JSON", async () => {
  const { container, state, requests, tick, active, node } = openPanel();
  const job = { backend: "app-server", session_id: "thread", turn_id: "turn", subagents: [] };
  const form = () => container.querySelector("[data-steer-job]");
  const input = () => form().querySelector("textarea");
  const button = () => form().querySelector("button");
  const send = () => container.listeners.get("submit")({ target: form(), preventDefault() {} });
  await state(job);
  assert.equal(button().disabled, true);

  const draft = "\n第一行 <标签>\n第二行 & 补充 📋";
  input().value = draft;
  input().focus();
  input().setSelectionRange(3, 7, "backward");
  container.listeners.get("input")({ target: input() });
  const oldInput = input();
  tick();
  await state({ ...job, elapsed_seconds: 2 });
  assert.notEqual(input(), oldInput);
  assert.equal(input().value, draft);
  assert.equal(active(), input());
  assert.deepEqual([input().selectionStart, input().selectionEnd, input().selectionDirection], [3, 7, "backward"]);

  void send();
  const first = requests.at(-1);
  assert.equal(first.pathname, "/api/job-action");
  assert.equal(first.method, "POST");
  assert.deepEqual(first.query, {});
  assert.doesNotMatch(first.body, /[^\x00-\x7f]/);
  assert.deepEqual(JSON.parse(first.body), { action: "steer", job_id: "job", prompt: draft.trim() });
  void send();
  assert.equal(requests.at(-1), first);
  first.respond({ ok: false, error: "尝试失败" });
  await settle();
  assert.equal(input().value, draft);
  assert.equal(button().disabled, false);
  assert.match(node("jobs-error").textContent, /尝试失败/);

  const execution = container.querySelector('[data-section="execution"]');
  execution.open = true;
  await settle();
  void send();
  requests.at(-1).respond({ job: { job_id: "job", status: "running" } });
  await settle();
  await state({ ...job, elapsed_seconds: 3, recent_events: [
    { type: "steer", text: draft.trim() },
    { type: "auto_review", status: "approved", action: "Check <command>", risk_level: "low" },
  ] });
  assert.equal(input().value, "");
  assert.equal(button().disabled, true);
  assert.equal(active(), input());
  assert.match(container.innerHTML, /引导<\/span><span>第一行 &lt;标签&gt;\n第二行 &amp; 补充/);
  assert.match(container.innerHTML, /审批<\/span><span>已通过 · Check &lt;command&gt; · low/);
});

test("long Chinese steer instructions survive the Sidecar SDK's per-chunk decoding", async () => {
  const { container, state, requests } = openPanel();
  const job = { backend: "app-server", session_id: "thread", turn_id: "turn", subagents: [] };
  await state(job);
  const form = container.querySelector("[data-steer-job]");
  const input = form.querySelector("textarea");
  const prompt = '逐行核对“配置”📋，保留路径 C:\\项目\\文件 和字面量 \\u4e2d。\n'.repeat(2400) + "完成后报告结果。";
  input.value = prompt;
  container.listeners.get("input")({ target: input });
  const submitted = container.listeners.get("submit")({ target: form, preventDefault() {} });
  const request = requests.at(-1);
  const bytes = Buffer.from(request.body, "utf8");
  assert.ok(bytes.length > 128 * 1024);
  // sidecar_sdk 1.0.0 appends each Buffer directly to a string.
  let body = "";
  for (let i = 0; i < bytes.length; i += 4093) body += bytes.subarray(i, i + 4093);
  assert.deepEqual(JSON.parse(body), { action: "steer", job_id: "job", prompt });
  request.respond({ job: { job_id: "job", status: "running" } });
  await settle();
  await state(job);
  await submitted;
});

test("steering is available only for a running Codex app-server turn", async () => {
  const { container, state, tick } = openPanel();
  const job = { backend: "app-server", session_id: "thread", turn_id: "turn", subagents: [] };
  await state({ ...job, backend: "exec" });
  assert.equal(container.querySelector("[data-steer-job]"), null);
  for (const overrides of [{ worker: "agy" }, { turn_id: null }, { status: "completed" }]) {
    tick();
    await state({ ...job, ...overrides });
    assert.equal(container.querySelector("[data-steer-job]"), null);
  }
});

test("child detail loads on expansion, survives polling, and stops automatically at completion", async () => {
  const { container, state, detailRequests, tick, node } = openPanel();
  const child = () => container.querySelector(firstChild);
  const group = () => container.querySelector(groupSelector);
  const body = () => child().querySelector(".subagent-body");
  await state();
  assert.match(container.innerHTML, /子代理 ×2[\s\S]*子代理 \(2\)/);
  assert.match(child().innerHTML, /dot running[\s\S]*Averroes \/ \/root\/solver · gpt-6\.2-sol · 运行中/);
  assert.equal(group().open, false);
  assert.equal(child().open, false);
  tick();
  await state();
  assert.equal(detailRequests().length, 0);

  container.querySelector("[data-subagent-jump]").click();
  await settle();
  assert.equal(group().open, true);
  assert.equal(group().querySelector("summary").scrolled, true);
  assert.equal(detailRequests().length, 0);
  child().open = true;
  await settle();
  assert.deepEqual(detailRequests().map(({ query }) => query), [{ id: childId }]);
  const detail = {
    id: childId, status: "running", model: "gpt-6.2-sol", elapsed_seconds: 8.5,
    prompt: "**Review** retries.", summary: "",
    usage: { input_tokens: 683, cached_input_tokens: 512, output_tokens: 75 },
    events: [{ type: "command_execution", command: "node --test", exit_code: 3 }],
  };
  detailRequests()[0].respond({ detail });
  await settle();
  assert.match(body().innerHTML, /<strong>Review<\/strong>/);
  assert.match(body().innerHTML, /8\.5 秒 · 683 输入 · 512 缓存 · 75 输出 tokens/);
  assert.match(body().innerHTML, /node --test（退出码 3）/);
  child().querySelector('[data-part="prompt"]').querySelector("[data-view-toggle]").click();
  assert.match(child().querySelector('[data-part="prompt"]').querySelector(".md-content").innerHTML, /\*\*Review\*\*/);

  tick();
  await state({ elapsed_seconds: 9 });
  assert.equal(group().open, true);
  assert.equal(child().open, true);
  assert.match(body().innerHTML, /class="md-raw"[\s\S]*\*\*Review\*\*/);
  assert.deepEqual(detailRequests().map(({ query }) => query), [{ id: childId }, { id: childId }]);
  detailRequests()[1].respond({ detail: { ...detail, status: "completed", summary: "**Done** <script>" } });
  await settle();
  assert.match(child().querySelector("summary").innerHTML, /dot completed[\s\S]*已完成/);
  assert.match(body().innerHTML, /<strong>Done<\/strong> &lt;script&gt;/);

  tick();
  await state({ elapsed_seconds: 10 });
  assert.equal(detailRequests().length, 2);
  assert.match(body().innerHTML, /<strong>Done<\/strong>/);
  child().open = false;
  await settle();
  child().open = true;
  await settle();
  assert.equal(detailRequests().length, 2);
  body().querySelector("[data-subagent-refresh]").click();
  assert.equal(detailRequests().length, 3);
  detailRequests()[2].respond({ detail: { id: childId, archived: true } });
  await settle();
  assert.match(body().innerHTML, /详情已归档/);
  node("btn-refresh").click();
  await state();
  assert.deepEqual(detailRequests().map(({ query }) => query.id), Array(4).fill(childId));
});

test("closing a child or its group aborts in-flight work and ignores late responses", async () => {
  const { container, state, detailRequests, tick } = openPanel();
  const child = () => container.querySelector(firstChild);
  const group = () => container.querySelector(groupSelector);
  await state();
  group().open = true;
  child().open = true;
  await settle();
  const [first] = detailRequests();
  assert.ok(first);
  child().open = false;
  await settle();
  assert.equal(first.signal.aborted, true);
  first.respond({ detail: { id: childId, status: "completed", summary: "Stale result" } });
  tick();
  await state({ elapsed_seconds: 10 });
  assert.equal(detailRequests().length, 1);

  child().open = true;
  await settle();
  const second = detailRequests()[1];
  assert.ok(second);
  assert.doesNotMatch(child().querySelector(".subagent-body").innerHTML, /Stale result/);
  group().open = false;
  await settle();
  assert.equal(second.signal.aborted, true);
  tick();
  await state({ elapsed_seconds: 11 });
  assert.equal(detailRequests().length, 2);
  assert.equal(group().open, false);
});

test("a terminal job snapshot stops detail polling and a resumed child restarts it", async () => {
  const { container, state, detailRequests, tick } = openPanel();
  const child = () => container.querySelector(firstChild);
  const body = () => child().querySelector(".subagent-body");
  const agent = { id: childId, nickname: "Averroes", status: "completed" };
  await state();
  container.querySelector(groupSelector).open = true;
  child().open = true;
  await settle();
  detailRequests()[0].respond({ detail: { id: childId, status: "running", prompt: "Continue." } });
  await settle();

  tick();
  await state({ subagents: [agent] });
  assert.equal(detailRequests().length, 1);
  assert.match(body().innerHTML, /子代理已结束，刷新详情可查看最终记录/);
  body().querySelector("[data-subagent-refresh]").click();
  detailRequests()[1].respond({ detail: { id: childId, status: "completed", summary: "**Done**" } });
  await settle();
  assert.match(body().innerHTML, /<strong>Done<\/strong>/);

  tick();
  await state({ subagents: [{ ...agent, status: "running" }] });
  assert.equal(child().open, true);
  assert.equal(detailRequests().length, 3);
  assert.match(body().innerHTML, /正在加载详情/);
});
