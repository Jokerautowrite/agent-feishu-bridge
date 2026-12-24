"use strict";

const net = require("net");
const { StringDecoder } = require("string_decoder");
const os = require("os");
const { normalizeLogLevel, shouldLogCodexTraffic } = require("../../shared/log-level");

const DEFAULT_SOCKET_PATH =
  process.env.CHUANG_OS_SOCKET ||
  (os.platform() === "win32"
    ? ""
    : `/run/user/${process.getuid?.() || 1000}/chuang-os/app-server.sock`);

const CLIENT_INFO = Object.freeze({
  name: "codex_im_agent",
  title: "Agent Bridge (chuang-os)",
  version: "0.2.0",
});

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function defaultSocketPath(env = process.env) {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  return nonEmptyString(env.CHUANG_OS_SOCKET)
    || (os.platform() === "win32" ? "" : `/run/user/${uid}/chuang-os/app-server.sock`)
    || DEFAULT_SOCKET_PATH;
}

function normalizeServerErrorMessage(rawMessage) {
  const msg = String(rawMessage || "chuang-os RPC error");
  // Align with thread-service.js shouldRecreateThread("unknown thread").
  if (msg.startsWith("unknown_thread:")) {
    return msg.replace(/^unknown_thread:/, "unknown thread:");
  }
  return msg;
}

function isNonChatModel(model) {
  const bare = String(model || "").split("/").pop().toLowerCase();
  return /^(?:gpt-image|dall-e|stable-diffusion|flux|imagen)(?:$|[-_.\d])/.test(bare);
}

function normalizeModelListResponse(response) {
  const rawList = Array.isArray(response?.result?.data)
    ? response.result.data
    : Array.isArray(response?.data)
      ? response.data
      : [];
  const models = [];
  const seen = new Set();
  for (const item of rawList) {
    const id = nonEmptyString(item?.model || item?.id);
    if (!id || isNonChatModel(id)) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    models.push({
      ...item,
      id,
      model: id,
      displayName: nonEmptyString(item?.displayName) || id,
    });
  }
  if (models.length && !models.some((m) => m.isDefault)) {
    models[0].isDefault = true;
  }
  return {
    ...(response && typeof response === "object" ? response : {}),
    result: {
      ...(response?.result && typeof response.result === "object" ? response.result : {}),
      data: models,
    },
    data: models,
    models,
  };
}

function buildInputItems(text, attachments = []) {
  const items = [];
  const body = nonEmptyString(text);
  const list = Array.isArray(attachments) ? attachments : [];
  const nativeImages = [];
  const fallbackPaths = [];
  for (const item of list) {
    const filePath = nonEmptyString(item?.filePath || item?.path);
    if (!filePath) continue;
    if (item?.kind === "image" && item?.imageMode !== "path") {
      nativeImages.push(filePath);
    } else {
      fallbackPaths.push(filePath);
    }
  }

  if (body) {
    items.push({ type: "text", text: body });
  }
  for (const filePath of nativeImages) {
    items.push({ type: "localImage", path: filePath });
  }
  if (fallbackPaths.length) {
    items.push({
      type: "text",
      text: `[附件]\n${fallbackPaths.map((p) => JSON.stringify(p)).join("\n")}`,
    });
  }
  return items;
}

/**
 * ChuangOsRpcClient —— 原生对接 chuang-os 异步 Unix Socket (JSON Lines) 的独立前端适配器。
 *
 * 与旧版 src/infra/chuang/ 完全隔离：
 * - 使用 CHUANG_OS_SOCKET（默认 /run/user/<uid>/chuang-os/app-server.sock）
 * - turn/start 毫秒级立即 ACK，无 150s 阻塞与旧配置耦合
 * - 支持 turn/guidance 原生尾部 SteerInjection 与 turn/interrupt 即时取消
 */
class ChuangOsRpcClient {
  constructor({
    env = process.env,
    socketPath = "",
    logLevel = "normal",
    requestTimeoutMs = 45_000,
    onTransportFailure = null,
  } = {}) {
    this.env = env;
    this.socketPath = nonEmptyString(socketPath) || defaultSocketPath(env);
    this.logLevel = normalizeLogLevel(logLevel);
    this.requestTimeoutMs = requestTimeoutMs;
    this.socket = null;
    this.buffer = "";
    this.nextId = 1;
    this.pending = new Map();
    this.isReady = false;
    this.listeners = new Set();
    this.closed = false;

    this.reconnectBaseDelayMs = 1000;
    this.reconnectMaxDelayMs = 8000;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.reconnectLoopRunning = false;
    this.reconnectWaiters = new Set();
    this.restarting = false;

    this.onTransportFailure =
      typeof onTransportFailure === "function" ? onTransportFailure : null;
    this.transportFailureNotified = false;
  }

  onMessage(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async connect() {
    this.closed = false;
    await this.connectSocket();
  }

  async connectSocket() {
    if (!this.socketPath) {
      throw new Error("CHUANG_OS_SOCKET is not configured");
    }
    this.stopReconnectTimer();

    await new Promise((resolve, reject) => {
      const socket = net.connect(this.socketPath);
      this.socket = socket;
      let opened = false;

      socket.on("connect", () => {
        opened = true;
        this.reconnectAttempts = 0;
        this.transportFailureNotified = false;
        this.buffer = "";
        console.log(`[codex-im] connected to chuang-os socket ${this.socketPath}`);
        resolve();
      });

      const socketDecoder = new StringDecoder("utf8");
      socket.on("data", (chunk) => {
        this.buffer += socketDecoder.write(chunk);
        let newlineIdx;
        while ((newlineIdx = this.buffer.indexOf("\n")) !== -1) {
          const line = this.buffer.slice(0, newlineIdx).trim();
          this.buffer = this.buffer.slice(newlineIdx + 1);
          if (line) {
            this.handleLine(line);
          }
        }
      });

      socket.on("error", (err) => {
        if (this.socket === socket) {
          this.socket = null;
          this.isReady = false;
        }
        this.rejectPending(err);
        if (!opened) {
          reject(err);
          return;
        }
        this.notifyTransportFailure(err, "socket-error");
        this.scheduleReconnect();
      });

      socket.on("close", () => {
        if (this.socket === socket) {
          this.socket = null;
          this.isReady = false;
        }
        const closeErr = new Error("chuang-os socket closed");
        this.rejectPending(closeErr);
        if (!opened) {
          reject(closeErr);
          return;
        }
        if (!this.closed && !this.restarting) {
          this.notifyTransportFailure(closeErr, "socket-close");
          this.scheduleReconnect();
        }
      });
    });
  }

  notifyTransportFailure(error, source) {
    if (this.transportFailureNotified || !this.onTransportFailure) return;
    this.transportFailureNotified = true;
    try {
      this.onTransportFailure({ error, source });
    } catch (err) {
      console.error(`[codex-im] chuang-os onTransportFailure error: ${err?.message || err}`);
    }
  }

  rejectPending(error) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }

  stopReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  flushReconnectWaiters(ok, error = null) {
    for (const resolve of this.reconnectWaiters) {
      resolve({ ok, error });
    }
    this.reconnectWaiters.clear();
  }

  scheduleReconnect() {
    if (this.closed || this.restarting || this.reconnectLoopRunning || this.reconnectTimer) {
      return;
    }
    const delay = Math.min(
      this.reconnectBaseDelayMs * Math.pow(2, Math.min(this.reconnectAttempts, 6)),
      this.reconnectMaxDelayMs
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.runReconnectAttempt().catch((err) => {
        console.error(`[codex-im] chuang-os reconnect error: ${err?.message || err}`);
      });
    }, delay);
  }

  async runReconnectAttempt() {
    if (this.closed || this.reconnectLoopRunning) return;
    this.reconnectLoopRunning = true;
    try {
      await this.connectSocket();
      await this.initialize();
      this.flushReconnectWaiters(true);
    } catch (err) {
      this.flushReconnectWaiters(false, err);
      this.scheduleReconnect();
    } finally {
      this.reconnectLoopRunning = false;
    }
  }

  async ensureConnected(timeoutMs = 10_000) {
    if (this.isReady && this.socket && !this.socket.destroyed && this.socket.writable) {
      return;
    }
    if (!this.reconnectTimer && !this.reconnectLoopRunning && !this.socket) {
      this.scheduleReconnect();
    }
    await new Promise((resolve, reject) => {
      const waiter = ({ ok, error }) => {
        clearTimeout(timer);
        if (ok && this.isReady && this.socket && !this.socket.destroyed && this.socket.writable) {
          resolve();
        } else if (ok) {
          reject(new Error("chuang-os socket connected but not initialized"));
        } else {
          reject(error || new Error("chuang-os socket reconnect failed"));
        }
      };
      const timer = setTimeout(() => {
        this.reconnectWaiters.delete(waiter);
        reject(new Error("chuang-os socket reconnect timeout"));
      }, timeoutMs);
      this.reconnectWaiters.add(waiter);
    });
  }

  async restartSpawn() {
    this.restarting = true;
    this.stopReconnectTimer();
    try {
      this.isReady = false;
      if (this.socket) {
        try {
          this.socket.destroy();
        } catch {}
        this.socket = null;
      }
      await this.connectSocket();
      await this.initialize();
    } finally {
      this.restarting = false;
    }
  }

  close() {
    this.closed = true;
    this.stopReconnectTimer();
    this.flushReconnectWaiters(false, new Error("chuang-os client closed"));
    this.rejectPending(new Error("chuang-os client closed"));
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {}
      this.socket = null;
    }
    this.isReady = false;
  }

  disconnect() {
    this.close();
  }

  handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    if (shouldLogCodexTraffic(msg, this.logLevel)) {
      console.log(`[codex-im] chuang-os<= method=${msg?.method || "response"} id=${msg?.id ?? "-"}`);
    }

    if (msg && Object.prototype.hasOwnProperty.call(msg, "id") && !msg.method) {
      const entry = this.pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(normalizeServerErrorMessage(msg.error.message)));
        } else {
          entry.resolve(msg);
        }
      }
      return;
    }

    for (const listener of this.listeners) {
      try {
        listener(msg);
      } catch (err) {
        console.error(`[codex-im] chuang-os listener error: ${err?.message || err}`);
      }
    }
  }

  sendRaw(payload) {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) {
      throw new Error("chuang-os socket is not connected");
    }
    this.socket.write(`${payload}\n`);
  }

  async sendRequest(method, params = {}, options = {}) {
    if (method !== "initialize" && !this.isReady) {
      await this.ensureConnected();
    }
    const id = this.nextId++;
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : this.requestTimeoutMs;
    const payload = JSON.stringify({ id, method, params });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`chuang-os RPC timeout for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });

      try {
        this.sendRaw(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async sendNotification(method, params = null) {
    const payload = JSON.stringify({ method, params });
    this.sendRaw(payload);
  }

  async sendResponse(id, result = {}) {
    const payload = JSON.stringify({ id, result });
    this.sendRaw(payload);
  }

  async initialize() {
    if (this.isReady) return;
    await this.sendRequest("initialize", {
      clientInfo: CLIENT_INFO,
      capabilities: { experimentalApi: true },
    });
    await this.sendNotification("initialized", null);
    this.isReady = true;
  }

  async listModels() {
    const response = await this.sendRequest("model/list", {});
    return normalizeModelListResponse(response);
  }

  async startThread({ cwd } = {}) {
    const normalizedCwd = nonEmptyString(cwd);
    const response = await this.sendRequest("thread/start", normalizedCwd ? { cwd: normalizedCwd } : {});
    return {
      ...response,
      threadId: response?.result?.thread?.id || "",
    };
  }

  async resumeThread({ threadId } = {}) {
    const normalizedId = nonEmptyString(threadId);
    if (!normalizedId) {
      throw new Error("thread/resume requires a non-empty threadId");
    }
    return this.sendRequest("thread/resume", { threadId: normalizedId });
  }

  async listThreads({ cursor = null, limit = 100, sortKey = "updated_at" } = {}) {
    const params = { limit, sortKey };
    const normalizedCursor = nonEmptyString(cursor);
    if (normalizedCursor) params.cursor = normalizedCursor;
    return this.sendRequest("thread/list", params);
  }

  async sendUserMessage({
    threadId = null,
    text = "",
    attachments = [],
    model = null,
    effort = null,
    accessMode = null,
    workspaceRoot = "",
  } = {}) {
    const input = buildInputItems(text, attachments);
    if (!input.length) {
      throw new Error("turn/start requires non-empty input");
    }
    const params = { input };
    const normalizedTid = nonEmptyString(threadId);
    if (normalizedTid) params.threadId = normalizedTid;
    if (nonEmptyString(model)) {
      const selected = nonEmptyString(model);
      params.model = this.env.AGENT_BRIDGE_MODEL_GATEWAY_FILE
        ? selected.slice(selected.indexOf("/") + 1) : selected;
    }
    if (nonEmptyString(effort)) params.effort = nonEmptyString(effort);
    if (nonEmptyString(accessMode)) params.accessMode = nonEmptyString(accessMode);
    if (nonEmptyString(workspaceRoot)) params.workspaceRoot = nonEmptyString(workspaceRoot);
    return this.sendRequest("turn/start", params);
  }

  async steerTurn({
    threadId,
    expectedTurnId,
    text = "",
    attachments = [],
    clientUserMessageId = "",
  } = {}) {
    const normalizedTid = nonEmptyString(threadId);
    const normalizedTurnId = nonEmptyString(expectedTurnId);
    const body = nonEmptyString(text);
    const paths = (Array.isArray(attachments) ? attachments : [])
      .map((a) => nonEmptyString(a?.filePath || a?.path))
      .filter(Boolean);
    if (!normalizedTid) throw new Error("turn/guidance requires a non-empty threadId");
    if (!normalizedTurnId) throw new Error("turn/guidance requires a non-empty turnId");
    if (!body && !paths.length) {
      throw new Error("turn/guidance requires non-empty text or attachments");
    }
    const combined = [
      body,
      paths.length ? `[附件]\n${paths.map((p) => JSON.stringify(p)).join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const params = {
      threadId: normalizedTid,
      turnId: normalizedTurnId,
      text: combined,
    };
    if (nonEmptyString(clientUserMessageId)) {
      params.clientUserMessageId = nonEmptyString(clientUserMessageId);
    }
    return this.sendRequest("turn/guidance", params);
  }
}

module.exports = {
  ChuangOsRpcClient,
  CodexRpcClient: ChuangOsRpcClient,
  normalizeModelListResponse,
  normalizeServerErrorMessage,
};
