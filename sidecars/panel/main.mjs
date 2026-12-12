// Sidecar backend for the Codex Executor visual panel.
// Serves the HTML panel and JSON APIs backed by `../../server/codex-shared.mjs`.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Response, SidecarApp } from "sidecar_sdk";
import { JOB_CONTROL_UNACKNOWLEDGED, requestJobControl } from "../../server/codex-job-control.mjs";
import {
  clearFinishedJobs,
  inspectCodexEnvironment,
  isLegacyJobSnapshot,
  readJobPage,
  readJobSnapshot,
  readPluginSettings,
  readSubagentDetail,
  requestJobCancel,
  savePluginSettings,
} from "../../server/codex-shared.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const app = new SidecarApp();

const ALLOWED_SETTINGS_KEYS = [
  "model",
  "add_custom_model",
  "reasoning_effort",
  "sandbox",
  "auto_review",
  "subagent_policy",
  "subagent_model",
  "subagent_reasoning_effort",
  "max_threads",
  "profile",
  "extra_config",
];

app.page("/", () => {
  const html = readFileSync(join(HERE, "index.html"), "utf8");
  return new Response(html, { contentType: "text/html" });
});

app.api(
  "/api/state",
  (data) => {
    try {
      const activeConversationId =
        (typeof data?.conversationId === "string" && data.conversationId.trim()) ||
        app.config?.conversationId ||
        "";
      return {
        ok: true,
        active_conversation_id: activeConversationId,
        settings: readPluginSettings(),
        codex_local: inspectCodexEnvironment(),
        ...readJobPage({
          conversationId: activeConversationId,
          scope: data?.scope,
          page: data?.page,
        }),
        updated_at: new Date().toISOString(),
      };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  },
  "GET",
);

app.api(
  "/api/subagent",
  async (data) => {
    try {
      const detail = await readSubagentDetail(data?.id);
      return detail ? { ok: true, detail } : { ok: false, error: "找不到该子代理的执行记录" };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  },
  "GET",
);

app.api(
  "/api/settings",
  (data) => {
    try {
      const patch = {};
      if (data && typeof data === "object") {
        for (const key of ALLOWED_SETTINGS_KEYS) {
          if (Object.prototype.hasOwnProperty.call(data, key)) {
            patch[key] = data[key];
          }
        }
      }
      if (patch.auto_review === "true" || patch.auto_review === "false") {
        patch.auto_review = patch.auto_review === "true";
      }
      const saved = savePluginSettings(patch);
      return {
        ok: true,
        settings: saved,
        codex_local: inspectCodexEnvironment(),
      };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  },
  "GET",
);

async function handleJobAction(data) {
  try {
    const action = data?.action;
    if (action === "cancel" || action === "steer") {
      const jobId = data?.job_id;
      const job = typeof jobId === "string" ? readJobSnapshot(jobId, { checkLiveness: false }) : null;
      if (!job) return { ok: false, error: "找不到该任务" };
      const runningAppServerJob = !isLegacyJobSnapshot(job) && job.status === "running" && job.backend === "app-server";
      if (action === "steer") {
        const prompt = typeof data?.prompt === "string" ? data.prompt.trim() : "";
        if (!prompt) return { ok: false, error: "请输入追加指令" };
        if (!runningAppServerJob || !job.session_id || !job.turn_id) {
          return { ok: false, error: "当前任务无法接收追加指令" };
        }
        return { ok: true, job: await requestJobControl(jobId, action, prompt) };
      }
      if (runningAppServerJob) {
        try {
          return { ok: true, job: await requestJobControl(jobId, action) };
        } catch (err) {
          if (err?.code !== JOB_CONTROL_UNACKNOWLEDGED) throw err;
        }
      }
      const cancelled = requestJobCancel(jobId);
      return cancelled ? { ok: true, job: cancelled } : { ok: false, error: "找不到该任务" };
    }
    if (action === "clear") {
      const convId = typeof data?.conversation_id === "string" ? data.conversation_id.trim() : "";
      clearFinishedJobs(convId);
      return { ok: true };
    }
    return { ok: false, error: "unknown action" };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

app.api("/api/job-action", handleJobAction, "POST");
app.api("/api/job-action", (data) => data?.action === "steer"
  ? { ok: false, error: "请使用 POST 提交追加指令" }
  : handleJobAction(data), "GET");

app.run();
