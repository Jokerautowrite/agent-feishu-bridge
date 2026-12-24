"use strict";
/**
 * OpencodeRpcClient —— 把 opencode serve 伪装成 Codex app-server
 *
 * 桥（agent-feishu-bridge）是 DDD 分层，domain/app/presentation 只认
 * infra 那套 JSON-RPC 契约。所以接入 opencode = 实现同一契约的另一个
 * infra 适配器，上层一行不用改（同 claude 适配器的做法）。
 *
 * 契约：
 *   出：thread/start · thread/resume · thread/list · model/list · turn/start
 *   入：turn/started · item/agentMessage/delta · item/started · item/completed
 *       · turn/completed · turn/failed · turn/cancelled · thread/tokenUsage/updated
 *
 * v2: native-v2.js handles /api/session, /prompt, /event and durable replies.
 * Legacy opencode serve 接口：
 *   POST /session                    → 建会话 {id}
 *   GET  /session                    → 会话列表（含 tokens/model/directory）
 *   POST /session/{id}/message       → 发消息 {parts:[{type:"text",text}]}
 *   GET  /event                      → SSE 全局事件流
 *
 * SSE 事件 → 契约映射：
 *   message.part.delta (field=text)         → 按片段类型分发正文或公开摘要增量
 *   message.part.updated (type=text, delta) → item/agentMessage/delta
 *   message.part.updated (type=reasoning)   → 推理摘要（reasoningTrace）
 *   message.part.updated (type=tool)        → item/started / item/completed
 *   message.part.updated (type=step-finish) → thread/tokenUsage/updated
 *   session.status (type=busy)              → turn/started
 *   session.status (type=idle)              → turn/completed
 *   POST 响应 info.tokens                    → thread/tokenUsage/updated
 */
const { NativeV2 } = require("./native-v2");
const { randomUUID } = require("crypto");
const os = require("os");
const { splitCacheUsage } = require("../../shared/cache-usage");

function positiveIntOrDefault(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const DEFAULT_SERVER_URL = process.env.OPENCODE_SERVER_URL || "http://127.0.0.1:4096";
const DEFAULT_AGENT = process.env.OPENCODE_AGENT || "build";
// 首个事件的等待上限：超过就认定后端没起来，主动失败而不是让人干等
const FIRST_EVENT_TIMEOUT_MS = Number(process.env.OPENCODE_BRIDGE_FIRST_EVENT_MS || 600000);
// 单轮总时长上限
const TURN_TIMEOUT_MS = Number(process.env.OPENCODE_BRIDGE_TURN_MS || 172800000);
// SDK SSE 最大重试次数：避免无限退避导致外层重连与 grace fail 永远失效
const SSE_MAX_RETRY_ATTEMPTS = positiveIntOrDefault(process.env.OPENCODE_BRIDGE_SSE_MAX_RETRIES, 3);
// 等待首条 SSE 事件就绪的上限，不超过首事件超时
const SSE_READY_TIMEOUT_MS = Math.min(
  positiveIntOrDefault(process.env.OPENCODE_BRIDGE_SSE_READY_TIMEOUT_MS, 15000),
  Math.max(1, FIRST_EVENT_TIMEOUT_MS)
);
const MAX_TEXT_BUFFER = 102_400;
const SUPPORTED_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

function isReadOnlyAccessMode(accessMode) {
  const normalized = String(accessMode || "").trim().toLowerCase();
  return normalized === "group-readonly" || normalized === "bot-relay";
}


function buildAuthHeaders(extra = {}) {
  const password = process.env.OPENCODE_SERVER_PASSWORD;
  if (!password) return { ...extra };
  const username = process.env.OPENCODE_SERVER_USERNAME || "opencode";
  const token = Buffer.from(`${username}:${password}`).toString("base64");
  return { ...extra, Authorization: `Basic ${token}` };
}


// ── 稳定性辅助 ──────────────────────────────────────
// POST 发送失败重试：opencode serve 偶发 fetch failed（连接被 reset），
// 直接失败会丢消息；这里做短退避重试，最多 3 次。
const POST_RETRIES = Number(process.env.OPENCODE_BRIDGE_POST_RETRIES || 3);
const POST_RETRY_BASE_MS = Number(process.env.OPENCODE_BRIDGE_POST_RETRY_BASE_MS || 800);
// POST 单次尝试的超时上限：serve 处理慢时避免无限挂起（默认 90s，可配）
const POST_TIMEOUT_MS = Number(process.env.OPENCODE_BRIDGE_POST_TIMEOUT_MS || 7200000);
async function postWithRetry(url, body, opts = {}) {
  const maxAttempts = opts.attempts ?? Math.max(1, POST_RETRIES);
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: buildAuthHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(body),
        signal: opts.signal || controller.signal,
      });
      clearTimeout(timer);
      return resp;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, POST_RETRY_BASE_MS * attempt));
      }
    }
  }
  throw lastErr;
}

// 把平铺 usage 包装成卡片端期望的 { last: {...}, modelContextWindow } 结构。
// 卡片 formatContextText 只认 tokenUsage.last.totalTokens + modelContextWindow，
// 平铺结构会让"📝 上下文 xx/xx (x%)"进度条行缺失。
function wrapUsageForCard(usage, modelContextWindow, turnCache) {
  const last = {
    inputTokens: Number(usage?.inputTokens || 0),
    outputTokens: Number(usage?.outputTokens || 0),
    reasoningTokens: Number(usage?.reasoningTokens || 0),
    totalTokens: Number(usage?.totalTokens || 0),
    reasoningOutputTokens: Number(usage?.reasoningOutputTokens || 0),
  };
  const out = { last };
  if (turnCache) out.turnCache = { ...turnCache };
  if (modelContextWindow > 0) out.modelContextWindow = modelContextWindow;
  return out;
}

function normalizeModelId(m) {
  const s = String(m || "").trim();
  if (!s) return "";
  // 剥掉 opencode 模型名可能带的 provider/variant 后缀段，如 "deepseek-v4-flash[max]"
  return s.replace(/\[[^\]]*\]\s*$/, "").trim();
}

function splitQualifiedModelId(m) {
  const id = normalizeModelId(m);
  const i = id.indexOf("/");
  if (i <= 0 || i === id.length - 1) return null;
  return {
    id,
    providerID: id.slice(0, i),
    modelID: id.slice(i + 1),
  };
}

async function fetchJson(url, timeoutMs, headers = {}) {
  const resp = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

// 从 provider 的 baseURL 动态拉 /v1/models（与 codex 桥 provider router 同一思路），
// 返回 [{ id, displayName, contextWindow }]。网关新上/改名的模型据此自动出现。
async function fetchProviderModelCatalog(baseURL, apiKey, timeoutMs = 6000) {
  if (!baseURL) return [];
  const url = `${String(baseURL).replace(/\/+$/, "")}/models`;
  const headers = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  try {
    const parsed = await fetchJson(url, timeoutMs, headers);
    const list = Array.isArray(parsed?.data)
      ? parsed.data
      : Array.isArray(parsed?.models)
        ? parsed.models
        : Array.isArray(parsed)
          ? parsed
          : [];
    return list
      .map((item) => ({
        id: normalizeModelId(item?.id || item?.model || ""),
        displayName: String(item?.display_name || item?.name || "").trim(),
        contextWindow: Number(
          item?.context_window || item?.max_input_tokens || item?.context_length || 0
        ),
      }))
      .filter((item) => item.id);
  } catch (e) {
    return [];
  }
}

// 网关错误可能包含请求和地址。只把允许展示的状态码或类别送到卡片。
function describeProviderFailure(error) {
  const message = String(error?.data?.message || error?.message || "");
  const code = String(error?.data?.statusCode || error?.status || "").match(/^[45]\d\d$/)?.[0]
    || message.match(/\bHTTP\s*([45]\d\d)\b/i)?.[1];
  if (code) return "HTTP " + code;
  if (error?.name === "ProviderAuthError") return "认证失败";
  if (/timed? ?out/i.test(message)) return "连接超时";
  if (error?.name === "MessageAbortedError") return "请求已中止";
  return "未收到有效响应";
}

function extractTextFromParts(parts) {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p) => p?.type === "text" && typeof p.text === "string" && p.text)
    .map((p) => p.text)
    .join("\n")
    .trim();
}

function extractUsageTokenCounts(info) {
  const tokens = info?.tokens || {};
  if (!tokens || typeof tokens !== "object") return null;
  const input = Number(tokens.input || 0);
  const output = Number(tokens.output || 0);
  const reasoning = Number(tokens.reasoning || 0);
  const total = Number(tokens.total || input + output);
  if (!input && !output && !total) return null;
  return { inputTokens: input, outputTokens: output, reasoningTokens: reasoning, totalTokens: total };
}

function findModelContextWindow(config, providerId, modelId) {
  const providers = config?.provider || {};
  const p = providers[providerId] || providers[String(providerId || "").toLowerCase()];
  const model = p?.models?.[modelId];
  const limit = model?.limit || {};
  const ctx = Number(limit.context || 0);
  if (ctx > 0) return ctx;
  const modelName = model?.name || "";
  for (const key of [modelId, `${providerId}/${modelId}`, modelName]) {
    if (!key) continue;
    for (const [pid, pv] of Object.entries(providers)) {
      const m = pv?.models?.[key];
      if (m?.limit?.context) return Number(m.limit.context);
    }
  }
  return 0;
}

class OpencodeRpcClient {
  constructor(opts = {}) {
    this.serverUrl = opts.serverUrl || DEFAULT_SERVER_URL;
    this.agent = opts.agent || DEFAULT_AGENT;
    this.logLevel = opts.logLevel || "normal";
    this.listeners = [];
    this.threads = new Map();        // threadId -> opencode sessionId + cwd
    this.running = new Map();        // sessionId -> active turn
    this.sessionDirs = new Map();    // sessionId -> directory（事件路由用）
    this.sseSubs = new Map();        // directory(""=serve根) -> { controller, stop, ready }
    this.sseStopped = false;
    this.connected = false;
    this.sseLoopStarted = false;
    this.serveRoot = "";           // opencode serve 启动目录（connect 时探测）
    this.sseMaxRetryAttempts = positiveIntOrDefault(opts.sseMaxRetryAttempts, SSE_MAX_RETRY_ATTEMPTS);
    this.sseReadyTimeoutMs = positiveIntOrDefault(opts.sseReadyTimeoutMs, SSE_READY_TIMEOUT_MS);
    this.sseReadyResolve = null;
    this.sseReady = new Promise((resolve) => { this.sseReadyResolve = resolve; });
    this.configCache = null;          // opencode /config 缓存
    this.configFetched = false;       // 是否已拉过 /config
    this.catalogDefault = splitQualifiedModelId(opts.defaultCodexModel);
    this.providerCatalogCache = new Map(); // providerId -> Map(modelId -> { displayName, contextWindow }) 动态目录
  }

  // ── 生命周期 ────────────────────────────────────────
  async connect() {
    this.log("connecting to opencode serve");
    await this.ping();
    this.connected = true;
    if (this.v2) {
      this.sseLoopStarted = true;
      await this.subscribeDirectory("");
      console.log("[opencode-im] OpenCode native v2 API connected");
      return true;
    }
    // 探测 serve 根目录：session 列表第一条的 directory 就是 serve 启动目录。
    // 用它作为根订阅的 key，避免 "" 和具体路径两套订阅收到同一事件（重复）。
    try {
      const rootSessions = await this.listThreads({ limit: 1 });
      const first = (rootSessions.result?.data || rootSessions.data || [])[0];
      this.serveRoot = first?.cwd || "";
    } catch (e) {
      this.serveRoot = "";
    }
    // 常驻 SSE 订阅必须在任何消息发出前就绪，否则会错过首轮 idle 事件。
    // 默认订阅 serve 根目录，bind 到其他目录时再按需订阅。
    if (!this.sseLoopStarted) {
      this.sseLoopStarted = true;
      // 根订阅的 key 统一用 serveRoot（具体路径），不要用 ""——
      // 否则 "" 和 serveRoot 两套订阅会同时收到 serve 根目录事件（重复）。
      const rootKey = this.serveRoot || "";
      // 跨机通用：不要硬编码某台机器的目录。额外预热目录由 env 指定
      // （OPENCODE_BRIDGE_PREWARM_DIRS，逗号分隔，可选），再做 os.homedir() 兜底，
      // 这样 grokbot/SER9/Oracle 三机同代码。
      const prewarm = String(process.env.OPENCODE_BRIDGE_PREWARM_DIRS || "")
        .split(",").map((s) => s.trim()).filter(Boolean);
      const dirs = new Set([rootKey, os.homedir(), ...prewarm]);
      // 把已有 session 的目录也预先订上，避免飞书首轮 turn 落在非 serveRoot 目录时错过 idle。
      try {
        const all = await this.listThreads({ limit: 50 });
        for (const th of (all.result?.data || all.data || [])) {
          if (th?.cwd) dirs.add(th.cwd);
        }
      } catch (_) {}
      for (const d of dirs) {
        this.subscribeDirectory(d || "").catch((error) => {
          console.error(`[opencode-im] SSE subscribe failed (${d || "<root>"}): ${error.message}`);
        });
      }
    }
    return true;
  }

  /**
   * 订阅一个目录的 SSE 事件流。directory="" 表示 serve 根目录（默认全局流）。
   * opencode 的 /event 按目录隔离：项目目录 session 的事件只在带
   * ?directory= 的订阅里出现。已订阅的目录直接复用。
   */
  async subscribeDirectory(directory, opts = {}) {
    const key = this.v2 ? "" : String(directory || "");
    if (this.sseSubs.has(key)) {
      return this.sseSubs.get(key);
    }
    let sdk;
    try {
      sdk = await import("@opencode-ai/sdk/v2");
    } catch (e) {
      console.error(`[opencode-im] @opencode-ai/sdk not found: ${e.message}`);
      return null;
    }
    const controller = new AbortController();
    let resolveSubReady = null;
    const readyPromise = opts.waitReady
      ? null
      : new Promise((resolve) => { resolveSubReady = resolve; });
    const sub = { controller, ready: readyPromise, stop: false };
    this.sseSubs.set(key, sub);

    const resolveWaiters = () => {
      if (resolveSubReady) {
        const r = resolveSubReady;
        resolveSubReady = null;
        r();
      }
      if (opts.waitReadyResolve) {
        const r = opts.waitReadyResolve;
        opts.waitReadyResolve = null;
        r();
      }
    };

    // 异步建立连接并迭代
    (async () => {
      try {
        const client = !this.v2 && sdk.createOpencodeClient({ baseUrl: this.serverUrl, headers: buildAuthHeaders() });
        const params = key ? { directory: key } : undefined;
        // 显式限制 SDK 内部重试次数，避免 while(true) 无限退避屏蔽外层重连与 grace fail
        const options = {
          signal: controller.signal,
          sseMaxRetryAttempts: this.sseMaxRetryAttempts,
          sseSleepFn: (ms) => this._sseSleep(ms, controller.signal),
        };
        const events = this.v2 ? await this.v2.events(options) : await client.event.subscribe(params, options);
        let streamActive = false;
        for await (const ev of events.stream) {
          if (sub.stop || this.sseStopped) break;
          // 只有收到真实 SSE 事件后才确认流活跃并清除宽限期失败定时器
          if (!streamActive) {
            streamActive = true;
            this.clearGraceFail(key);
            this.log(`opencode SSE stream connected (directory=${key || "<root>"})`);
            resolveWaiters();
            if (this.sseReadyResolve) {
              const r = this.sseReadyResolve;
              this.sseReadyResolve = null;
              r();
            }
          }
          if (this.v2) this.v2.handle(ev);
          else this.handleSseEvent(ev);
        }
        // SSE 流非正常结束：serve 可能 reset 了长连接。先触发重连，
        // 给一个 grace 期（默认 20s）等 idle 事件回来；期间若重连成功且收到
        // 对应 turn 的 idle 事件，turn 会正常 completeTurn。grace 期过后仍未
        // 恢复才 fail，避免"一断就全部失败"的糟糕体验。
        if (!sub.stop && !this.sseStopped) {
          this.scheduleResubscribe(key);
          this.scheduleGraceFail(key, "opencode SSE 连接中断且未在宽限期内恢复，请重试（连接非正常结束）。");
        }
        this.log(`opencode SSE stream ended (directory=${key || "<root>"})`);
      } catch (err) {
        if (!sub.stop && !this.sseStopped) {
          this.log(`opencode SSE subscribe error (${key || "<root>"}): ${err.message}; resubscribing`);
          this.scheduleResubscribe(key);
          this.scheduleGraceFail(key, `opencode SSE 订阅出错且未在宽限期内恢复（${err.message}），请重试。`);
        }
      } finally {
        resolveWaiters();
        if (this.sseSubs.get(key) === sub) {
          this.sseSubs.delete(key);
        }
      }
    })();

    return sub;
  }

  _sseSleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
      timer.unref?.();
    });
  }

  scheduleGraceFail(directory, reason) {
    if (this.v2) return; // Native turns reconcile against durable message history.
    const key = String(directory || "");
    if (!this._graceTimers) this._graceTimers = new Map();
    if (this._graceTimers.has(key)) return;
    const graceMs = Number(process.env.OPENCODE_BRIDGE_SSE_GRACE_MS || 20000);
    this.log(`opencode SSE stream paused (dir=${key || "<root>"}); waiting ${Math.round(graceMs / 1000)}s grace`);
    const timer = setTimeout(() => {
      this._graceTimers.delete(key);
      if (!this.sseStopped) {
        this.failAllRunning(reason, key);
      }
    }, graceMs);
    timer.unref?.();
    this._graceTimers.set(key, timer);
  }

  clearGraceFail(directory) {
    const key = String(directory || "");
    const timer = this._graceTimers?.get(key);
    if (timer) {
      clearTimeout(timer);
      this._graceTimers.delete(key);
    }
  }

  // 防抖重连：同一目录的多路断线事件只触发一路重连，避免并发订阅爆炸
  scheduleResubscribe(directory) {
    const key = String(directory || "");
    if (this._resubTimers && this._resubTimers.has(key)) return;
    if (!this._resubTimers) this._resubTimers = new Map();
    const timer = setTimeout(() => {
      this._resubTimers.delete(key);
      if (this.sseStopped) return;
      this.subscribeDirectory(key).catch((err) => {
        this.log("opencode SSE re-subscribe failed (" + (key || "<root>") + "): " + err.message);
      });
    }, 3000);
    timer.unref?.();
    this._resubTimers.set(key, timer);
  }

  async ping() {
    // A v2 server serves the web UI (HTTP 200 HTML) at legacy API paths.
    const probe = await fetch(`${this.serverUrl.replace(/\/$/, "")}/api/session?limit=1`, {
      headers: buildAuthHeaders(), redirect: "error", signal: AbortSignal.timeout(5000),
    });
    if (probe.ok && probe.headers.get("content-type")?.includes("application/json")) {
      if (!Array.isArray((await probe.json())?.data)) throw Error("Invalid OpenCode v2 session list");
      this.v2 ||= new NativeV2(this, buildAuthHeaders);
      return;
    }
    await probe.body?.cancel();
    if (this.v2 || ![200, 404].includes(probe.status)) throw Error(`OpenCode v2 unavailable: HTTP ${probe.status}`);
    const resp = await fetch(`${this.serverUrl}/config`, { headers: buildAuthHeaders(), signal: AbortSignal.timeout(5000) });
    await resp.body?.cancel();
    if (!resp.ok || !resp.headers.get("content-type")?.includes("application/json")) {
      throw new Error(`opencode serve unreachable: HTTP ${resp.status}`);
    }
  }

  async connectWebSocket() { return this.connect(); }
  async restartSpawn() { return this.connect(); }

  async initialize() {
    return { protocolVersion: "1", serverInfo: { name: "opencode-bridge", version: "0.1.0" } };
  }

  onMessage(listener) {
    if (typeof listener === "function") this.listeners.push(listener);
  }

  emit(method, params) {
    const msg = { jsonrpc: "2.0", method, params };
    for (const l of this.listeners) {
      try { l(msg); } catch (e) { console.error(`[opencode-im] listener error: ${e.message}`); }
    }
  }

  log(m) {
    if (this.logLevel === "verbose" || this.logLevel === "debug") console.log(`[opencode-im] ${m}`);
  }

  // ── 线程 ────────────────────────────────────────────
  rememberV2Session(session) {
    const cwd = session.location.directory;
    this.threads.set(session.id, { ...this.threads.get(session.id), sessionId: session.id, cwd });
    this.sessionDirs.set(session.id, cwd);
    return this.threadResponse(session.id);
  }

  async startThread({ cwd } = {}) {
    if (this.v2) return this.rememberV2Session(await this.v2.start(cwd));
    // opencode 的 POST /session 通过 query 参数 ?directory= 指定工作目录
    //（body 里的 cwd 会被忽略，实测 session.directory 会固定为 serve 启动目录）。
    const url = new URL(`${this.serverUrl}/session`);
    if (cwd) {
      url.searchParams.set("directory", cwd);
    }
    const resp = await fetch(url, {
      method: "POST",
      headers: buildAuthHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ title: "Feishu chat (agent-feishu-bridge)" }),
    });
    if (!resp.ok) {
      throw new Error(`opencode create session failed: HTTP ${resp.status}`);
    }
    const data = await resp.json();
    const sessionId = data?.id;
    if (!sessionId) {
      throw new Error("opencode create session returned no id");
    }
    const directory = cwd || data?.directory || "";
    const threadId = sessionId;
    this.threads.set(threadId, { sessionId, cwd: directory });
    this.sessionDirs.set(sessionId, directory);
    // 该目录如果还没订阅 SSE，立即订阅（opencode 事件按目录隔离）。
    // serve 根目录的会话用 serveRoot 作为 key，与 connect 里的根订阅保持一致。
    if (this.sseLoopStarted) {
      const subKey = directory || "";
      await this.subscribeDirectory(subKey).catch((err) => {
        this.log(`subscribe directory failed (${directory}): ${err.message}`);
      });
    }
    this.log(`thread/start → session ${sessionId} (dir=${directory || "<root>"})`);
    return this.threadResponse(threadId);
  }

  async resumeThread({ threadId }) {
    const normalized = String(threadId || "").trim();
    if (!normalized) throw new Error("thread/resume requires a non-empty threadId");
    if (this.v2) return this.rememberV2Session(await this.v2.resume(normalized));
    const resp = await fetch(`${this.serverUrl}/session/${normalized}`, { headers: buildAuthHeaders(), signal: AbortSignal.timeout(5000) });
    if (resp.status === 404) throw new Error(`opencode session not found: ${normalized}`);
    if (!resp.ok) throw new Error(`opencode get session failed: HTTP ${resp.status}`);
    const data = await resp.json();
    const directory = data?.directory || "";
    this.threads.set(normalized, { sessionId: normalized, cwd: directory });
    this.sessionDirs.set(normalized, directory);
    if (this.sseLoopStarted) {
      const subKey = directory || "";
      await this.subscribeDirectory(subKey).catch((err) => {
        this.log(`subscribe directory failed (${directory}): ${err.message}`);
      });
    }
    return this.threadResponse(normalized);
  }

  threadResponse(threadId) {
    const thread = { id: threadId, threadId };
    return { result: { thread, threadId }, thread, threadId };
  }

  async listThreads({ limit = 100 } = {}) {
    if (this.v2) {
      const data = await this.v2.list(limit);
      return { data, result: { data } };
    }
    // opencode 的 /session 列表只返回当前 directory 的 session。
    // 要列出所有目录的会话：查 serve 根目录 + 所有已知目录（bind 过的），合并去重。
    const directories = new Set([this.serveRoot || ""]);
    for (const dir of this.sessionDirs.values()) {
      if (dir) directories.add(dir);
    }
    const merged = new Map(); // id -> thread
    for (const dir of directories) {
      try {
        const url = new URL(`${this.serverUrl}/session`);
        url.searchParams.set("limit", String(limit));
        if (dir) url.searchParams.set("directory", dir);
        const resp = await fetch(url, { headers: buildAuthHeaders(), signal: AbortSignal.timeout(5000) });
        if (!resp.ok) continue;
        const parsed = await resp.json();
        const sessions = Array.isArray(parsed) ? parsed : [];
        for (const s of sessions) {
          const id = s?.id;
          if (!id) continue;
          merged.set(id, {
            id,
            cwd: s?.directory || dir || "",
            name: s?.title || s?.slug || "",
            updatedAt: Number(s?.time?.updated || 0),
            // 用 "unknown" 而非 "opencode"：桥的 THREAD_SOURCE_KINDS 白名单不含
            // 第三方来源名，不在白名单的 thread 会被 listThreads 过滤掉。
            source: "unknown",
          });
        }
      } catch (e) {
        this.log(`listThreads directory failed (${dir || "<root>"}): ${e.message}`);
      }
    }
    const data = [...merged.values()].slice(0, limit);
    return { result: { data }, data };
  }

  async listModels() {
    if (this.v2) return this.v2.models();
    const headers = buildAuthHeaders();
    const config = await fetchJson(`${this.serverUrl}/config`, 5000, headers).catch(() => ({}));
    this.configCache = config;
    this.configFetched = true;
    const providers = config?.provider || {};

    // 动态拉各 provider 真实 /v1/models，和 codex 桥的 provider router 同一思路：
    // 网关新上/改名的模型不必再手改 opencode.json 就能进飞书 /model 列表。
    const resolvedProviders = await fetchJson(`${this.serverUrl}/config/providers`, 8000, headers)
      .then((r) => (Array.isArray(r?.providers) ? r.providers : []))
      .catch(() => []);
    const dynamicById = new Map(); // providerId -> Map(modelId -> { displayName, contextWindow })
    await Promise.all(resolvedProviders.map(async (p) => {
      const providerId = String(p?.id || "").trim();
      if (!providerId) return;
      const opts = p?.options || {};
      const catalog = await fetchProviderModelCatalog(opts.baseURL, opts.apiKey);
      if (!catalog.length) return;
      const map = new Map();
      for (const m of catalog) map.set(m.id, m);
      dynamicById.set(providerId, map);
    }));
    // 缓存动态目录，供 resolveModelSelection / 上下文窗口查询复用
    this.providerCatalogCache = dynamicById;

    // provider 模型声明的 reasoning variants（如 opencode 免费 deepseek 只有 low/high/max）。
    // 用于精确暴露 /effort 选项，并在发消息时传 variant（缺省空数组=该模型不支持 variant）。
    const variantById = new Map();
    for (const p of resolvedProviders) {
      const pid = String(p?.id || "").trim();
      if (!pid) continue;
      const vm = new Map();
      for (const [mid, m] of Object.entries(p?.models || {})) {
        const vs = m?.variants;
        const keys = Array.isArray(vs)
          ? vs.map((x) => (typeof x === "string" ? x : String(x?.value || ""))).filter(Boolean)
          : (vs && typeof vs === "object" ? Object.keys(vs) : []);
        vm.set(mid, keys);
      }
      variantById.set(pid, vm);
    }
    this.modelVariants = variantById;

    const models = [];
    const seen = new Set();
    let configured = normalizeModelId(config?.model || "");
    if (configured && !splitQualifiedModelId(configured)) {
      for (const [providerId, provider] of Object.entries(providers)) {
        if (provider?.models?.[configured]) {
          configured = `${providerId}/${configured}`;
          break;
        }
      }
    }
    const displayFor = (providerId, modelId) =>
      dynamicById.get(providerId)?.get(modelId)?.displayName || "";
    const push = (id, displayName) => {
      const n = normalizeModelId(id);
      if (n && !seen.has(n)) {
        seen.add(n);
        const q = splitQualifiedModelId(n);
        const declared = q ? variantById.get(q.providerID)?.get(q.modelID) : null;
        models.push({
          id: n,
          model: n,
          displayName: displayName || n,
          isDefault: n === configured,
          supportedReasoningEfforts: declared ? [...declared] : [],
        });
      }
    };
    if (configured) {
      const q = splitQualifiedModelId(configured);
      push(configured, q ? displayFor(q.providerID, q.modelID) : "");
    }
    // 飞书的模型 ID 必须带渠道前缀，避免 5yuan 与官方 DeepSeek 同名模型
    // 在列表里无法区分，也防止切换时静默落到错误渠道。
    for (const [providerId, provider] of Object.entries(providers)) {
      const modelsById = provider?.models || {};
      for (const modelId of Object.keys(modelsById)) {
        push(`${providerId}/${modelId}`, displayFor(providerId, modelId));
      }
    }
    // 动态目录里 config 未声明的模型也加进来（网关新增的）
    for (const [providerId, catalog] of dynamicById) {
      for (const [modelId, info] of catalog) {
        push(`${providerId}/${modelId}`, info.displayName);
      }
    }
    // 保底：如果上面什么都没解析出来，给一个占位
    if (!models.length) {
      push(configured || "5yuan/deepseek-v4-flash");
    }
    const data = models;
    return { data, result: { data }, models: data };
  }

  async loadConfig() {
    if (this.v2 && !this.configCache) await this.v2.models();
    if (this.configCache) return this.configCache;
    const resp = await fetch(`${this.serverUrl}/config`, { headers: buildAuthHeaders(), signal: AbortSignal.timeout(5000) });
    if (!resp.ok) {
      throw new Error(`opencode config unavailable: HTTP ${resp.status}`);
    }
    this.configCache = await resp.json();
    this.configFetched = true;
    return this.configCache;
  }

  async resolveModelSelection(model) {
    const requested = normalizeModelId(model);
    if (!requested) return null;
    const config = await this.loadConfig();
    const providers = config?.provider || {};
    const qualified = splitQualifiedModelId(requested);
    if (qualified) {
      const provider = providers[qualified.providerID];
      const available = provider?.models || {};
      // 动态目录（各 provider /v1/models）里出现的模型也直接放行，
      // 否则 /model 列表里能选的网关新模型到发送时会被这里挡掉。
      const dynamic = this.providerCatalogCache?.get(qualified.providerID);
      const knownStatically = !!available[qualified.modelID];
      const knownDynamically = !!dynamic?.has(qualified.modelID);
      if (Object.keys(providers).length && (!provider || (!knownStatically && !knownDynamically))) {
        throw new Error(`OpenCode 模型不存在：${qualified.id}`);
      }
      return { providerID: qualified.providerID, modelID: qualified.modelID };
    }

    const matches = [];
    for (const [providerID, provider] of Object.entries(providers)) {
      for (const modelID of Object.keys(provider?.models || {})) {
        if (modelID === requested) {
          matches.push({ id: `${providerID}/${modelID}`, providerID, modelID });
        }
      }
    }
    if (!matches.length) {
      throw new Error(`OpenCode 模型不存在：${requested}`);
    }
    const configured = normalizeModelId(config?.model || "");
    const defaultMatch = matches.find((item) => item.id === configured);
    if (defaultMatch) return { providerID: defaultMatch.providerID, modelID: defaultMatch.modelID };
    const configuredProvider = splitQualifiedModelId(configured)?.providerID || "";
    const sameProvider = matches.find((item) => item.providerID === configuredProvider);
    if (sameProvider) return { providerID: sameProvider.providerID, modelID: sameProvider.modelID };
    if (matches.length === 1) {
      return { providerID: matches[0].providerID, modelID: matches[0].modelID };
    }
    throw new Error(
      `OpenCode 模型名有歧义：${requested}，请使用完整名称：${matches.map((item) => item.id).join("、")}`
    );
  }

  // ── 模型上下文窗口：从 /config 的 limit.context 解析 ──
  async resolveSessionContextWindow(sessionId) {
    if (this.v2) {
      const model = (await this.v2.resume(sessionId)).model;
      return findModelContextWindow(await this.loadConfig(), model?.providerID, model?.id);
    }
    try {
      if (!this.configFetched) {
        const resp = await fetch(`${this.serverUrl}/config`, { headers: buildAuthHeaders(), signal: AbortSignal.timeout(5000) });
        if (resp.ok) {
          this.configCache = await resp.json();
          this.configFetched = true;
        }
      }
      const providerId = "";
      let modelId = "";
      try {
        const sresp = await fetch(`${this.serverUrl}/session/${encodeURIComponent(sessionId)}`, {
          headers: buildAuthHeaders(),
          signal: AbortSignal.timeout(5000),
        });
        if (sresp.ok) {
          const s = await sresp.json();
          const model = s?.model || {};
          modelId = String(model?.id || "");
          const pid = String(model?.providerID || "");
          const window = findModelContextWindow(this.configCache, pid, modelId);
          if (window > 0) return window;
          // 静态 config 没有的模型，用动态目录里的 context_window 兜底
          const dynWindow = pid && this.providerCatalogCache?.get(pid)?.get(modelId)?.contextWindow;
          if (dynWindow > 0) return dynWindow;
          if (pid) {
            const providerVal = pid.startsWith("sub2/") ? pid : pid;
            const w2 = findModelContextWindow(this.configCache, providerVal, modelId);
            if (w2 > 0) return w2;
          }
        }
      } catch (e) {
        this.log(`resolveSessionContextWindow session fetch failed: ${e.message}`);
      }
      // 兜底：用默认模型（config.model）的窗口
      const fallback = findModelContextWindow(this.configCache, "", String(this.configCache?.model || "").split("/")[1] || "");
      return fallback > 0 ? fallback : 0;
    } catch (e) {
      this.log(`resolveSessionContextWindow failed: ${e.message}`);
      return 0;
    }
  }

  // ── 核心：一轮对话 ──────────────────────────────────
  async sendUserMessage({
    threadId,
    text,
    attachments = [],
    model = null,
    effort = null,
    accessMode = null,
    workspaceRoot = "",
  }) {
    const requested = this.v2 && !model ? (await this.loadConfig()).model : model;
    const modelSelection = await this.resolveModelSelection(requested);
    let tid = threadId;
    if (this.v2 && tid && !this.threads.has(tid)) await this.resumeThread({ threadId: tid });
    let st = this.threads.get(tid);
    if (!tid || !st) {
      ({ threadId: tid } = await this.startThread({ cwd: workspaceRoot }));
      st = this.threads.get(tid);
    }
    const sessionId = st.sessionId;
    const turnId = randomUUID();
    const key = `${sessionId}`;

    // 同一个 session 不并发跑多个 turn —— 上一轮没结束就先提示
    if (this.running.has(key)) {
      this.emit("turn/started", { threadId: tid, turnId });
      this.emit("item/completed", {
        threadId: tid,
        turnId,
        item: {
          id: `busy-${turnId}`,
          type: "agentMessage",
          text: "⏳ 上一条还在处理中。为避免同一 opencode 会话并发抢占，本条没有重复发送；请等待当前回复，或先停止当前任务后再发。",
        },
      });
      this.emit("turn/completed", { threadId: tid, turnId });
      return { threadId: tid, turnId };
    }

    // 组装发送内容：文本 + 附件路径说明
    let prompt = String(text || "");
    if (attachments && attachments.length) {
      const files = attachments.map((a) => a?.path || a?.filePath).filter(Boolean);
      if (files.length) prompt += "\n\n[附件]\n" + files.join("\n");
    }
    const parts = [{ type: "text", text: prompt }];

    const run = {
      ...(this.v2 && { controller: new AbortController() }),
      turnId,
      buffer: "",
      toolItems: new Map(),   // callID -> { id, type, name, command }
      streamParts: new Map(), // 当前轮内按 part id 区分摘要、正文和未分类增量
      cacheStepIds: new Set(),
      turnCache: { inputTokens: 0, cachedInputTokens: 0 },
      modelWindow: findModelContextWindow(this.configCache, modelSelection?.providerID, modelSelection?.modelID)
        || this.providerCatalogCache.get(modelSelection?.providerID)?.get(modelSelection?.modelID)?.contextWindow,
      settled: false,
      sawText: false,
      postPending: true,
    };
    this.running.set(key, run);

    this.emit("turn/started", { threadId: tid, turnId });

    // 确保目标目录的 SSE 订阅已就绪再发消息，否则会错过该目录会话的 idle 事件。
    // opencode 事件按目录隔离：必须等对应目录的订阅建立后才能收到该会话的事件。
    const dir = this.sessionDirs.get(sessionId) || "";
    const dirSub = this.sseSubs.get(dir);
    if (dirSub && dirSub.ready) {
      let dirReadyTimer = null;
      try {
        await Promise.race([
          Promise.resolve(dirSub.ready),
          new Promise((_, rej) => {
            dirReadyTimer = setTimeout(() => rej(new Error(`SSE 订阅目录就绪超时 (${dir || "<root>"})`)), 8000);
            dirReadyTimer.unref?.();
          }),
        ]);
      } catch (e) {
        this.log(`wait dir subscribe ready: ${e.message}`);
      } finally {
        if (dirReadyTimer) clearTimeout(dirReadyTimer);
      }
    }
    if (run.settled || run.cancelling || this.running.get(key) !== run) {
      return { threadId: tid, turnId };
    }

    // 首事件超时：后端没动静就主动失败，不让人干等
    const fail = (reason) => {
      if (run.settled || run.cancelling) return;
      run.settled = true;
      run.controller?.abort();
      if (run.firstTimer) clearTimeout(run.firstTimer);
      if (run.turnTimer) clearTimeout(run.turnTimer);
      clearTimeout(run.idleTimer);
      this.running.delete(key);
      this.emit("turn/failed", { threadId: tid, turnId, error: { message: reason } });
    };
    run.fail = fail;
    run.firstTimer = setTimeout(
      () => fail(`后端 ${Math.round(FIRST_EVENT_TIMEOUT_MS / 1000)} 秒内没有任何响应，已中止。常见原因：opencode serve 未运行、模型不可用、认证过期。`),
      FIRST_EVENT_TIMEOUT_MS
    );
    run.turnTimer = setTimeout(
      () => fail(`本轮超过 ${Math.round(TURN_TIMEOUT_MS / 60000)} 分钟未完成，已中止。`),
      TURN_TIMEOUT_MS
    );

    // 确保 SSE 订阅已建立再发消息，避免错过首轮 idle 事件；
    // 增加有限超时保护，并在等待后立即确认回合未被超时/取消，杜绝发出幽灵 POST。
    if (this.sseReady) {
      let sseReadyTimer = null;
      try {
        await Promise.race([
          Promise.resolve(this.sseReady).catch(() => {}),
          new Promise((resolve) => {
            sseReadyTimer = setTimeout(resolve, this.sseReadyTimeoutMs);
            sseReadyTimer.unref?.();
          }),
        ]);
      } finally {
        if (sseReadyTimer) clearTimeout(sseReadyTimer);
      }
    }
    if (run.settled || run.cancelling || this.running.get(key) !== run) {
      return { threadId: tid, turnId };
    }

    // 发起请求（异步，事件从 SSE 流回来）。POST 失败自动重试（postWithRetry），
    // 重试仍失败且 SSE 已开始流 → 消息其实已送达，不致命；否则 fail。
    const body = { parts };
    if (modelSelection) body.model = modelSelection;
    if (isReadOnlyAccessMode(accessMode)) {
      body.agent = "plan";
      body.tools = {
        bash: false,
        edit: false,
        write: false,
        patch: false,
        multiedit: false,
        webfetch: false,
      };
    }
    const requestedEffort = typeof effort === "string" ? effort.trim().toLowerCase() : "";
    if (requestedEffort && SUPPORTED_EFFORTS.has(requestedEffort) && modelSelection) {
      const declared = this.modelVariants?.get(modelSelection.providerID)?.get(modelSelection.modelID);
      if (!Array.isArray(declared) || declared.length === 0) {
        // 未声明 variants 的模型（如 magpie 网关）不传 variant，保持兼容
      } else if (declared.includes(requestedEffort)) {
        body.variant = requestedEffort;
      } else {
        this.log(`effort=${requestedEffort} 不在 ${modelSelection.providerID}/${modelSelection.modelID} 可选 variants [${declared.join(",")}] 内，忽略`);
      }
    }
    if (this.v2) {
      this.v2.send(tid, run, prompt, modelSelection, body.variant, isReadOnlyAccessMode(accessMode))
        .catch(error => fail(`OpenCode v2 未能确认本轮回复${error.status ? `（HTTP ${error.status}）` : ""}，请检查会话。`));
      return { threadId: tid, turnId };
    }
    const respPromise = postWithRetry(`${this.serverUrl}/session/${sessionId}/message`, body)
      .catch((err) => {
        if (!run.settled && run.sawText) {
          this.log(`POST failed but SSE flowing: ${err.message}`);
          return null;
        }
        fail(`向 opencode 发送消息失败（已重试 ${POST_RETRIES} 次）：${err.message}`);
        return null;
      });

    respPromise.then(async (resp) => {
      if (!resp || run.settled || run.cancelling) return;
      try {
        if (resp.ok === false) return fail("OpenCode 请求失败（HTTP " + resp.status + "），请稍后重试。");
        const data = await resp.json();
        if (run.settled) return;
        if (data?.info?.error || data?.error) {
          return fail(this.providerFailureText(data.info?.error || data.error));
        }
        const usage = extractUsageTokenCounts(data?.info);
        if (usage) {
          // POST may repeat the final SSE step. Never add it to the step totals.
          try {
            run.modelWindow ||= await this.resolveSessionContextWindow(sessionId);
          } catch (e) {
            this.log(`resolve context window failed: ${e.message}`);
          }
          if (run.settled) return;
          const tokens = data.info.tokens;
          const cache = run.cacheStepIds.size ? run.turnCache
            : splitCacheUsage(tokens.input, tokens.cache?.read, tokens.cache?.write);
          this.emit("thread/tokenUsage/updated", {
            threadId: tid, turnId, tokenUsage: wrapUsageForCard(usage, run.modelWindow, cache),
          });
        }
        // 同步响应里若已有最终文本且 SSE 没给过正文，补一次
        if (!run.sawText) {
          const text = extractTextFromParts(data?.parts);
          if (text) {
            run.sawText = true;
            this.emit("item/completed", {
              threadId: tid,
              turnId,
              item: { id: `msg-${turnId}`, type: "agentMessage", text },
            });
          }
        }
        if (data?.info?.time?.completed && data.info.finish !== "tool-calls") {
          run.postPending = false;
          this.completeTurn(sessionId, run, tid, turnId);
        }
      } catch (e) {
        if (!run.sawText) fail("无法读取 OpenCode 响应，请稍后重试。");
      } finally {
        run.postPending = false;
        if (run.idleTimer) this.completeTurn(sessionId, run, tid, turnId);
      }
    });

    return { threadId: tid, turnId };
  }

  async replyToInteraction({ threadId, turnId, kind, requestId, action, body }) {
    const run = this.running.get(threadId);
    const expired = () => Object.assign(Error("OpenCode request expired"), { code: "INTERACTION_EXPIRED" });
    if (!run || run.turnId !== turnId || run.settled || run.cancelling) throw expired();
    if (this.v2) return this.v2.reply(run, kind, requestId, action, body);
    const url = new URL(this.serverUrl + "/" + kind + "/" + encodeURIComponent(requestId) + "/" + action);
    const dir = this.sessionDirs.get(threadId);
    if (dir) url.searchParams.set("directory", dir);
    // A timed-out authorization must never be retried automatically.
    const response = await fetch(url, {
      method: "POST", headers: buildAuthHeaders(body ? { "Content-Type": "application/json" } : {}),
      body: JSON.stringify(body), signal: AbortSignal.timeout(1800), redirect: "error",
    });
    if (response.status === 404) throw expired();
    if (!response.ok || await response.json() !== true) throw Error("OpenCode acknowledgement missing");
    return { status: action === "reject" || body?.reply === "reject" ? "rejected" : "resolved" };
  }

  // ── SSE 事件翻译 ────────────────────────────────────
  handleSseEvent(raw) {
    if (!raw || typeof raw !== "object") return;
    const props = raw.properties || {};
    const sessionId = props.sessionID
      || props.part?.sessionID || props.info?.sessionID;
    if (!sessionId || typeof sessionId !== "string") return;
    const run = this.running.get(sessionId);
    if (!run || run.cancelling) return;
    const tid = sessionId;
    const turnId = run.turnId;

    // 后端已有事件流入，说明会话活着：取消"首事件超时"，
    // 防止回复正在流式输出时被 60s 定时器误杀（首事件可能因模型思考而延迟）。
    if (run.firstTimer) {
      clearTimeout(run.firstTimer);
      run.firstTimer = null;
    }

    const type = raw.type;
    switch (type) {
      case "todo.updated":
        if (Array.isArray(props.todos)) this.emit("turn/plan/updated", { threadId: tid, turnId,
          plan: props.todos.filter(t => t && t.status !== "cancelled").map(t => ({
            step: t.content, status: t.status === "in_progress" ? "inProgress" : t.status,
          })),
        });
        return;
      case "permission.asked":
      case "question.asked":
        this.emit("interaction/request", { threadId: tid, turnId, kind: type.split(".")[0], request: props });
        return;
      case "permission.replied":
      case "question.replied":
      case "question.rejected":
        this.emit("interaction/resolved", { threadId: tid, turnId, kind: type.split(".")[0],
          requestId: props.requestID, rejected: type === "question.rejected" || props.reply === "reject" });
        return;
      case "session.error":
        this.failProviderRun(sessionId, run, props.error);
        return;
      case "message.updated": {
        const info = props.info;
        if (info?.role !== "assistant") return;
        if (info.error) return this.failProviderRun(sessionId, run, info.error);
        if (info.id) (run.assistantIds ||= new Set()).add(info.id);
        return;
      }
      case "message.part.delta": {
        if (props.field !== "text" || typeof props.delta !== "string" || !props.delta) return;
        const id = props.partID;
        if (typeof id !== "string" || !id) return;
        // 重连时可能先到 delta。等片段类型确认后再投递，不能默认当成正文。
        const parts = run.streamParts ||= new Map();
        const stream = parts.get(id);
        if (!stream) {
          parts.set(id, { type: "", text: props.delta.slice(0, MAX_TEXT_BUFFER) });
          return;
        }
        if (stream.type === "text") {
          this.emitAnswerDelta(run, tid, props.delta);
          return;
        }
        const delta = props.delta.slice(0, MAX_TEXT_BUFFER - stream.text.length);
        if (!delta) return;
        stream.text += delta;
        if (stream.type === "reasoning") {
          this.emit("item/reasoning/summaryTextDelta", { threadId: tid, turnId, itemId: id, delta });
        }
        return;
      }

      case "message.part.updated": {
        const part = props.part || {};
        const partType = part.type;
        if (partType === "step-finish") {
          // idle can arrive before the POST response. Count each completed step once.
          const usage = extractUsageTokenCounts(part);
          if (!usage || !part.id || run.cacheStepIds.has(part.id)) return;
          run.cacheStepIds.add(part.id);
          const { input, cache } = part.tokens;
          const step = splitCacheUsage(input, cache?.read, cache?.write);
          if (!step) run.turnCache = null;
          if (run.turnCache) {
            run.turnCache.inputTokens += step.inputTokens;
            run.turnCache.cachedInputTokens += step.cachedInputTokens;
          }
          this.emit("thread/tokenUsage/updated", {
            threadId: tid, turnId, tokenUsage: wrapUsageForCard(usage, run.modelWindow, run.turnCache),
          });
          return;
        }
        if (partType === "text" || partType === "reasoning") {
          const id = part.id || partType + "-" + turnId;
          const parts = run.streamParts ||= new Map();
          const stream = parts.get(id) || { type: "", text: "" };
          if (stream.type && stream.type !== partType) return;
          const pending = stream.type ? "" : stream.text;
          stream.type = partType;
          parts.set(id, stream);
          const full = typeof part.text === "string" ? part.text.slice(0, MAX_TEXT_BUFFER) : "";
          if (partType === "text") {
            // 只缓存确认属于助手的完整快照；updated 同样会带用户输入。
            if (full && run.assistantIds?.has(part.messageID)) stream.snapshot = full;
            if (pending) this.emitAnswerDelta(run, tid, pending);
            stream.text = "";
            return;
          }
          // 首个快照可能为空或落后于增量。修订快照以整段替换，不能拼到旧版后。
          if (!pending && (!full || stream.text === full || (!part.time?.end && stream.text.startsWith(full)))) return;
          stream.text = pending && pending.startsWith(full) ? pending : full;
          this.emit("item/reasoning/summaryPartAdded", {
            threadId: tid, turnId, item: { id, type: "reasoning" }, summary: stream.text, replaceSummary: true,
          });
          return;
        }

        if (partType === "tool") {
          const callID = part.callID;
          const toolName = part.tool;
          const state = part.state || {};
          const status = String(state.status || "").toLowerCase();
          if (!callID) return;

          const type = toolName === "bash" ? "commandExecution" : "mcpToolCall";
          const command = typeof state.input?.command === "string"
            ? String(state.input.command).slice(0, 400)
            : typeof state.input?.cmd === "string"
              ? String(state.input.cmd).slice(0, 400)
              : undefined;

          if (status === "pending" || status === "running" || !run.toolItems.has(callID)) {
            if (!run.toolItems.has(callID)) {
              run.toolItems.set(callID, { id: callID, type, name: toolName, command });
            } else if (command) {
              run.toolItems.get(callID).command = command;
            }
            if (status === "running") run.toolItems.get(callID).startedAt ||= Date.now();
            this.emit("item/started", {
              threadId: tid,
              turnId,
              item: run.toolItems.get(callID),
            });
          }

          if (status === "completed" || status === "error") {
            if (run.toolItems.has(callID)) {
              this.emit("item/completed", {
                threadId: tid,
                turnId,
                item: {
                  ...run.toolItems.get(callID),
                  status: status === "error" ? "failed" : "completed",
                },
              });
              run.toolItems.delete(callID);
            } else {
              this.emit("item/completed", {
                threadId: tid,
                turnId,
                item: { id: callID, type, name: toolName, status: status === "error" ? "failed" : "completed" },
              });
            }
            return;
          }
          return;
        }
        return;
      }

      case "session.status": {
        const statusType = props.status?.type;
        if (statusType === "retry") {
          const attempt = Number(props.status.attempt);
          const detail = describeProviderFailure(props.status);
          const step = Number.isSafeInteger(attempt) && attempt > 0 ? "第 " + attempt + " 次" : "";
          this.emit("turn/progress", { threadId: tid, turnId,
            event: { kind: "model_retry", title: "模型线路异常（" + detail + "），正在" + step + "重试。" },
          });
        } else if (statusType === "idle") {
          this.completeTurn(sessionId, run, tid, turnId);
        }
        return;
      }

      case "session.idle": {
        this.completeTurn(sessionId, run, tid, turnId);
        return;
      }

      default:
        return;
    }
  }

  providerFailureText(error) {
    return "OpenCode 模型线路异常（" + describeProviderFailure(error) + "）。请用 /model 切换线路或稍后重试。";
  }

  failProviderRun(sessionId, run, error) {
    if (run.settled) return;
    const reason = this.providerFailureText(error);
    if (run.fail) return run.fail(reason);
    run.settled = true;
    this.running.delete(sessionId);
    this.emit("turn/failed", { threadId: sessionId, turnId: run.turnId, error: { message: reason } });
  }

  emitAnswerDelta(run, threadId, delta) {
    run.sawText = true;
    run.buffer = (run.buffer + delta).slice(0, MAX_TEXT_BUFFER);
    this.emit("item/agentMessage/delta", { threadId, turnId: run.turnId, delta });
  }

  completeTurn(sessionId, run, tid, turnId) {
    if (!run || run.settled || run.cancelling) return;
    if (!run.sawText) {
      const snapshots = [...(run.streamParts?.values() || [])].map(p => p.snapshot).filter(Boolean);
      if (snapshots.length) this.emitAnswerDelta(run, tid, snapshots.join("\n"));
    }
    if (!run.sawText && run.postPending) {
      // idle 常常早于同步请求的最终答复。给迟到的正文一个有界窗口。
      run.idleTimer ||= setTimeout(() => {
        run.postPending = false;
        this.completeTurn(sessionId, run, tid, turnId);
      }, 2500);
      return;
    }
    clearTimeout(run.idleTimer);
    if (!run.sawText && run.fail) return run.fail("OpenCode 本轮没有返回正文，请稍后重试或用 /model 切换线路。");
    run.settled = true;
    if (run.firstTimer) clearTimeout(run.firstTimer);
    if (run.turnTimer) clearTimeout(run.turnTimer);
    this.running.delete(sessionId);

    // 把还没 close 的 tool item 收尾
    for (const item of run.toolItems.values()) {
      this.emit("item/completed", { threadId: tid, turnId, item: { ...item, status: "completed" } });
    }
    run.toolItems.clear();

    this.emit("turn/completed", { threadId: tid, turnId });
  }

  failAllRunning(reason, directory) {
    const reasonMsg = reason || "opencode SSE 连接中断，本回合结果可能不完整，请重试。";
    let failed = 0;
    for (const [sid, run] of this.running.entries()) {
      if (!run || run.settled) continue;
      if (directory && (this.sessionDirs.get(sid) || "") !== directory) continue;
      run.settled = true;
      if (run.firstTimer) clearTimeout(run.firstTimer);
      if (run.turnTimer) clearTimeout(run.turnTimer);
      clearTimeout(run.idleTimer);
      this.running.delete(sid);
      this.emit("turn/failed", { threadId: sid, turnId: run.turnId, error: { message: reasonMsg } });
      failed++;
    }
    if (failed > 0) {
      this.log("failAllRunning" + (directory ? " (" + directory + ")" : "") + ": failed " + failed + " pending turn(s): " + reasonMsg);
    }
    return failed;
  }

  // ── 兼容桥调用的其余方法 ────────────────────────────
  async sendRequest(method, params = {}) {
    switch (method) {
      case "thread/start": return this.startThread({ cwd: params?.cwd });
      case "thread/resume": return this.resumeThread({ threadId: params?.threadId });
      case "thread/list": return this.listThreads({ limit: params?.limit });
      case "model/list": return this.listModels();
      case "turn/start": return this.sendUserMessage({
        threadId: params?.threadId,
        text: extractText(params?.input),
        model: params?.model,
        effort: params?.effort,
        accessMode: params?.accessMode,
        workspaceRoot: params?.workspaceRoot,
      });
      case "turn/steer": return this.steerTurn({
        threadId: params?.threadId,
        expectedTurnId: params?.expectedTurnId,
        text: extractText(params?.input),
        attachments: params?.attachments || [],
        clientUserMessageId: params?.clientUserMessageId || "",
      });
      case "turn/interrupt": return this.interrupt(params?.threadId, params?.turnId);
      default:
        this.log(`unhandled method ${method}`);
        return {};
    }
  }

  async sendNotification() { return {}; }
  async sendResponse() { return {}; }
  sendRaw() { return {}; }

  // Only report observed state. Never expose tool inputs, output or inbox IDs.
  getTurnProgress(threadId, turnId) {
    const run = this.running.get(threadId);
    if (!run || run.turnId !== turnId || run.settled || run.cancelling) return;
    let oldest;
    for (const item of run.toolItems.values()) {
      if (item.startedAt && (!oldest || item.startedAt < oldest.startedAt)) oldest = item;
    }
    const steers = [...(run.steers?.values() || [])];
    return {
      waitingSince: oldest?.startedAt,
      command: ["bash", "shell"].includes(oldest?.name),
      queued: steers.filter(s => s === "queued").length,
      delivered: steers.filter(s => s === "delivered").length,
    };
  }

  // V2 acknowledges enqueueing; only session.inbox.delivered confirms delivery.
  async steerTurn({ threadId, expectedTurnId, text, attachments = [], clientUserMessageId = "" } = {}) {
    const normalized = String(threadId || "").trim();
    const expected = String(expectedTurnId || "").trim();
    if (!normalized) throw new Error("turn/steer requires a non-empty threadId");
    if (!expected) throw new Error("turn/steer requires a non-empty expectedTurnId");

    const run = this.running.get(normalized);
    if (!run) {
      throw new Error(`turn/steer failed: session ${normalized} is not running`);
    }
    if (run.turnId !== expected) {
      throw new Error("turn/steer failed: active turn changed before submission");
    }
    if (!String(text || "").trim()) {
      throw new Error("turn/steer requires non-empty input");
    }

    let prompt = String(text || "");
    if (attachments && attachments.length) {
      const files = attachments.map((a) => a?.path || a?.filePath).filter(Boolean);
      if (files.length) prompt += "\n\n[附件]\n" + files.join("\n");
    }

    if (this.v2) {
      if (!run.delivered || run.cancelling || run.settled) throw Error("OpenCode turn is not ready");
      const active = await this.v2.request("/session/active", undefined, { signal: run.controller.signal });
      if (!active.data?.[run.nativeId] || run.ending || run.settled || run.cancelling
        || this.running.get(normalized) !== run) throw Error("active turn changed");
      const id = `msg_${randomUUID().replaceAll("-", "")}`;
      (run.steers ||= new Map()).set(id, "submitting");
      const receipt = await this.v2.request(`/session/${encodeURIComponent(run.nativeId)}/prompt`, {
        id, text: prompt, delivery: "steer", resume: false,
      }, { signal: run.controller.signal }).catch(error => {
        if (error.status) throw error;
        throw Object.assign(Error("OpenCode steer result unknown"), { code: "STEER_RESULT_UNKNOWN" });
      });
      if (receipt.data?.id !== id || receipt.data.sessionID !== run.nativeId) throw Error("OpenCode steer receipt missing");
      if (receipt.data.delivery !== "steer" || (run.steers.get(id) !== "delivered" &&
        (run.ending || run.settled || run.cancelling || this.running.get(normalized) !== run))) {
        await this.v2.cancelPendingSteer(run, id);
        throw Object.assign(Error("OpenCode steer result unknown"), { code: "STEER_RESULT_UNKNOWN" });
      }
      if (run.steers.get(id) === "submitting") run.steers.set(id, "queued");
      return { threadId: normalized, turnId: run.turnId, delivery: run.steers.get(id) };
    }
    // A timed-out POST may already have been accepted. Steering has no idempotency key.
    const response = await postWithRetry(`${this.serverUrl}/session/${normalized}/message`, {
      parts: [{ type: "text", text: prompt }],
    }, { attempts: 1 }).catch((error) => {
      throw Object.assign(new Error(`向 opencode 注入引导消息失败：${error.message}`, { cause: error }), {
        code: "STEER_RESULT_UNKNOWN",
      });
    });
    if (!response.ok) {
      throw new Error(`向 opencode 注入引导消息失败：HTTP ${response.status}`);
    }

    return { threadId: normalized, turnId: run.turnId };
  }

  async interrupt(threadId, expectedTurnId = "") {
    const normalized = String(threadId || "").trim();
    if (!normalized) return {};
    const run = this.running.get(normalized);
    if (expectedTurnId && run?.turnId && run.turnId !== expectedTurnId) {
      return {};
    }
    if (run && this.v2) {
      run.cancelling = true;
      run.controller.abort();
      try {
        if (run.submitted) await this.v2.request(`/session/${encodeURIComponent(run.nativeId)}/interrupt`, {}, { timeout: 5000 });
      } finally {
        this.v2.cancel(normalized, run);
      }
      return {};
    }
    if (run) {
      run.cancelling = true;
      clearTimeout(run.idleTimer);
      try {
        await fetch(`${this.serverUrl}/session/${normalized}/abort`, {
          method: "POST",
          headers: buildAuthHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({}),
          signal: AbortSignal.timeout(5000),
        });
      } catch (e) {
        this.log(`interrupt abort failed: ${e.message}`);
      }
      run.settled = true;
      if (run.firstTimer) clearTimeout(run.firstTimer);
      if (run.turnTimer) clearTimeout(run.turnTimer);
      this.running.delete(normalized);
      this.emit("turn/cancelled", { threadId: normalized, turnId: run.turnId });
    }
    return {};
  }

  // ── SSE 订阅生命周期 ──────────────────────────────
  // 用官方 @opencode-ai/sdk 的 event.subscribe() 订阅事件（与 opencode-lark 一致，
  // 已实测可用）。不要在底层手写 fetch+reader —— SDK 的 createSseClient 才是被
  // 验证过的路径。SDK 是 ESM，桥是 CJS，所以用动态 import()。
  stopSseLoop() {
    this.sseStopped = true;
    for (const timer of this._graceTimers?.values?.() || []) clearTimeout(timer);
    this._graceTimers?.clear?.();
    for (const timer of this._resubTimers?.values?.() || []) clearTimeout(timer);
    this._resubTimers?.clear?.();
    // 停止所有目录的 SSE 订阅
    for (const [dir, sub] of this.sseSubs.entries()) {
      sub.stop = true;
      try { sub.controller.abort(); } catch {}
      this.log(`SSE subscription stopped (directory=${dir || "<root>"})`);
    }
    this.sseSubs.clear();
  }

  killAll() {
    this.stopSseLoop();
    for (const run of this.running.values()) {
      run.controller?.abort();
      clearTimeout(run.firstTimer);
      clearTimeout(run.turnTimer);
      clearTimeout(run.idleTimer);
    }
    this.running.clear();
  }
  rejectAllPending() { this.killAll(); }
  getRequestTimeoutMs() { return 300000; }
  handleIncoming() {}
}

function extractText(input) {
  if (!input) return "";
  if (typeof input === "string") return input;
  if (Array.isArray(input)) {
    return input.map((x) => (typeof x === "string" ? x : x?.text || "")).filter(Boolean).join("\n");
  }
  return input.text || "";
}

module.exports = {
  OpencodeRpcClient,
  // 兼容 runtime 的统一解构：CodexRpcClient 指向 opencode 适配器
  CodexRpcClient: OpencodeRpcClient,
};
