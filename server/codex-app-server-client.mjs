import { createInterface } from "node:readline";

const CONTROL_TIMEOUT_MS = 5_000;

const HEADLESS_REJECTIONS = new Map([
  ["item/commandExecution/requestApproval", ["command execution approval is", "threadId"]],
  ["item/fileChange/requestApproval", ["file change approval is", "threadId"]],
  ["item/permissions/requestApproval", ["permissions approval is", "threadId"]],
  ["item/tool/requestUserInput", ["request_user_input is", "threadId"]],
  ["item/tool/call", ["dynamic tool calls are", "threadId"]],
  ["account/chatgptAuthTokens/refresh", ["chatgpt auth token refresh is"]],
  ["attestation/generate", ["attestation generation is"]],
  ["applyPatchApproval", ["apply_patch approval is", "conversationId"]],
  ["execCommandApproval", ["exec command approval is", "conversationId"]],
]);

// Mirror the upstream exec client's replies to requests that require interaction.
function headlessReply({ id, method, params }) {
  if (method === "mcpServer/elicitation/request") {
    const toolApproval = params?.mode === "form" && params._meta?.codex_approval_kind === "mcp_tool_call";
    return {
      id,
      result: {
        action: "cancel",
        content: null,
        _meta: toolApproval ? { codex_approval_cancellation_reason: "non_interactive" } : null,
      },
    };
  }

  const rejection = HEADLESS_REJECTIONS.get(method);
  if (!rejection) {
    return { id, error: { code: -32601, message: `Unsupported Codex app-server request: ${method}` } };
  }
  const [operation, threadField] = rejection;
  const threadId = threadField && params?.[threadField];
  const context = typeof threadId === "string" ? ` for thread \`${threadId}\`` : "";
  return { id, error: { code: -32000, message: `${operation} not supported in exec mode${context}` } };
}

export function textInput(prompt) {
  return [{ type: "text", text: prompt, text_elements: [] }];
}

export class AppServerClient {
  #stdin;
  #onNotification;
  #onDisconnect;
  #nextId = 0;
  #pending = new Map();
  #closedError;

  constructor(child, onNotification, onDisconnect) {
    this.#stdin = child.stdin;
    this.#onNotification = onNotification;
    this.#onDisconnect = onDisconnect;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false });
    lines.on("line", (line) => this.#handleLine(line));
    lines.on("error", (error) => this.#stop(error));
    lines.on("close", () => this.#stop(new Error("Codex app-server closed stdout")));
    child.stdin.on("error", (error) => this.#stop(error));
    child.once("error", (error) => this.#stop(error));
    child.once("close", (code, signal) => {
      this.#stop(new Error(`Codex app-server exited (${signal ?? `code ${code}`})`));
    });
  }

  async initialize() {
    const result = await this.request("initialize", {
      clientInfo: { name: "codex-executor", title: "Codex Executor", version: "2.0.0" },
      capabilities: { experimentalApi: true, requiredHumanApproval: false, requestAttestation: false },
    });
    await this.#write({ method: "initialized" });
    return result;
  }

  async request(method, params, timeoutMs = 30_000) {
    if (this.#closedError) throw this.#closedError;
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#takePending(id)?.reject(new Error(`Codex app-server ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.#pending.set(id, { method, resolve, reject, timer });
      this.#write({ id, method, params }).catch((error) => this.#takePending(id)?.reject(error));
    });
  }

  async steer(threadId, turnId, prompt) {
    return this.request("turn/steer", { threadId, expectedTurnId: turnId, input: textInput(prompt) }, CONTROL_TIMEOUT_MS);
  }

  async interrupt(threadId, turnId) {
    return this.request("turn/interrupt", { threadId, turnId }, CONTROL_TIMEOUT_MS);
  }

  close() {
    this.#stop(new Error("Codex app-server client closed"), false);
  }

  async #write(message) {
    if (this.#closedError) throw this.#closedError;
    const line = `${JSON.stringify(message)}\n`;
    await new Promise((resolve, reject) => {
      this.#stdin.write(line, (error) => {
        if (error) reject(error);
        else resolve();
      });
    }).catch((error) => {
      this.#stop(error);
      throw error;
    });
  }

  #takePending(id) {
    const pending = this.#pending.get(id);
    if (!pending) return undefined;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    return pending;
  }

  #handleLine(line) {
    if (this.#closedError) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) return;

    const { id, method, params, result, error } = message;
    const hasId = typeof id === "string" || Number.isSafeInteger(id);
    if (typeof method === "string") {
      if (hasId) {
        this.#write(headlessReply(message)).catch((error) => this.#stop(error));
      } else if (!Object.hasOwn(message, "id")) {
        try {
          this.#onNotification?.(method, params);
        } catch (error) {
          this.#stop(error instanceof Error ? error : new Error(String(error)));
        }
      }
      return;
    }

    const pending = this.#takePending(id);
    if (!pending) return;
    if (Object.hasOwn(message, "result") && !Object.hasOwn(message, "error")) {
      pending.resolve(result);
    } else if (!Object.hasOwn(message, "result") && Number.isInteger(error?.code) && typeof error.message === "string") {
      pending.reject(Object.assign(new Error(`Codex app-server ${pending.method}: ${error.message}`), {
        code: error.code,
        data: error.data,
      }));
    } else {
      pending.reject(new Error(`Invalid Codex app-server response to ${pending.method}`));
    }
  }

  #stop(error, disconnected = true) {
    if (this.#closedError) return;
    this.#closedError = error;
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.#pending.clear();
    if (this.#stdin.writable) this.#stdin.end();
    if (disconnected) this.#onDisconnect?.(error);
  }
}
