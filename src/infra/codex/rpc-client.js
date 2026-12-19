const { spawn } = require("child_process");
const { StringDecoder } = require("string_decoder");
const os = require("os");
const WebSocket = require("ws");
const { normalizeLogLevel, shouldLogCodexTraffic } = require("../../shared/log-level");

const IS_WINDOWS = os.platform() === "win32";
const DEFAULT_CODEX_COMMAND = "codex";
const WINDOWS_EXECUTABLE_SUFFIX_RE = /\.(cmd|exe|bat)$/i;
const CODEX_CLIENT_INFO = {
  name: "codex_im_agent",
  title: "Agent Bridge",
  version: "0.2.0",
};

class CodexRpcClient {
  constructor({
    endpoint = "",
    env = process.env,
    codexCommand = "",
    appServerProfile = "",
    spawnArgs = [],
    extraModels = [],
    modelDisplayPrefix = "",
    logLevel = "normal",
    requestTimeoutMs = 45000,
    turnStartTimeoutMs = 60000,
    onTransportFailure = null,
  }) {
    this.endpoint = endpoint;
    this.env = env;
    this.detailedSummary = env.AGENT_BRIDGE_CODEX_REASONING_SUMMARY === "detailed";
    this.codexCommand = codexCommand || resolveDefaultCodexCommand(env);
    this.appServerProfile = normalizeNonEmptyString(appServerProfile);
    this.spawnArgs = normalizeSpawnArgs(spawnArgs);
    this.extraModels = normalizeModelIds(extraModels);
    this.modelDisplayPrefix = normalizeModelDisplayPrefix(modelDisplayPrefix);
    this.logLevel = normalizeLogLevel(logLevel);
    this.requestTimeoutMs = requestTimeoutMs;
    this.turnStartTimeoutMs = turnStartTimeoutMs;
    this.onTransportFailure = typeof onTransportFailure === "function" ? onTransportFailure : null;
    this.transportFailureNotified = false;
    this.mode = endpoint ? "websocket" : "spawn";
    this.socket = null;
    this.child = null;
    this.stdoutBuffer = "";
    this.pending = new Map();
    this.isReady = false;
    this.messageListeners = new Set();
  }

  async connect() {
    if (this.mode === "websocket") {
      await this.connectWebSocket();
      return;
    }

    await this.connectSpawn();
  }

  async connectSpawn() {
    const commandCandidates = buildCodexCommandCandidates(this.codexCommand);
    let child = null;
    let lastError = null;
    let selectedCommand = "";

    for (const command of commandCandidates) {
      try {
        const spawnSpec = buildSpawnSpec(command, this.appServerProfile, this.spawnArgs);
        child = spawn(spawnSpec.command, spawnSpec.args, {
          env: { ...this.env },
          stdio: ["pipe", "pipe", "pipe"],
          shell: false,
        });
        selectedCommand = command;
        child.once("spawn", () => {
          console.log(`[codex-im] spawned Codex app-server via ${spawnSpec.command} ${spawnSpec.args.join(" ")}`);
        });
        break;
      } catch (error) {
        lastError = error;
        if (error?.code !== "ENOENT" && error?.code !== "EINVAL") {
          throw error;
        }
      }
    }

    if (!child) {
      const attempted = commandCandidates.join(", ");
      const detail = lastError?.message ? `: ${lastError.message}` : "";
      throw new Error(`Unable to spawn Codex app-server. Tried ${attempted}${detail}. You can override with AGENT_BRIDGE_CODEX_COMMAND.`);
    }

    this.child = child;
    this.transportFailureNotified = false;

    child.on("error", (error) => {
      if (this.child !== child) {
        return;
      }
      this.isReady = false;
      this.rejectAllPending(error);
      this.notifyTransportFailure(error, "spawn-error");
      console.error(`[codex-im] failed to spawn Codex app-server via ${selectedCommand || this.codexCommand}: ${error.message}`);
    });

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    child.stdout.on("data", (chunk) => {
      this.stdoutBuffer += stdoutDecoder.write(chunk);
      const lines = this.stdoutBuffer.split("\n");
      this.stdoutBuffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        this.handleIncoming(trimmed);
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = stderrDecoder.write(chunk).trim();
      if (text) {
        console.error(`[codex-im] codex stderr: ${text}`);
      }
    });

    child.stdin.on("error", (error) => {
      if (this.child !== child) {
        return;
      }
      this.isReady = false;
      this.rejectAllPending(error);
      this.notifyTransportFailure(error, "stdin-error");
      console.error(`[codex-im] Codex app-server stdin failed: ${error.message}`);
    });

    child.on("close", (code) => {
      if (this.child !== child) {
        return;
      }
      this.isReady = false;
      this.rejectAllPending(new Error(`Codex app-server exited with code ${code}`));
      this.notifyTransportFailure(new Error(`Codex app-server exited with code ${code}`), "spawn-close");
      console.error(`[codex-im] codex app-server exited with code ${code}`);
    });
  }

  async restartSpawn({ appServerProfile = "" } = {}) {
    if (this.mode === "websocket") {
      throw new Error("Cannot restart external Codex websocket endpoint from codex-im");
    }
    this.appServerProfile = normalizeNonEmptyString(appServerProfile);
    this.isReady = false;
    this.rejectAllPending(new Error("Codex app-server restarting"));
    if (this.child) {
      const child = this.child;
      this.child = null;
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        child.once("close", finish);
        child.once("exit", finish);
        try {
          child.kill("SIGTERM");
        } catch {
          finish();
        }
        setTimeout(finish, 3000);
      });
    }
    this.stdoutBuffer = "";
    await this.connectSpawn();
    await this.initialize();
  }

  async connectWebSocket() {
    await new Promise((resolve, reject) => {
      const socket = new WebSocket(this.endpoint);
      this.socket = socket;
      this.transportFailureNotified = false;
      let opened = false;

      socket.on("open", () => {
        opened = true;
        resolve();
      });
      socket.on("error", (error) => {
        this.isReady = false;
        if (!opened) {
          reject(error);
          return;
        }
        this.rejectAllPending(error);
        this.notifyTransportFailure(error, "websocket-error");
      });
      socket.on("message", (chunk) => {
        const message = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (message.trim()) {
          this.handleIncoming(message);
        }
      });
      socket.on("close", () => {
        this.isReady = false;
        const error = new Error("Codex websocket closed");
        this.rejectAllPending(error);
        this.notifyTransportFailure(error, "websocket-close");
      });
    });
  }

  onMessage(listener) {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  notifyTransportFailure(error, source) {
    if (this.transportFailureNotified || !this.onTransportFailure) {
      return;
    }
    this.transportFailureNotified = true;
    try {
      this.onTransportFailure({ error, source });
    } catch (callbackError) {
      console.error(`[codex-im] transport failure callback failed: ${callbackError.message}`);
    }
  }

  async initialize() {
    if (this.isReady) {
      return;
    }

    await this.sendRequest("initialize", {
      clientInfo: CODEX_CLIENT_INFO,
      capabilities: {
        experimentalApi: true,
      },
    });
    await this.sendNotification("initialized", null);
    this.isReady = true;
  }

  async sendUserMessage({
    threadId,
    text,
    attachments = [],
    model = null,
    effort = null,
    accessMode = null,
    workspaceRoot = "",
  }) {
    const input = buildTurnInputPayload(text, attachments);
    return threadId
      ? this.sendRequest(
        "turn/start",
        buildTurnStartParams({
          threadId,
          input,
          model: toBackendModel(model, this.modelDisplayPrefix),
          effort,
          detailedSummary: this.detailedSummary,
          accessMode,
          workspaceRoot,
        })
      )
      : this.sendRequest("thread/start", { input });
  }

  async steerTurn({
    threadId,
    expectedTurnId,
    text,
    attachments = [],
    clientUserMessageId = "",
  }) {
    const normalizedThreadId = normalizeNonEmptyString(threadId);
    const normalizedExpectedTurnId = normalizeNonEmptyString(expectedTurnId);
    const input = buildTurnInputPayload(text, attachments);
    if (!normalizedThreadId) {
      throw new Error("turn/steer requires a non-empty threadId");
    }
    if (!normalizedExpectedTurnId) {
      throw new Error("turn/steer requires a non-empty expectedTurnId");
    }
    if (!input.length) {
      throw new Error("turn/steer requires non-empty input");
    }

    const params = {
      threadId: normalizedThreadId,
      expectedTurnId: normalizedExpectedTurnId,
      input,
    };
    const normalizedModel = normalizeNonEmptyString(arguments[0]?.model);
    if (normalizedModel) {
      params.model = toBackendModel(normalizedModel, this.modelDisplayPrefix);
    }
    const normalizedClientUserMessageId = normalizeNonEmptyString(clientUserMessageId);
    if (normalizedClientUserMessageId) {
      params.clientUserMessageId = normalizedClientUserMessageId;
    }
    return this.sendRequest("turn/steer", params);
  }

  async startThread({ cwd, model = null } = {}) {
    const params = buildStartThreadParams(cwd);
    const normalizedModel = normalizeNonEmptyString(model);
    if (normalizedModel) {
      params.model = toBackendModel(normalizedModel, this.modelDisplayPrefix);
    }
    if (this.detailedSummary) {
      params.config = { ...params.config, model_supports_reasoning_summaries: true };
    }
    return this.sendRequest("thread/start", params);
  }

  async resumeThread({ threadId, model = null } = {}) {
    const normalizedThreadId = normalizeNonEmptyString(threadId);
    if (!normalizedThreadId) {
      throw new Error("thread/resume requires a non-empty threadId");
    }
    const params = { threadId: normalizedThreadId };
    const normalizedModel = normalizeNonEmptyString(model);
    if (normalizedModel) {
      params.model = toBackendModel(normalizedModel, this.modelDisplayPrefix);
    }
    if (this.detailedSummary) {
      params.config = { ...params.config, model_supports_reasoning_summaries: true };
    }
    return this.sendRequest("thread/resume", params);
  }

  async listThreads({ cursor = null, limit = 100, sortKey = "updated_at" } = {}) {
    return this.sendRequest("thread/list", buildListThreadsParams({
      cursor,
      limit,
      sortKey,
    }));
  }

  async listModels() {
    const response = await this.sendRequest("model/list", {});
    const data = Array.isArray(response?.result?.data)
      ? response.result.data
      : Array.isArray(response?.data)
        ? response.data
        : [];
    const known = new Set(data.map((item) => normalizeNonEmptyString(item?.model || item?.id).toLowerCase()));
    const extra = this.extraModels
      .filter((model) => !known.has(model.toLowerCase()))
      .map((model) => ({ id: model, model, displayName: model }));
    const merged = mergeModelCatalog(data, extra)
      .map((model) => withDisplayPrefix(model, this.modelDisplayPrefix));
    if (Array.isArray(response?.result?.data)) {
      return { ...response, result: { ...response.result, data: merged } };
    }
    if (Array.isArray(response?.data)) {
      return { ...response, data: merged };
    }
    return { ...response, result: { ...(response?.result || {}), data: merged } };
  }

  async sendRequest(method, params, options = {}) {
    const id = createRequestId();
    const payload = JSON.stringify({ id, method, params });
    const timeoutMs = options.timeoutMs || this.getRequestTimeoutMs(method);

    const responsePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });

    logCodexOutboundMessage(`request:${method}`, payload, this.logLevel);
    try {
      this.sendRaw(payload);
    } catch (error) {
      const pending = this.pending.get(id);
      this.pending.delete(id);
      if (pending) {
        pending.reject(error);
      }
    }
    return responsePromise;
  }

  async sendNotification(method, params) {
    const payload = JSON.stringify({ method, params });
    logCodexOutboundMessage(`notification:${method}`, payload, this.logLevel);
    this.sendRaw(payload);
  }

  async sendResponse(id, result) {
    const payload = JSON.stringify({ id, result });
    logCodexOutboundMessage("response", payload, this.logLevel);
    this.sendRaw(payload);
  }

  sendRaw(payload) {
    if (this.mode === "websocket") {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
        throw new Error("Codex websocket is not connected");
      }
      this.socket.send(payload);
      return;
    }

    if (!this.child || !this.child.stdin.writable) {
      throw new Error("Codex process stdin is not writable");
    }
    this.child.stdin.write(`${payload}\n`);
  }

  handleIncoming(rawMessage) {
    const parsed = tryParseJson(rawMessage);
    if (!parsed) {
      logCodexParseFailure(rawMessage);
      return;
    }
    logCodexInboundMessage(parsed, this.logLevel);

    if (parsed && parsed.method) {
      for (const listener of this.messageListeners) {
        this.notifyMessageListener(listener, parsed);
      }
      return;
    }

    if (parsed && parsed.id != null) {
      if (!this.pending.has(String(parsed.id))) {
        console.warn(`[codex-im] codex<= response for unknown or timed-out request id=${parsed.id}`);
        return;
      }
      const { resolve, reject } = this.pending.get(String(parsed.id));
      this.pending.delete(String(parsed.id));
      if (parsed.error) {
        reject(new Error(parsed.error.message || "Codex RPC request failed"));
        return;
      }
      resolve(parsed);
      return;
    }

    for (const listener of this.messageListeners) {
      this.notifyMessageListener(listener, parsed);
    }
  }

  notifyMessageListener(listener, message) {
    try {
      const result = listener(message);
      if (result && typeof result.catch === "function") {
        result.catch((error) => {
          console.error(
            `[codex-im] Codex event listener rejected method=${message?.method || "-"}: ${formatError(error)}`
          );
        });
      }
    } catch (error) {
      console.error(
        `[codex-im] Codex event listener failed method=${message?.method || "-"}: ${formatError(error)}`
      );
    }
  }

  getRequestTimeoutMs(method) {
    if (method === "turn/start" || method === "turn/steer") {
      return this.turnStartTimeoutMs;
    }
    return this.requestTimeoutMs;
  }

  rejectAllPending(error) {
    if (!this.pending.size) {
      return;
    }
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const entry of pending) {
      entry.reject(error);
    }
  }
}

function createRequestId() {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function tryParseJson(rawMessage) {
  try {
    return JSON.parse(rawMessage);
  } catch {
    return null;
  }
}

function logCodexOutboundMessage(operation, payload, logLevel = "normal") {
  const parsed = tryParseJson(payload);
  if (!shouldLogCodexTraffic(parsed, logLevel)) {
    return;
  }
  try {
    const summary = summarizeRawCodexPayload(payload);
    console.log(`[codex-im] codex=> op=${operation} ${summary}`);
  } catch {
    console.log(`[codex-im] codex=> op=${operation} <unserializable payload>`);
  }
}

function logCodexInboundMessage(message, logLevel = "normal") {
  if (!shouldLogCodexTraffic(message, logLevel)) {
    return;
  }
  try {
    console.log(`[codex-im] codex<= ${summarizeCodexMessage(message)}`);
  } catch {
    console.log("[codex-im] codex<= <unserializable message>");
  }
}

function summarizeRawCodexPayload(payload) {
  const size = Buffer.byteLength(String(payload || ""), "utf8");
  const parsed = tryParseJson(payload);
  if (!parsed) {
    return `bytes=${size} <invalid JSON; content omitted>`;
  }
  return `${summarizeCodexMessage(parsed)} payloadBytes=${size}`;
}

function summarizeCodexMessage(message) {
  const parts = [];
  if (message?.id != null) {
    parts.push(`id=${message.id}`);
  }
  if (message?.method) {
    parts.push(`method=${message.method}`);
  }
  const params = message?.params || {};
  const result = message?.result || {};
  const threadId = params.threadId || result.thread?.id;
  const turnId = params.turnId;
  const itemId = params.itemId || message?.item?.id;
  if (threadId) {
    parts.push(`thread=${threadId}`);
  }
  if (turnId) {
    parts.push(`turn=${turnId}`);
  }
  if (itemId) {
    parts.push(`item=${itemId}`);
  }
  if (message?.error?.message) {
    parts.push(`error=${JSON.stringify(message.error.message)}`);
  }
  if (params?.error?.message) {
    parts.push(`paramsError=${JSON.stringify(String(params.error.message).slice(0, 300))}`);
  }
  if (params?.error?.additionalDetails) {
    parts.push(`paramsErrorDetails=${JSON.stringify(String(params.error.additionalDetails).slice(0, 300))}`);
  }
  if (result?.data && Array.isArray(result.data)) {
    parts.push(`resultItems=${result.data.length}`);
  }
  if (result?.thread?.turns && Array.isArray(result.thread.turns)) {
    parts.push(`turns=${result.thread.turns.length}`);
  }
  const bytes = Buffer.byteLength(JSON.stringify(message), "utf8");
  parts.push(`bytes=${bytes}`);
  return parts.length ? parts.join(" ") : `bytes=${bytes}`;
}

function logCodexParseFailure(rawMessage) {
  const bytes = Buffer.byteLength(String(rawMessage || ""), "utf8");
  console.warn(`[codex-im] codex<= [parse_failed] bytes=${bytes} content omitted`);
}

function resolveDefaultCodexCommand(env = process.env) {
  return normalizeNonEmptyString(env.AGENT_BRIDGE_CODEX_COMMAND)
    || normalizeNonEmptyString(env.CODEX_IM_CODEX_COMMAND)
    || DEFAULT_CODEX_COMMAND;
}

function buildCodexCommandCandidates(configuredCommand) {
  const explicit = normalizeNonEmptyString(configuredCommand);
  if (explicit) {
    if (!IS_WINDOWS) {
      return [explicit];
    }

    const candidates = [explicit];
    if (!WINDOWS_EXECUTABLE_SUFFIX_RE.test(explicit)) {
      candidates.push(`${explicit}.cmd`, `${explicit}.exe`, `${explicit}.bat`);
    }
    return [...new Set(candidates)];
  }

  if (IS_WINDOWS) {
    return [DEFAULT_CODEX_COMMAND, `${DEFAULT_CODEX_COMMAND}.cmd`, `${DEFAULT_CODEX_COMMAND}.exe`, `${DEFAULT_CODEX_COMMAND}.bat`];
  }

  return [DEFAULT_CODEX_COMMAND];
}

function buildSpawnSpec(command, appServerProfile = "", extraArgs = []) {
  const normalizedProfile = normalizeNonEmptyString(appServerProfile);
  const tailArgs = normalizeSpawnArgs(extraArgs);
  if (IS_WINDOWS) {
    const args = ["/c", command];
    if (normalizedProfile) {
      args.push("--profile", normalizedProfile);
    }
    args.push("app-server", ...tailArgs);
    return {
      command: "cmd.exe",
      args,
    };
  }

  const args = [];
  if (normalizedProfile) {
    args.push("--profile", normalizedProfile);
  }
  args.push("app-server", ...tailArgs);
  return {
    command,
    args,
  };
}

function normalizeSpawnArgs(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => (typeof item === "string" ? item : String(item ?? "")))
    .filter((item) => item.length > 0);
}

function normalizeNonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function normalizeModelIds(models) {
  if (!Array.isArray(models)) {
    return [];
  }
  const seen = new Set();
  const result = [];
  for (const model of models) {
    const normalized = normalizeNonEmptyString(model);
    const key = normalized.toLowerCase();
    if (!normalized || seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

function normalizeModelDisplayPrefix(value) {
  return normalizeNonEmptyString(value).replace(/\/+$/, "");
}

function withDisplayPrefix(model, prefix) {
  if (!prefix || !model || typeof model !== "object") {
    return model;
  }
  const rawModel = normalizeNonEmptyString(model.model || model.id);
  if (!rawModel) {
    return model;
  }
  const prefixWithSlash = `${prefix}/`;
  const alreadyPrefixed = rawModel.startsWith(prefixWithSlash);
  const displayId = alreadyPrefixed ? rawModel : `${prefixWithSlash}${rawModel}`;
  return {
    ...model,
    id: displayId,
    model: displayId,
  };
}

function mergeModelCatalog(data, extra) {
  const merged = [];
  const seen = new Set();
  for (const model of [...(Array.isArray(data) ? data : []), ...(Array.isArray(extra) ? extra : [])]) {
    const id = normalizeNonEmptyString(model?.model || model?.id);
    const key = id.toLowerCase();
    if (!id || seen.has(key)) {
      continue;
    }
    seen.add(key);
    merged.push(model);
  }
  return merged;
}

function toBackendModel(model, prefix) {
  const normalized = normalizeNonEmptyString(model);
  const normalizedPrefix = normalizeModelDisplayPrefix(prefix);
  if (!normalized || !normalizedPrefix) {
    return normalized;
  }
  const prefixWithSlash = `${normalizedPrefix}/`;
  return normalized.startsWith(prefixWithSlash)
    ? normalized.slice(prefixWithSlash.length)
    : normalized;
}

function buildStartThreadParams(cwd) {
  const normalizedCwd = normalizeNonEmptyString(cwd);
  return normalizedCwd ? { cwd: normalizedCwd } : {};
}

function buildListThreadsParams({ cursor, limit, sortKey }) {
  const params = { limit, sortKey };
  const normalizedCursor = normalizeNonEmptyString(cursor);

  if (normalizedCursor) {
    params.cursor = normalizedCursor;
  }

  return params;
}

function buildTurnInputPayload(text, attachments = []) {
  const normalizedText = normalizeNonEmptyString(text);
  const items = [];

  if (normalizedText) {
    items.push({
      type: "text",
      text: normalizedText,
    });
  }

  for (const attachment of normalizeImageAttachments(attachments)) {
    items.push({
      type: "localImage",
      path: attachment.filePath,
    });
  }

  return items;
}

function normalizeImageAttachments(attachments) {
  if (!Array.isArray(attachments)) {
    return [];
  }
  return attachments
    .filter((attachment) => attachment?.kind === "image"
      && attachment?.imageMode !== "path"
      && normalizeNonEmptyString(attachment.filePath))
    .map((attachment) => ({
      ...attachment,
      filePath: normalizeNonEmptyString(attachment.filePath),
    }));
}

function formatError(error) {
  if (error instanceof Error) {
    return error.stack || error.message;
  }
  return String(error);
}

function buildTurnStartParams({ threadId, input, model, effort, detailedSummary, accessMode, workspaceRoot }) {
  const params = { threadId, input };
  const normalizedModel = normalizeNonEmptyString(model);
  const normalizedEffort = normalizeNonEmptyString(effort);
  const normalizedAccessMode = normalizeAccessMode(accessMode);
  const executionPolicies = buildExecutionPolicies(normalizedAccessMode, workspaceRoot);
  if (normalizedModel) {
    params.model = normalizedModel;
  }
  if (normalizedEffort) {
    params.effort = normalizedEffort;
  }
  if (detailedSummary && normalizedAccessMode !== "group-readonly" && normalizedEffort !== "none") {
    params.summary = "detailed";
  }
  if (normalizedAccessMode) {
    params.accessMode = normalizedAccessMode;
  }
  params.approvalPolicy = executionPolicies.approvalPolicy;
  params.sandboxPolicy = executionPolicies.sandboxPolicy;
  return params;
}

function normalizeAccessMode(value) {
  const normalized = normalizeNonEmptyString(value).toLowerCase();
  if (normalized === "default") {
    return "current";
  }
  return (normalized === "full-access" || normalized === "group-readonly" || normalized === "bot-relay") ? normalized : "";
}

function buildExecutionPolicies(accessMode, workspaceRoot) {
  // 群聊强制只读沙箱：物理上禁止任何写/删/清空操作（read-only sandbox 直接拒绝写入）。
  // 这是对抗 prompt injection 的最硬防线，不依赖模型自觉。
  if (accessMode === "group-readonly" || accessMode === "bot-relay") {
    return {
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "readOnly", networkAccess: true },
    };
  }
  if (accessMode === "full-access") {
    return {
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
    };
  }
  const normalizedWorkspaceRoot = normalizeNonEmptyString(workspaceRoot);
  const sandboxPolicy = normalizedWorkspaceRoot
    ? {
      type: "workspaceWrite",
      writableRoots: [normalizedWorkspaceRoot],
      networkAccess: true,
    }
    : {
      type: "workspaceWrite",
      networkAccess: true,
    };
  return {
    approvalPolicy: "on-request",
    sandboxPolicy,
  };
}

module.exports = {
  CodexRpcClient,
  logCodexInboundMessage,
  logCodexOutboundMessage,
  shouldLogCodexTraffic,
  toBackendModel,
  withDisplayPrefix,
};
