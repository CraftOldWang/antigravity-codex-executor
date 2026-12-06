// Sidecar backend for the Codex Executor visual panel.
// Serves the HTML panel and JSON APIs backed by `../../server/codex-shared.mjs`.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Response, SidecarApp } from "sidecar_sdk";
import {
  clearFinishedJobs,
  inspectCodexEnvironment,
  readJobPage,
  readPluginSettings,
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

app.api(
  "/api/job-action",
  (data) => {
    try {
      const action = data?.action;
      if (action === "cancel" && data?.job_id) {
        const job = requestJobCancel(data.job_id);
        if (!job) {
          return { ok: false, error: `Unknown job_id: ${data.job_id}` };
        }
        return { ok: true, job };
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
  },
  "GET",
);

app.run();
