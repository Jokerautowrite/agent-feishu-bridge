"use strict";
/**
 * ClaudeRpcClient —— 把 Claude Code 伪装成 Codex app-server
 *
 * 这个桥（Jiao-Joe/codex-feishu-bridge 二开）是 DDD 分层的，domain/app/presentation
 * 共 6900 行全都不认识后端，只认 infra/codex 那套 JSON-RPC 契约。
 * 所以换后端 = 实现同一套契约的另一个 infra 适配器。**其余一行不用改。**
 *
 * 契约（从 rpc-client.js + codex-event-service.js 扒出来的）：
 *   出：thread/start · thread/resume · turn/start · thread/list · model/list
 *   入：turn/started · item/started · item/completed · turn/completed · turn/failed
 *       · thread/tokenUsage/updated
 *   item.type: agentMessage / userMessage / commandExecution / mcpToolCall / webSearch
 *
 * Claude 侧用 `claude -p --output-format stream-json`，把流式事件翻成上面那套。
 */
const { spawn } = require("child_process");
const { StringDecoder } = require("string_decoder");
const { randomUUID } = require("crypto");
const path = require("path");
const os = require("os");
const fs = require("fs");
const { splitCacheUsage } = require("../../shared/cache-usage");
const guidance = require("../cli-guidance");

const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";
const DEFAULT_CWD = process.env.CLAUDE_BRIDGE_CWD || os.homedir();
const SUPPORTED_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
// Claude 的模型目录由 Magpie 提供。CC Switch 已退役，不再作为地址来源。
const MAGPIE_BASE_URL = String(
  process.env.CLAUDE_BRIDGE_MAGPIE_URL
  || process.env.ANTHROPIC_BASE_URL
  || "http://127.0.0.1:3425"
).replace(/\/+$/, "");
const CLAUDE_SETTINGS_FILE = process.env.CLAUDE_SETTINGS_FILE
  || path.join(os.homedir(), ".claude", "settings.json");
const MODEL_CATALOG_TTL_MS = Number(process.env.CLAUDE_BRIDGE_MODEL_CATALOG_TTL_MS || 300000);
// 启动时会走一次模型目录刷新，超时要留足余量（外层 15s 就判失败）
const UPSTREAM_MODELS_TIMEOUT_MS = Number(process.env.CLAUDE_BRIDGE_MODELS_TIMEOUT_MS || 6000);
// Magpie 不可用时的兜底：只保留当前桥默认模型，避免把已退役的 CC Switch
// 渠道 id 或 Claude 内置档位误塞进选择器。
const STATIC_MODEL_CATALOG = [
  { id: "group/claude", displayName: "小创 · Claude" },
];
// Magpie 的 auto/* 与 group/auto-* 是内部自动路由别名，不属于任何 Agent
// 的可选模型目录。Claude 选择器必须永远剔除它们。
const INTERNAL_AUTO_MODEL_RE = /(?:^|\/)(?:auto\/|group\/auto-)/i;

/**
 * 兼容读取 Claude Code 自己的 modelPicker。Magpie 是主目录源；这里仅用于
 * 读取窗口等附加信息，不再把 `ccs-claude-*` 当作路由身份。
 */
function readClaudeSettingsModels(file = CLAUDE_SETTINGS_FILE) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  const options = Array.isArray(raw?.modelPicker?.options) ? raw.modelPicker.options : [];
  const models = [];
  const seen = new Set();
  for (const item of options) {
    const id = String(typeof item === "string" ? item : item?.model || "").trim();
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const description = String(item?.description || "").trim();
    const explicitCtx = Number(item?.context_window || item?.context_length || item?.contextWindow || 0);
    models.push({
      id,
      displayName: String(item?.label || item?.displayName || "").trim(),
      description,
      contextWindow: explicitCtx > 0 ? explicitCtx : windowFromDescription(description),
    });
  }
  return models;
}

/**
 * Claude Code 自己声明的可选模型白名单。Magpie 是目录源，但 Magpie 同时
 * 为所有 Agent 发布路由组；Claude 只能展示自己 availableModels 中声明的项。
 */
function readClaudeAllowedModels(file = CLAUDE_SETTINGS_FILE) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  const options = Array.isArray(raw?.availableModels) ? raw.availableModels : [];
  const models = [];
  const seen = new Set();
  for (const item of options) {
    const id = String(typeof item === "string" ? item : item?.model || item?.id || "").trim();
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    models.push(id);
  }
  return models;
}

function claudeModelMatchesAllowed(item, allowedModels, configuredModel) {
  const id = String(item?.id || "").trim();
  if (!id || INTERNAL_AUTO_MODEL_RE.test(id)) return false;
  const lower = id.toLowerCase();
  if (configuredModel && lower === configuredModel.toLowerCase()) return true;
  const allowed = new Set(
    (Array.isArray(allowedModels) ? allowedModels : [])
      .map((model) => String(model || "").trim().toLowerCase())
      .filter(Boolean)
  );
  if (!allowed.size) return false;
  const bare = id.split("/").pop().toLowerCase();
  return allowed.has(lower) || allowed.has(bare);
}

/** Magpie 的 Anthropic 形状 /v1/models 地址。 */
function modelsEndpoint(baseUrl) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
}

async function fetchMagpieModels(baseUrl = MAGPIE_BASE_URL) {
  const url = `${modelsEndpoint(baseUrl)}?limit=1000`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_MODELS_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      // Magpie exposes the Anthropic-shaped catalog on the same gateway.
      headers: { "anthropic-version": "2023-06-01", "x-api-key": "PROXY_MANAGED" },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const raw = Array.isArray(body?.data) ? body.data
      : Array.isArray(body?.models) ? body.models : [];
    return raw.map((item) => {
      const id = String((typeof item === "string" ? item : item?.id) || "").trim();
      if (!id) return null;
      const desc = String(
        (typeof item === "string" ? "" : (item?.magpie_label || item?.description || "")) || ""
      ).trim();
      const explicitCtx = typeof item === "string"
        ? 0
        : Number(item?.context_window || item?.context_length || item?.contextWindow || 0);
      return {
        id,
        displayName: String(
          (typeof item === "string" ? "" : (item?.display_name || item?.displayName || "")) || ""
        ).trim(),
        description: desc,
        contextWindow: explicitCtx > 0 ? explicitCtx : windowFromDescription(desc),
      };
    }).filter(Boolean);
  } finally {
    clearTimeout(timer);
  }
}

/** 兼容读取历史会话中的 CC Switch 聚合 id，避免旧会话无法恢复。 */
function parseCcSwitchModelId(id) {
  const raw = String(id || "").trim();
  if (!/^ccs-claude-/i.test(raw)) return { channel: "", upstream: raw };
  const rest = raw.slice("ccs-claude-".length);
  const sep = rest.indexOf("--");
  if (sep <= 0) return { channel: "", upstream: raw };
  return {
    channel: rest.slice(0, sep),
    upstream: rest.slice(sep + 2).replace(/\[[^\]]*\]\s*$/, "").trim(),
  };
}

/** 历史渠道展示别名。仅用于恢复旧会话，不参与 Magpie 路由。 */
function parseChannelAliases(value) {
  const aliases = {};
  for (const part of String(value || "").split(",")) {
    const [from, to] = part.split("=").map((item) => item.trim());
    if (from && to) aliases[from.toLowerCase()] = to;
  }
  return aliases;
}

/** 给 Magpie 模型条目录入展示字段，原生 id 原样作为 displayId。 */
function enrichCcSwitchModels(items, aliases = {}) {
  return (Array.isArray(items) ? items : [])
    .map((item) => {
      const id = String(item?.id || (typeof item === "string" ? item : "") || "").trim();
      if (!id) return null;
      const parsed = parseCcSwitchModelId(id);
      const alias = aliases[String(parsed.channel || "").toLowerCase()];
      return {
        id,
        channel: parsed.channel,
        upstream: parsed.upstream,
        displayId: parsed.channel ? `${alias || parsed.channel}/${parsed.upstream}` : id,
        displayName: String(item?.displayName || item?.display_name || "").trim() || id,
        contextWindow: Number(item?.contextWindow || 0),
      };
    })
    .filter(Boolean);
}

/**
 * 目录说明末尾的窗口：「... · 265K」/「· 1M」。
 */
function windowFromDescription(description) {
  const text = String(description || "");
  const million = text.match(/(\d+(?:\.\d+)?)\s*M\b/i);
  if (million) return Math.round(Number(million[1]) * 1_000_000);
  const thousand = text.match(/(\d+)\s*K\b/i);
  if (thousand) return Number(thousand[1]) * 1000;
  return 0;
}
// 首个事件的等待上限：超过就认定后端没起来，主动失败而不是让人干等
const FIRST_EVENT_TIMEOUT_MS = Number(process.env.CLAUDE_BRIDGE_FIRST_EVENT_MS || 45000);
// 整轮上限：Claude 干长活很正常，给宽一点，但不能无限
const TURN_TIMEOUT_MS = Number(process.env.CLAUDE_BRIDGE_TURN_MS || 28800000);

/**
 * 剥掉模型名的方括号后缀。
 * 2026-07-27 实测：`--model claude-fable-5[1m]` 传给 `-p` 会一个事件都不吐，
 * 直接卡死到重试耗尽（10 次 × 60 秒）。飞书那头看起来就是"又不回消息了"——
 * 正是刚被卸掉的那个插件给老爸的体验。宁可降级到基础模型，不能静默卡死。
 */
function normalizeModel(m) {
  const s = String(m || "").trim();
  if (!s) return "";
  return s.replace(/\[[^\]]*\]\s*$/, "").trim();
}

/**
 * 传给 `claude --model` 的 id。
 *
 * 历史 CC Switch 聚合 id 原样兼容；Magpie 原生 id 只做方括号后缀兜底。
 * 带方括号后缀会让 `-p` 静默卡死，剥掉更安全。
 */
function cliModelId(m) {
  const raw = String(m || "").trim();
  if (!raw) return "";
  if (/^ccs-/i.test(raw)) return raw;
  return normalizeModel(raw);
}

/**
 * 解析可选的按 provider 路由配置。未设置 AGENT_BRIDGE_CLAUDE_ROUTES 时返回 null；
 * 一旦设置，任何缺失或未知 provider 都直接失败（fail closed）。
 */
function resolveClaudeProviderRoute(env, modelId) {
  const routesFile = String(env?.AGENT_BRIDGE_CLAUDE_ROUTES || "").trim();
  if (!routesFile) return null;
  const fail = (msg) => { throw new Error(`Claude provider route error: ${msg}`); };
  const raw = String(modelId || "").trim();
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) {
    fail(`model "${raw}" must be "<provider>/<model>"`);
  }
  const provider = raw.slice(0, slash);
  const bare = raw.slice(slash + 1).trim();
  if (!bare) fail(`model "${raw}" is missing the model name after provider "${provider}"`);
  let routes;
  try {
    routes = JSON.parse(fs.readFileSync(routesFile, "utf8"));
  } catch (error) {
    fail("cannot read routes file");
  }
  if (!routes || typeof routes !== "object" || Array.isArray(routes)) {
    fail("routes file must be a JSON object");
  }
  if (!Object.prototype.hasOwnProperty.call(routes, provider)) {
    fail(`unknown provider "${provider}"`);
  }
  const entry = routes[provider];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    fail(`invalid config for provider "${provider}"`);
  }
  const baseURL = String(entry.baseURL || "").trim();
  const apiKeyFile = String(entry.apiKeyFile || "").trim();
  if (!baseURL || !apiKeyFile) {
    fail(`provider "${provider}" requires baseURL and apiKeyFile`);
  }
  let apiKey = "";
  try {
    apiKey = fs.readFileSync(apiKeyFile, "utf8").trim();
  } catch (error) {
    fail(`cannot read apiKeyFile for provider "${provider}"`);
  }
  if (!apiKey) fail(`apiKeyFile for provider "${provider}" is empty`);
  return { provider, bare, baseURL, apiKey };
}

/**
 * 模型 id 的展示名。Magpie 原生 id 原样展示；历史 CC Switch id 做只读兼容。
 */
function toDisplayModelId(id, catalog = []) {
  const raw = String(id || "").trim();
  if (!raw) return "";
  const hit = catalog.find((item) => String(item.id || "").toLowerCase() === raw.toLowerCase());
  if (hit && hit.displayId) {
    return hit.displayId;
  }
  if (hit && hit.channel && hit.upstream) {
    return hit.displayId;
  }
  if (!/^ccs-claude-/i.test(raw)) return raw;
  const body = raw.slice("ccs-claude-".length);
  const stripped = body.replace(/\[[^\]]*\]\s*$/, "");
  const sep = stripped.indexOf("--");
  if (sep <= 0) return raw;
  return `${body.slice(0, sep)}/${body.slice(sep + 2)}`;
}

/**
 * 展示名 → 目录中的原始 id。仅保留给旧调用方兼容；新请求不经过此映射。
 * 匹配顺序：原始 id 精确命中 → 展示名精确命中 → 裸模型名唯一命中。
 * 裸名同时对应多个渠道时不做猜测，抛错让用户明确选。
 */
function toCcSwitchModelId(id, catalog = []) {
  const raw = String(id || "").trim();
  if (!raw) return "";
  const items = Array.isArray(catalog) ? catalog : [];
  if (/^ccs-claude-/i.test(raw)) {
    const exact = items.find((item) => String(item.id || "").toLowerCase() === raw.toLowerCase());
    return exact ? exact.id : raw;
  }
  const lower = raw.toLowerCase();
  const exact = items.find((item) => String(item.displayId || "").toLowerCase() === lower
    || String(item.id || "").toLowerCase() === lower);
  if (exact) return exact.id;
  const bare = bareModelName(raw).toLowerCase();
  const matches = items.filter((item) => {
    const upstream = String(item.upstream || bareModelName(item.id) || "").toLowerCase();
    return upstream === bare || bareModelName(item.id).toLowerCase() === bare;
  });
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) {
    const names = matches.map((item) => String(item.displayId || item.id || "")).join("、");
    throw new Error(`模型 "${raw}" 对应多个渠道（${names}），请带渠道前缀选择，例如 ${matches[0].displayId || matches[0].id}`);
  }
  throw new Error(`模型 "${raw}" 不在 CC Switch 的模型目录里，请重新选择`);
}

/**
 * 模型 id 的「裸模型名」：去掉历史渠道前缀和 1M 标记后的部分。
 * 只用于旧目录兼容，不参与 Magpie 路由。
 *   ccs-claude-deepseek--deepseek-flash[1M] → deepseek-flash
 */
function bareModelName(id) {
  const raw = normalizeModel(id);
  const sep = raw.lastIndexOf("--");
  return (sep >= 0 ? raw.slice(sep + 2) : raw).trim();
}

/**
 * Claude Code 的 session transcript 路径。
 * 目录名是 cwd 里每个非字母数字字符换成 `-`：
 *   /home/ubuntu        → -home-ubuntu
 *   /home/ubuntu/.claude → -home-ubuntu--claude
 */
function transcriptPathFor(sessionId, cwd) {
  const sid = String(sessionId || "").trim();
  const dir = String(cwd || "").trim();
  if (!sid || !dir) return "";
  return path.join(os.homedir(), ".claude", "projects", dir.replace(/[^a-zA-Z0-9]/g, "-"), `${sid}.jsonl`);
}

/**
 * 真实「当前上下文占用」。
 *
 * 为什么不能直接用 result 里的用量：
 *   - `usage.input_tokens` / `modelUsage[m].inputTokens` 是**整轮累计**——每次工具调用
 *     都要把完整上下文再发一遍，一轮 8 次工具调用就约等于 8 倍上下文。
 *     2026-10-09 实测：一个 3 次 echo 的小任务累计 132k，而真实占用只有 ~45k。
 *     拿累计值当占用 → 飞书卡片「2 句话就 284k/265k (100%)」。
 *   - stream-json 的 assistant 事件 usage 经 cc-switch 代理后恒为 0，也拿不到单次值。
 *
 * transcript 里每行一条 API 调用记录，带该次真实 usage。取最后一条非 sidechain 的
 * assistant 记录的输入侧 token（含 cache 读写）＝ 最近一次请求实际发出去的量，
 * 也就是真正的上下文占用。sidechain 是子 agent 自己的上下文，必须排除。
 */
function readLiveContextTokens(sessionId, cwd) {
  const file = transcriptPathFor(sessionId, cwd);
  if (!file) return 0;
  let text;
  try {
    const stat = fs.statSync(file);
    // 只读尾部：transcript 会长到几十 MB，全文读会拖慢每轮收尾。
    const start = Math.max(0, stat.size - 1024 * 1024);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 0;
  }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    // 尾部窗口可能从一行中间切进来，parse 失败直接跳过。
    if (!line || line.charCodeAt(0) !== 123 /* { */) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type !== "assistant" || rec.isSidechain) continue;
    const u = rec.message?.usage;
    if (!u) continue;
    const n = Number(u.input_tokens || 0)
      + Number(u.cache_read_input_tokens || 0)
      + Number(u.cache_creation_input_tokens || 0);
    if (n > 0) return n;
  }
  return 0;
}

/**
 * 把平铺用量包成卡片端期望的 { last:{...}, modelContextWindow } 结构。
 * 卡片 formatContextText 只认 tokenUsage.last.totalTokens + modelContextWindow，
 * 平铺结构会让「📝 上下文 xx/xx (x%)」进度条整行缺失。
 * （与 opencode 后端 wrapUsageForCard 保持同一契约。）
 */
function buildCardUsage(usage, modelContextWindow) {
  const inputTokens = Number(usage?.inputTokens || 0);
  const outputTokens = Number(usage?.outputTokens || 0);
  // totalTokens 是卡片进度条的分子：必须是「当前上下文占用」，不是累计用量。
  // 调用方拿到真实值就显式传进来；拿不到才退回 input+output（会虚高，见 readLiveContextTokens）。
  const explicitTotal = Number(usage?.totalTokens || 0);
  const last = {
    inputTokens,
    outputTokens,
    totalTokens: explicitTotal > 0 ? explicitTotal : (inputTokens + outputTokens),
  };
  const out = { last };
  if (modelContextWindow > 0) out.modelContextWindow = modelContextWindow;
  return out;
}

class ClaudeRpcClient {
  constructor(opts = {}) {
    this.env = opts.env || process.env;
    this.logLevel = opts.logLevel || "info";
    this.model = opts.model || process.env.CLAUDE_BRIDGE_MODEL || "";
    this.magpieBaseUrl = String(
      opts.magpieBaseUrl
      || this.env.CLAUDE_BRIDGE_MAGPIE_URL
      || this.env.ANTHROPIC_BASE_URL
      || MAGPIE_BASE_URL
    ).replace(/\/+$/, "");
    // 渠道展示别名：CC Switch 内部 key → 飞书里显示的渠道名（Chuang 同款短名）
    this.channelAliases = {
      ...parseChannelAliases(this.env.CLAUDE_BRIDGE_CHANNEL_ALIASES || "5yuantoken=5yuan"),
      ...(opts.channelAliases && typeof opts.channelAliases === "object" ? opts.channelAliases : {}),
    };
    this.magpieModels = Array.isArray(opts.magpieModels)
      ? opts.magpieModels
      : Array.isArray(opts.ccSwitchModels) ? opts.ccSwitchModels : null;
    this.settingsFile = opts.settingsFile || CLAUDE_SETTINGS_FILE;
    this.defaultSupportedReasoningEfforts = [...SUPPORTED_EFFORTS];
    this.allowedModels = Array.isArray(opts.allowedModels)
      ? opts.allowedModels
      : readClaudeAllowedModels(this.settingsFile);
    this.upstreamCache = null;
    this.cwd = opts.workspaceRoot || DEFAULT_CWD;
    this.command = opts.command || CLAUDE_BIN;
    this.commandArgs = Array.isArray(opts.commandArgs) ? opts.commandArgs : [];
    this.listeners = [];
    this.threads = new Map();      // threadId -> { sessionId, cwd }
    this.running = new Map();      // threadId -> child process
    this.sessionStore = opts.sessionStore || null;
    this.connected = false;
  }

  // ── 生命周期 ────────────────────────────────────────
  async connect() { this.connected = true; return this.connectSpawn(); }
  async connectSpawn() { this.log("claude backend ready (no persistent app-server needed)"); return true; }
  async connectWebSocket() { return this.connectSpawn(); }
  async restartSpawn() { this.killAll(); return this.connectSpawn(); }
  async initialize() {
    return { protocolVersion: "1", serverInfo: { name: "claude-code-bridge", version: "0.1.0" } };
  }
  onMessage(listener) { if (typeof listener === "function") this.listeners.push(listener); }
  emit(method, params) {
    const msg = { jsonrpc: "2.0", method, params };
    for (const l of this.listeners) {
      try { l(msg); } catch (e) { console.error(`[claude-im] listener error: ${e.message}`); }
    }
  }
  log(m) { if (this.logLevel === "verbose") console.log(`[claude-im] ${m}`); }

  // ── 线程 ────────────────────────────────────────────
  /**
   * 桥用 extractThreadId(response) = response.result.thread.id 取值。
   * 少一层 `result` 就报 "thread/start did not return a thread id"。
   * 顶层的 threadId/thread 一并保留，兼容其它读法。
   */
  async startThread({ cwd } = {}) {
    const threadId = randomUUID();
    this.threads.set(threadId, { sessionId: null, cwd: cwd || this.cwd });
    return this.threadResponse(threadId);
  }
  async resumeThread({ threadId }) {
    if (!threadId) throw new Error("thread/resume requires a non-empty threadId");
    const persisted = this.sessionStore?.getBackendSession(threadId) || {};
    const cwd = persisted.cwd || this.cwd;
    this.threads.set(threadId, {
      sessionId: persisted.sessionId || null,
      cwd,
    });
    return this.threadResponse(threadId);
  }
  threadResponse(threadId) {
    const thread = { id: threadId, threadId };
    return { result: { thread, threadId }, thread, threadId };
  }
  async listThreads() {
    const threads = [...this.threads.keys()].map((id) => ({ id, threadId: id, updatedAt: Date.now() }));
    return { result: { threads, data: threads }, threads, data: threads };
  }
  /**
   * 桥用 shared/model-catalog.js 解析：只认 response.data（或 response.result.data），
   * 每项必须有 `model` 或 `id`，effort 走 supportedReasoningEfforts。
   * 返回值形状对不上会在启动时抛 "model/list returned no models"。
   */
  async listModels() {
    const configuredModel = cliModelId(this.model);
    const magpieModels = await this.loadMagpieModels();
    const gatewayControlled = Boolean(
      this.env.AGENT_BRIDGE_MODEL_GATEWAY_FILE || this.env.AGENT_BRIDGE_MODEL_GATEWAY_URL
    );
    let catalog = gatewayControlled
      ? magpieModels.filter((item) => !INTERNAL_AUTO_MODEL_RE.test(String(item?.id || "")))
      : magpieModels.filter((item) => claudeModelMatchesAllowed(item, this.allowedModels, configuredModel));
    // 白名单（Claude Code settings.json 的 availableModels）是历史静态副本：
    // Magpie 换过模型/路由组后它一个都对不上。这种情况下以 Magpie 为准，
    // 回退到完整目录，避免选择器被清空——否则连当前模型都选不回来。
    if (!catalog.length && magpieModels.length) {
      catalog = magpieModels.filter((item) => !INTERNAL_AUTO_MODEL_RE.test(String(item?.id || "")));
      this.log(
        `availableModels 白名单未命中任何 Magpie 模型（可能已过期），回退完整目录：${catalog.length} 条`
      );
    }
    const catalogWindows = new Map(
      catalog.map((item) => [item.id.toLowerCase(), Number(item.contextWindow || 0)])
    );
    const seen = new Set();
    const entries = [];
    const push = (rawId, displayName) => {
      const id = toDisplayModelId(rawId, catalog);
      if (!id) return;
      const lower = id.toLowerCase();
      // sub2/* 是 opencodex 的路由名，桥不再经过 opencodex，列出来也选不动
      if (seen.has(lower) || lower.startsWith("sub2/")) return;
      seen.add(lower);
      const source = catalog.find((item) => item.displayId.toLowerCase() === lower);
      entries.push({
        id,
        model: id,
        displayName: String(displayName || "").trim() || id,
        // Magpie 发布的窗口（没发布就是 0，卡片会退回 CLI 报的值）
        contextWindow: catalogWindows.get(String(source?.id || rawId).toLowerCase()) || 0,
        isDefault: configuredModel ? id === configuredModel : false,
        supportedReasoningEfforts: [...SUPPORTED_EFFORTS],
      });
    };
    // 桥当前配置的模型必须进列表且排第一：飞书卡片的当前选中项靠它定位。
    // 配置里可能是完整渠道 id，也可能只是裸模型名，两种都保证能选中。
    const configuredHit = configuredModel
      ? catalog.find((item) => item.displayId.toLowerCase() === configuredModel.toLowerCase())
      : null;
    push(configuredHit ? configuredHit.displayId : configuredModel,
      configuredHit ? configuredHit.displayName : "");
    if (configuredModel && !configuredHit) {
      this.log(`配置的模型 "${configuredModel}" 不在 Magpie 目录里，仍作为条目保留`);
    }
    if (catalog.length) {
      for (const item of catalog) push(item.displayId, item.displayName);
    } else {
      for (const item of STATIC_MODEL_CATALOG) push(item.id, item.displayName);
    }
    if (entries.length && !entries.some((item) => item.isDefault)) {
      entries[0].isDefault = true;
    }
    return { data: entries, models: entries };
  }

  /**
   * Magpie 发布的模型目录，带 TTL 缓存。
   * 拉取失败时退回上一次成功的结果，避免在网络抖动时把选择器清空。
   * 每条都同时保留：
   *   id        Magpie 原始 id（给 claude --model 用）
   *   displayId 飞书展示 id（Magpie 原生 id）
   */
  async loadMagpieModels() {
    if (this.magpieModels) {
      return enrichCcSwitchModels(this.magpieModels, this.channelAliases);
    }
    const now = Date.now();
    if (this.upstreamCache && now - this.upstreamCache.at < MODEL_CATALOG_TTL_MS) {
      return this.upstreamCache.models;
    }
    let models = [];
    try {
      models = await fetchMagpieModels(this.magpieBaseUrl);
    } catch (error) {
      this.log(`拉取 Magpie 模型目录失败：${error.message}`);
    }
    // 注入的测试数据也走同一套补全，渠道别名在这里统一应用
    models = enrichCcSwitchModels(models, this.channelAliases);
    if (!models.length && this.upstreamCache?.models?.length) {
      return this.upstreamCache.models;
    }
    this.upstreamCache = { at: now, models };
    return models;
  }

  // 兼容旧调用名；实际数据源固定为 Magpie。
  async loadCcSwitchModels() {
    return this.loadMagpieModels();
  }

  /**
   * 卡片分母用的上下文窗口，按优先级：
   *   1. cc-switch 发布的窗口（模型说明里的 265K / 1M）——它最清楚这家渠道的真实上限；
   *   2. id 带 [1M] 标记 → 1M；
   *   3. 客户端配置里的 CLAUDE_CODE_MAX_CONTEXT_TOKENS；
   *   4. Claude CLI 报的 modelUsage.contextWindow（不认识的模型名时它会瞎猜，只能垫底）。
   */
  async contextWindowForModel(modelId, cliReported = 0) {
    const id = String(modelId || "").trim();
    const key = id.toLowerCase();
    try {
      const models = await this.loadMagpieModels();
      const hit = models.find((item) => item.id.toLowerCase() === key
        || item.displayId.toLowerCase() === key);
      if (hit && Number(hit.contextWindow) > 0) return Number(hit.contextWindow);
      // 兼容旧 ccs-claude-* 目录条目的 [1M] 标记
      if (hit) {
        try {
          const rawId = toCcSwitchModelId(id, models);
          if (/\[1M\]$/i.test(rawId)) return 1000000;
        } catch {}
      }
    } catch {}
    if (/\[1M\]$/.test(id)) return 1000000;
    const envWindow = Number(this.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS || 0);
    if (envWindow > 0) return envWindow;
    return Number(cliReported) > 0 ? Number(cliReported) : 0;
  }

  async steerTurn(params) {
    return guidance.steer(this, "claude", params);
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
    let tid = threadId;
    if (!tid) ({ threadId: tid } = await this.startThread({ cwd: workspaceRoot }));
    const rawModel = model || this.model;
    const st = this.threads.get(tid) || {
      ...(this.sessionStore?.getBackendSession(tid) || {}),
      cwd: workspaceRoot || this.cwd,
    };
    // 保留会话中的完整模型 ID，仅在启动 CLI 时拆分供应商。
    const claudeModelId = cliModelId(rawModel);
    const providerRoute = resolveClaudeProviderRoute(this.env, claudeModelId);
    st.modelId = claudeModelId;
    delete st.modelProvider;
    // 显式路由避免再次请求网关（独立救援也适用）。
    if (!providerRoute) {
      try {
        st.contextWindow = await this.contextWindowForModel(claudeModelId);
      } catch {}
    }
    this.threads.set(tid, st);
    const turnId = randomUUID();

    // Claude CLI 的 --resume 不能并发复用同一个 session。飞书端连续催问时，
    // 直接并发 spawn 会让多个 Claude 子进程互相抢会话，表现为卡住不回。
    if (this.running.has(tid)) {
      this.emit("turn/started", { threadId: tid, turnId });
      this.emit("item/completed", {
        threadId: tid,
        turnId,
        item: {
          id: `busy-${turnId}`,
          type: "agentMessage",
          text: "⏳ 上一条还在处理中。为避免同一 Claude 会话并发抢占，本条没有重复发送；请等待当前回复，或先停止当前任务后再发。",
        },
      });
      this.emit("turn/completed", { threadId: tid, turnId });
      return { threadId: tid, turnId };
    }

    st.resultError = "";
    let prompt = String(text || "");
    // 附件用 Claude Code 的 @路径 引用语法（而非纯文本路径）：
    // 这样 Claude 会真正 Read 文件；图片（多模态）才会被"看见"，纯文本拼路径读不出图。
    if (attachments.length) {
      const files = attachments.map((a) => a?.path || a?.filePath).filter(Boolean);
      if (files.length) prompt += "\n\n附件：\n" + files.map((f) => `@${f}`).join("\n");
    }

    const args = [...this.commandArgs, "-p", prompt,
      "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
    // 未配置路由时原样传给 CLI；配置路由后只传首个斜杠后的裸模型名。
    const m = providerRoute ? providerRoute.bare : claudeModelId;
    if (m) args.push("--model", m);
    const canGuide = process.platform !== "win32" && this.env.AGENT_BRIDGE_CLI_GUIDANCE === "1";
    const settings = providerRoute ? { availableModels: [m], model: m } : {};
    if (canGuide) settings.hooks = guidance.claudeHooks();
    if (providerRoute || canGuide) args.push("--settings", JSON.stringify(settings));
    if (m !== String(rawModel || "").trim() && rawModel) {
      this.log(`model "${rawModel}" → "${m}"（归一化后传给 Claude CLI）`);
    }
    const normalizedEffort = normalizeEffort(effort);
    if (normalizedEffort) args.push("--effort", normalizedEffort);
    if (isReadOnlyAccessMode(accessMode)) {
      args.push("--permission-mode", "plan", "--disallowedTools", "Bash", "Edit", "Write", "NotebookEdit");
    } else if (isFullAccess(accessMode)) {
      args.push("--dangerously-skip-permissions");
    }
    if (st.sessionId) args.push("--resume", st.sessionId);

    this.emit("turn/started", { threadId: tid, turnId });

    const childEnv = { ...this.env };
    if (providerRoute) {
      delete childEnv.ANTHROPIC_API_KEY;
      delete childEnv.ANTHROPIC_CUSTOM_HEADERS;
      delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;
      childEnv.ANTHROPIC_BASE_URL = providerRoute.baseURL;
      childEnv.ANTHROPIC_AUTH_TOKEN = providerRoute.apiKey;
      childEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = providerRoute.bare;
      childEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = providerRoute.bare;
      childEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = providerRoute.bare;
      childEnv.ANTHROPIC_SMALL_FAST_MODEL = providerRoute.bare;
      childEnv.ANTHROPIC_MODEL = providerRoute.bare;
      childEnv.CLAUDE_CODE_SUBAGENT_MODEL = providerRoute.bare;
      childEnv.ANTHROPIC_DEFAULT_FABLE_MODEL = providerRoute.bare;
    }
    const child = spawn(this.command, args, {
      // 未配置路由时环境原样继承；配置路由时只在子进程注入所选 provider 的地址与密钥。
      cwd: st.cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"],
    });

    let buf = "";
    let sawText = false;
    let termination = null;
    let killTimer;
    const openItems = new Map();
    const closed = new Promise((resolve) => child.once("close", resolve));
    // A result or signal is not process exit. Keep the resume slot until close.
    const terminate = (method, reason) => {
      if (!termination) {
        termination = { method, reason };
        guidance.closeGuidance(this, tid, entry);
        try { child.kill("SIGTERM"); } catch {}
        killTimer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
        }, 5000);
        killTimer.unref();
      }
      return closed;
    };
    const fail = (reason) => terminate("turn/failed", reason);
    const entry = { child, turnId, canGuide, cancel: () => terminate("turn/cancelled") };
    this.running.set(tid, entry);
    let firstTimer = setTimeout(
      () => fail(`后端 ${Math.round(FIRST_EVENT_TIMEOUT_MS / 1000)} 秒内没有任何响应，已中止。常见原因：上游不可用、模型名无效、认证过期。`),
      FIRST_EVENT_TIMEOUT_MS
    );
    const turnTimer = setTimeout(
      () => fail(`本轮超过 ${Math.round(TURN_TIMEOUT_MS / 60000)} 分钟未完成，已中止。`),
      TURN_TIMEOUT_MS
    );
    const clearFirst = () => { if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; } };

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const drainStdoutLines = (flush = false) => {
      if (flush) buf += stdoutDecoder.end();
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        sawText = this.translate(ev, tid, turnId, st, openItems) || sawText;
      }
      if (flush) {
        const tail = buf.trim();
        buf = "";
        if (tail) {
          try {
            const ev = JSON.parse(tail);
            sawText = this.translate(ev, tid, turnId, st, openItems) || sawText;
          } catch {}
        }
      }
    };
    child.stdout.on("data", (chunk) => {
      if (termination) return;
      clearFirst();                       // 有任何输出就说明后端活着
      buf += stdoutDecoder.write(chunk);
      drainStdoutLines(false);
    });

    let stderr = "";
    child.stderr.on("data", (c) => { stderr += stderrDecoder.write(c); });

    child.on("close", (code) => {
      if (!termination) drainStdoutLines(true);
      stderr += stderrDecoder.end();
      clearFirst(); clearTimeout(turnTimer); clearTimeout(killTimer);
      if (this.running.get(tid) !== entry) return;
      guidance.closeGuidance(this, tid, entry);
      this.running.delete(tid);
      for (const [id, info] of openItems) {
        const meta = typeof info === "string" ? { type: info } : info;
        this.emit("item/completed", { threadId: tid, turnId, item: { id, ...meta } });
      }
      if (termination?.method === "turn/cancelled") {
        this.emit("turn/cancelled", { threadId: tid, turnId });
      } else if (code === 0 && !st.resultError && !termination) {
        this.emit("turn/completed", { threadId: tid, turnId });
      } else {
        this.emit("turn/failed", {
          threadId: tid, turnId,
          error: { message: termination?.reason || st.resultError || (stderr || `claude exited ${code}`).slice(0, 600) },
        });
      }
    });
    child.on("error", (err) => {
      termination ||= { method: "turn/failed", reason: err.message };
    });

    return { threadId: tid, turnId };
  }

  persistBackendSession(threadId, state) {
    if (!this.sessionStore || !state?.sessionId) {
      return;
    }
    try {
      this.sessionStore.setBackendSession(threadId, {
        sessionId: state.sessionId,
        cwd: state.cwd,
      });
    } catch (error) {
      this.log(`failed to persist Claude session mapping: ${error.message}`);
    }
  }

  /** Claude stream-json 事件 → 桥认识的 Codex 事件。返回是否产出过正文。 */
  translate(ev, threadId, turnId, st, openItems) {
    const t = ev?.type;
    const run = this.running.get(threadId);
    if (run?.canGuide && run.turnId === turnId && t === "result") run.sawResult = true;

    if (t === "system" && ev.subtype === "init") {
      if (ev.session_id) {
        if (run?.canGuide && run.turnId === turnId) run.guidanceSession = ev.session_id;
        st.sessionId = ev.session_id;
        this.threads.set(threadId, st);
        this.persistBackendSession(threadId, st);
      }
      return false;
    }

    // 上游抖动时 Claude 会自己重试（可能 10 次 × 60 秒）。
    // 不透出的话，飞书那头就是纯静默——必须让人看见"在重试"，而不是以为死了。
    if (t === "system" && ev.subtype === "api_retry") {
      const wait = Math.round((ev.retry_delay_ms || 0) / 1000);
      this.emit("item/completed", {
        threadId, turnId,
        item: {
          id: `retry-${turnId}-${ev.attempt || 0}`,
          type: "agentMessage",
          text: `⏳ 上游返回 ${ev.error_status || "错误"}，第 ${ev.attempt || 1}/${ev.max_retries || "?"} 次重试，等待 ${wait}s…`,
        },
      });
      return false;
    }

    // 流式正文增量 —— 桥靠这个做打字机效果。
    // 契约是 item/agentMessage/delta（opencode/grok/chuang 后端都发这个），
    // 桥的 message-utils 只认 delta 和 item/completed(agentMessage) 当正文；
    // 之前发 item/started(streaming) 会被消息层整个丢弃，飞书端只有最后
    // item/completed 那一下才出字，长回答表现为长时间转圈后整段冒出。
    if (t === "stream_event") {
      const d = ev.event?.delta;
      if (d?.type === "text_delta" && d.text) {
        this.emit("item/agentMessage/delta", {
          threadId, turnId, delta: d.text,
        });
        return true;
      }
      if (d?.type === "thinking_delta" && d.thinking) {
        st.streamedThinkingTurnId = turnId;
        this.emit("item/reasoning/summaryTextDelta", {
          threadId, turnId, itemId: `claude-think-${turnId}-${ev.event?.index ?? 0}`, delta: d.thinking,
        });
        return false;
      }
      return false;
    }

    if (t === "assistant") {
      let produced = false;
      for (const c of ev.message?.content || []) {
        if (c.type === "thinking" && c.thinking && st.streamedThinkingTurnId !== turnId) {
          this.emit("item/reasoning/summaryPartAdded", {
            threadId, turnId, itemId: `claude-think-${turnId}`, summary: c.thinking, replaceSummary: true,
          });
        } else if (c.type === "text" && c.text) {
          this.emit("item/completed", {
            threadId, turnId,
            item: { id: `msg-${turnId}`, type: "agentMessage", text: c.text },
          });
          openItems.delete(`msg-${turnId}`);
          produced = true;
        } else if (c.type === "tool_use") {
          const id = c.id || randomUUID();
          const isShell = /^(Bash|BashOutput)$/.test(c.name);
          const type = isShell ? "commandExecution" : "mcpToolCall";
          const command = isShell ? String(c.input?.command || "").slice(0, 400) : undefined;
          this.emit("item/started", {
            threadId, turnId,
            item: {
              id, type, name: c.name,
              command,
              arguments: isShell ? undefined : c.input,
            },
          });
          openItems.set(id, { type, name: c.name, ...(command !== undefined ? { command } : {}) });
        }
      }
      const u = ev.message?.usage;
      if (u) {
        const liveStepTokens = Number(u.input_tokens || 0)
          + Number(u.cache_read_input_tokens || 0)
          + Number(u.cache_creation_input_tokens || 0)
          + Number(u.output_tokens || 0);
        this.emit("thread/tokenUsage/updated", {
          threadId, turnId,
          tokenUsage: buildCardUsage(
            { inputTokens: u.input_tokens || 0, outputTokens: u.output_tokens || 0, totalTokens: liveStepTokens },
            st.contextWindow || 0
          ),
        });
      }
      return produced;
    }

    if (t === "user") {
      for (const c of ev.message?.content || []) {
        if (c.type === "tool_result" && openItems.has(c.tool_use_id)) {
          const info = openItems.get(c.tool_use_id);
          const meta = typeof info === "string" ? { type: info } : info;
          this.emit("item/completed", {
            threadId, turnId,
            item: {
              id: c.tool_use_id, ...meta,
              output: typeof c.content === "string" ? c.content.slice(0, 2000) : undefined,
              status: c.is_error ? "failed" : "completed",
            },
          });
          openItems.delete(c.tool_use_id);
        }
      }
      return false;
    }

    if (t === "result") {
      if (ev.session_id) {
        st.sessionId = ev.session_id;
        this.threads.set(threadId, st);
        this.persistBackendSession(threadId, st);
      }
      // 用量与上下文窗口。
      // 分母 contextWindow：取 inputTokens 最大的那条 modelUsage 条目。会话里可能同时有
      // haiku 之类旁路模型（起标题/摘要）的条目，`Object.values()[0]` 会随机取到它的窗口。
      const muList = ev.modelUsage && typeof ev.modelUsage === "object"
        ? Object.values(ev.modelUsage).filter((m) => m && typeof m === "object")
        : [];
      const mu = muList.sort(
        (a, b) => Number(b?.inputTokens || 0) - Number(a?.inputTokens || 0)
      )[0] || null;
      const ctxWindow = Number(mu?.contextWindow || 0);
      // 卡片分母：发消息时已经按 cc-switch 目录定好了（见 contextWindowForModel）。
      // 那时还没拿到 CLI 报的值，这里只补空位——CLI 对 `ccs-claude-*` 这种它不认识
      // 的名字会瞎猜窗口（实测给 5yuantoken 那条报了 1M，实际 265K），不能让它覆盖。
      if (!st.contextWindow && ctxWindow > 0) st.contextWindow = ctxWindow;
      const ru = ev.usage || {};
      const inputTokens = Number(mu?.inputTokens ?? ru.input_tokens ?? 0);
      const outputTokens = Number(mu?.outputTokens ?? ru.output_tokens ?? 0);
      // Use the result's whole-turn counts, not individual streamed content blocks.
      const turnCache = splitCacheUsage(ru.input_tokens, ru.cache_read_input_tokens, ru.cache_creation_input_tokens)
        || splitCacheUsage(mu?.inputTokens, mu?.cacheReadInputTokens, mu?.cacheCreationInputTokens);
      // 分子 totalTokens：必须用 transcript 里的单次真实用量，不能用上面的累计值，
      // 否则一轮里每多一次工具调用就多算一份上下文（见 readLiveContextTokens）。
      const liveContext = readLiveContextTokens(st.sessionId, st.cwd || this.cwd);
      // transcript 偶尔读不到（首轮还没落盘 / 尾部窗口错位）：沿用上一轮的真实值。
      // 绝不能退回 inputTokens+outputTokens——那是整轮累计，会虚高十倍，就是 10-09 那个 bug。
      if (liveContext > 0) st.lastLiveContext = liveContext;
      const totalTokens = st.lastLiveContext || (inputTokens + outputTokens);
      if (inputTokens || outputTokens || ctxWindow || totalTokens || turnCache?.inputTokens) {
        const tokenUsage = buildCardUsage({ inputTokens, outputTokens, totalTokens }, st.contextWindow || 0);
        if (turnCache) tokenUsage.turnCache = turnCache;
        this.emit("thread/tokenUsage/updated", { threadId, turnId, tokenUsage });
      }
      if (ev.is_error) {
        const msg = String(
          ev.result
          || (Array.isArray(ev.errors) ? ev.errors.join("; ") : "")
          || "unknown error"
        ).slice(0, 600);
        // 坏 session 自愈：--resume 找不到会话时清掉映射，下一轮不带 --resume 重开，
        // 免得线程永久卡在「每轮都失败」。
        if (st.sessionId && /No conversation found|session id.*not found|could not find.*session/i.test(msg)) {
          st.sessionId = null;
          this.threads.set(threadId, st);
          try { this.sessionStore?.setBackendSession(threadId, { sessionId: "", cwd: st.cwd }); } catch {}
        }
        st.resultError = msg;
      }
      return false;
    }
    return false;
  }

  // ── 兼容桥调用的其余方法 ────────────────────────────
  async sendRequest(method, params = {}) {
    switch (method) {
      case "thread/start": return this.startThread({ cwd: params?.cwd });
      case "thread/resume": return this.resumeThread({ threadId: params?.threadId });
      case "thread/list": return this.listThreads();
      case "model/list": return this.listModels();
      case "turn/start": return this.sendUserMessage({
        threadId: params?.threadId,
        text: extractText(params?.input),
        attachments: params?.attachments || [],
        model: params?.model,
        effort: params?.effort,
        accessMode: params?.accessMode,
        workspaceRoot: params?.workspaceRoot || "",
      });
      case "turn/interrupt": return this.interrupt(params?.threadId, params?.turnId);
      default: this.log(`unhandled method ${method}`); return {};
    }
  }
  async sendNotification() { return {}; }
  async sendResponse() { return {}; }
  sendRaw() { return {}; }
  async interrupt(threadId, turnId) {
    const e = this.running.get(threadId);
    if (turnId && e?.turnId && turnId !== e.turnId) return {};
    const cancelledTurnId = turnId || e?.turnId || "";
    if (e && typeof e.cancel === "function") {
      await e.cancel();
      return {};
    } else if (e && typeof e.kill === "function") {
      try { e.kill("SIGTERM"); } catch {}
      this.running.delete(threadId);
    }
    this.emit("turn/cancelled", { threadId, turnId: cancelledTurnId });
    return {};
  }
  killAll() {
    for (const e of this.running.values()) {
      try {
        if (e && typeof e.cancel === "function") e.cancel();
        else if (e && typeof e.kill === "function") e.kill("SIGTERM");
      } catch {}
    }
    this.running.clear();
  }
  rejectAllPending() { this.killAll(); }
  getRequestTimeoutMs() { return 300000; }
  handleIncoming() {}
}

function normalizeEffort(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return SUPPORTED_EFFORTS.has(normalized) ? normalized : "";
}

function isReadOnlyAccessMode(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "group-readonly" || normalized === "bot-relay";
}

function isFullAccess(value) {
  return String(value || "").trim().toLowerCase() === "full-access";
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
  ClaudeRpcClient,
  CodexRpcClient: ClaudeRpcClient,
  bareModelName,
  fetchMagpieModels,
  fetchCcSwitchModels: fetchMagpieModels,
  parseCcSwitchModelId,
  readClaudeAllowedModels,
  readClaudeSettingsModels,
  toCcSwitchModelId,
  toDisplayModelId,
};
