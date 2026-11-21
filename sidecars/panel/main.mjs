// Sidecar backend for the Codex Executor visual panel.
// Serves the HTML panel and JSON APIs backed by `../../server/codex-shared.mjs`.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Response, SidecarApp } from "sidecar_sdk";
import {
  clearFinishedJobs,
  inspectCodexEnvironment,
  listJobSnapshots,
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
  () => {
    try {
      return {
        ok: true,
        settings: readPluginSettings(),
        codex_local: inspectCodexEnvironment(),
        jobs: listJobSnapshots(15),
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
        clearFinishedJobs();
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
