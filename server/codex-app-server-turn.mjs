import { AppServerClient, textInput } from "./codex-app-server-client.mjs";

// Thread totals are cumulative. A resume normally replays the prior turn's
// counters. When it doesn't, the first model response supplies its own delta.
function tokenCounts(value) {
  if (!value || !Number.isSafeInteger(value.inputTokens) || !Number.isSafeInteger(value.outputTokens)) return null;
  return {
    input_tokens: value.inputTokens,
    cached_input_tokens: value.cachedInputTokens ?? 0,
    output_tokens: value.outputTokens,
  };
}

function turnUsageTracker(resumed) {
  let baseline;
  return ({ total, last }, current) => {
    const counts = tokenCounts(total);
    if (!counts) return null;
    if (!current) {
      baseline = counts;
      return null;
    }
    if (resumed && !baseline) {
      const delta = tokenCounts(last);
      if (!delta) return null;
      baseline = {};
      for (const key of Object.keys(counts)) baseline[key] = Math.max(0, counts[key] - delta[key]);
    }
    for (const key of Object.keys(counts)) counts[key] = Math.max(0, counts[key] - (baseline?.[key] ?? 0));
    return { ...counts, total_tokens: counts.input_tokens + counts.output_tokens };
  };
}

async function latestThread(client, cwd) {
  const { data } = await client.request("thread/list", {
    cwd, limit: 1, sortKey: "updated_at", archived: false, currentAccountOnly: true,
    sourceKinds: ["cli", "vscode", "exec", "appServer"],
  });
  if (!data?.[0]?.id) throw new Error("No session found in this workspace for session_id='last'.");
  return data[0].id;
}

export async function startAppServerTurn(job, { sessionId, model, reviewTarget }, { onEvent, onUpdate, onComplete }) {
  const trackUsage = turnUsageTracker(Boolean(sessionId));
  const early = [];
  let starting = false;
  let pendingReview = Boolean(reviewTarget);

  function notify(method, params) {
    if (job.turnEnded || job.finalized || !params) return;
    if (method === "thread/started") {
      // A spawned agent may also announce its own thread.
      if (!job.session_id && !sessionId && params.thread?.id) job.session_id = params.thread.id;
      return;
    }
    if (!job.session_id || params.threadId !== job.session_id) return;
    if (!starting) {
      if (sessionId && method === "thread/tokenUsage/updated") trackUsage(params.tokenUsage, false);
      return;
    }
    // Notifications can share the stdout chunk containing the start response.
    // Only the returned turn ID is authoritative, even on a resumed thread.
    if (!job.turn_id) {
      early.push([method, params]);
      return;
    }
    const turnId = params.turnId ?? params.turn?.id;
    // If Git cannot resolve the review target, no turn task is created and
    // there will be no turn/completed. Upstream exec handles this error too.
    if (pendingReview && method === "error" && !params.willRetry && (!turnId || turnId === job.turn_id)) {
      onComplete({ status: "failed", error: params.error });
      return;
    }
    if (turnId !== job.turn_id) {
      if (sessionId && !job.usage && method === "thread/tokenUsage/updated") trackUsage(params.tokenUsage, false);
      return;
    }
    switch (method) {
      case "turn/started":
        break;
      case "thread/tokenUsage/updated":
        job.usage = trackUsage(params.tokenUsage, true) ?? job.usage;
        break;
      case "turn/completed":
        onComplete(params.turn);
        return;
      case "item/started":
      case "item/completed":
      case "item/autoApprovalReview/started":
      case "item/autoApprovalReview/completed":
      case "error":
        if (params.item?.type === "enteredReviewMode") pendingReview = false;
        onEvent(method, params);
        break;
      default:
        return;
    }
    onUpdate();
  }

  const client = new AppServerClient(job.child, notify, error => onComplete({ status: "failed", error }));
  job.client = client;
  await client.initialize();
  if (sessionId?.toLowerCase() === "last") job.session_id = await latestThread(client, job.cwd);
  const { sandbox, auto_review } = job.effective_config;
  const params = {
    cwd: job.cwd, sandbox,
    approvalPolicy: auto_review ? "on-request" : "never",
    approvalsReviewer: auto_review ? "auto_review" : "user",
    ...(model && { model }),
    ...(sessionId && { threadId: job.session_id, excludeTurns: true }),
  };
  const { thread } = await client.request(sessionId ? "thread/resume" : "thread/start", params);
  if (!thread?.id) throw new Error("Codex returned no thread ID.");
  job.session_id = thread.id;
  starting = true;
  const { turn } = reviewTarget
    ? await client.request("review/start", { threadId: thread.id, target: reviewTarget, delivery: "inline" })
    : await client.request("turn/start", { threadId: thread.id, input: textInput(job.prompt_full) });
  if (!turn?.id) throw new Error("Codex returned no turn ID.");
  job.turn_id = turn.id;
  onUpdate();
  for (const [method, params] of early) notify(method, params);
  early.length = 0;
}
