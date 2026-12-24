"use strict";

// Reuse Gemini's one-process-per-turn lifecycle, not its CLI flags or wire format.
const path = require("path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { GeminiRpcClient } = require("../gemini/rpc-client");
const guidance = require("../cli-guidance");
const { splitCacheUsage } = require("../../shared/cache-usage");
const exec = promisify(execFile);

const ANTIGRAVITY_CONTEXT_WINDOW = 1048576;
const READONLY_DENY_RULES = [
  "write_file(*)", "edit_file(*)", "write_to_file(*)",
  "replace_file_content(*)", "multi_replace_file_content(*)", "sed_file(*)",
  "command(*)", "run_command(*)", "send_command_input(*)",
  "call_mcp_tool(*)", "notebook_edit(*)", "notebook_execution(*)", "delete_knowledge(*)",
  "invoke_subagent(*)", "define_subagent(*)", "manage_subagents(*)",
  "browser_subagent(*)", "open_browser_url(*)", "browser_click_element(*)",
  "browser_input(*)", "execute_browser_javascript(*)",
  "run_workflow(*)", "schedule(*)", "send_message(*)", "manage_inbox(*)", "manage_task(*)", "generate_image(*)",
];

// `agy models` emits a tab-separated id and label per variant. Keep the
// actual ids so switching effort never invents an unsupported model name.
function parseModels(output, preferred, preferredEffort) {
  const groups = new Map();
  for (const line of output.split(/\r?\n/)) {
    const [id, label] = line.trim().split("\t");
    if (!id || !label) continue;
    const match = id.match(/^(.+)-(none|low|medium|high|xhigh|max)$/);
    const model = match?.[1] || id;
    const level = match?.[2] || "";
    if (!groups.has(model)) {
      groups.set(model, {
        model, displayName: label.replace(/ \((none|low|medium|high|xhigh|max)\)$/i, ""), variants: new Map(),
      });
    }
    groups.get(model).variants.set(level, id);
  }
  if (!groups.size) throw new Error("Antigravity CLI: agy models returned no usable models");
  const levels = ["none", "low", "medium", "high", "xhigh", "max"];
  return [...groups.values()].map(({ model, displayName, variants }, index) => {
    const supportedReasoningEfforts = levels.filter((effort) => variants.has(effort));
    const isDefault = preferred ? model === preferred : index === 0;
    const defaultReasoningEffort = isDefault && variants.has(preferredEffort)
      ? preferredEffort
      : variants.has("medium") ? "medium" : supportedReasoningEfforts[0] || "";
    return {
      id: model, model, displayName, variants, supportedReasoningEfforts, defaultReasoningEffort,
      isDefault,
    };
  });
}

function isReadOnlyAccessMode(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "group-readonly" || normalized === "bot-relay";
}

function numberOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function buildReadOnlySettings(workspaceRoot, extraAllowDirs = []) {
  const allow = [];
  const seen = new Set();
  const addDir = (dir) => {
    const trimmed = String(dir || "").trim();
    if (!trimmed) return;
    const rule = `read_file(${path.resolve(trimmed).replace(/[\\/]+$/, "")}/*)`;
    if (!seen.has(rule)) { seen.add(rule); allow.push(rule); }
  };
  addDir(workspaceRoot);
  for (const dir of Array.isArray(extraAllowDirs) ? extraAllowDirs : []) addDir(dir);
  return JSON.stringify({ permissions: { ...(allow.length ? { allow } : {}), deny: READONLY_DENY_RULES } });
}

function buildAntigravityToolItem(step, previous = {}) {
  const stepIndex = step?.step_index ?? step?.stepIndex ?? 0;
  const id = previous.id || `tool-${stepIndex}`;
  const info = step?.tool_info && typeof step.tool_info === "object" ? step.tool_info : {};
  const toolName = String(step?.tool_name || info.name || previous.toolName || previous.name || "tool").trim();
  const params = info.parameters && typeof info.parameters === "object" ? info.parameters : (previous.arguments || {});
  const isShell = /^(run_command|command|bash|shell)$/i.test(toolName);
  const isWebSearch = /^(search_web|web_search)$/i.test(toolName);
  const type = isShell ? "commandExecution" : isWebSearch ? "webSearch" : "mcpToolCall";
  const command = isShell ? String(params.CommandLine || params.command || params.cmd || previous.command || "").slice(0, 400) : undefined;
  const query = isWebSearch ? String(params.query || params.Query || previous.query || "").slice(0, 200) : undefined;
  const rawErr = info.error;
  const errorText = typeof rawErr === "string" ? rawErr : (rawErr && typeof rawErr === "object" ? String(rawErr.message || rawErr.type || "") : "");
  const outputRaw = info.output ?? info.result ?? previous.output ?? "";
  const output = typeof outputRaw === "string" ? outputRaw.slice(0, 2000) : "";
  const state = String(step?.state || "").toUpperCase();
  const status = state === "ERROR" || Boolean(errorText) ? "failed" : state === "DONE" ? "completed" : "started";
  return {
    ...previous, id, type, name: toolName, toolName,
    ...(command !== undefined ? { command } : {}),
    ...(query !== undefined ? { query } : {}),
    ...(!isShell && !isWebSearch ? { arguments: params } : {}),
    ...(output ? { output } : {}),
    ...(errorText ? { error: errorText } : {}),
    status,
  };
}

function buildAntigravityUsage(rawUsage, liveContextOverride = 0) {
  if (!rawUsage || typeof rawUsage !== "object") return null;
  const inputTokens = numberOrZero(rawUsage.input_tokens ?? rawUsage.inputTokens);
  const outputTokens = numberOrZero(rawUsage.output_tokens ?? rawUsage.outputTokens);
  const thinkingTokens = numberOrZero(rawUsage.thinking_tokens ?? rawUsage.thinkingTokens);
  const hasCache = rawUsage.cache_read_tokens !== undefined || rawUsage.cacheReadTokens !== undefined || rawUsage.cached_input_tokens !== undefined;
  const cacheRead = numberOrZero(rawUsage.cache_read_tokens ?? rawUsage.cacheReadTokens ?? rawUsage.cached_input_tokens);
  const totalTokens = numberOrZero(rawUsage.total_tokens ?? rawUsage.totalTokens) || (inputTokens + outputTokens);
  const liveContextTokens = liveContextOverride > 0 ? liveContextOverride : (inputTokens + cacheRead + outputTokens);
  if (!inputTokens && !outputTokens && !totalTokens && !liveContextTokens && !cacheRead) return null;
  const turnCache = hasCache ? splitCacheUsage(inputTokens, cacheRead, 0) : null;
  return {
    inputTokens, outputTokens, totalTokens,
    last: { inputTokens, outputTokens, ...(thinkingTokens > 0 ? { reasoningOutputTokens: thinkingTokens } : {}), totalTokens: liveContextTokens },
    modelContextWindow: ANTIGRAVITY_CONTEXT_WINDOW,
    ...(turnCache ? { turnCache } : {}),
  };
}

class AntigravityRpcClient extends GeminiRpcClient {
  constructor(options = {}) {
    const env = { ...(options.env || process.env) };
    const canGuide = process.platform !== "win32" && env.AGENT_BRIDGE_CLI_GUIDANCE === "1";
    const command = options.command || env.AGENT_BRIDGE_ANTIGRAVITY_COMMAND || "agy";
    const privateAdminOnly = /^(1|true|yes|on)$/i.test((env.AGENT_BRIDGE_PRIVATE_ADMIN_ONLY || "").trim());
    const model = options.model || env.AGENT_BRIDGE_DEFAULT_CODEX_MODEL || "";
    const effort = env.AGENT_BRIDGE_DEFAULT_CODEX_EFFORT || "";
    const readOnlyAllowDirs = String(env.AGENT_BRIDGE_ANTIGRAVITY_READONLY_ALLOW_DIRS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const turnTimeoutMs = options.turnTimeoutMs ?? env.AGENT_BRIDGE_ANTIGRAVITY_TURN_TIMEOUT_MS ?? env.AGENT_BRIDGE_TURN_TIMEOUT_MS;
    const firstEventTimeoutMs = options.firstEventTimeoutMs ?? env.AGENT_BRIDGE_ANTIGRAVITY_FIRST_EVENT_TIMEOUT_MS ?? env.AGENT_BRIDGE_FIRST_EVENT_TIMEOUT_MS;
    // Tool processes don't need the Feishu bot credentials or other bridge settings.
    for (const key of Object.keys(env)) {
      if (/^(FEISHU_|LARK_|AGENT_BRIDGE_|CODEX_IM_)/.test(key)) delete env[key];
    }
    super({
      ...options,
      command,
      env,
      ...(turnTimeoutMs !== undefined ? { turnTimeoutMs } : {}),
      ...(firstEventTimeoutMs !== undefined ? { firstEventTimeoutMs } : {}),
    });
    this.cliName = "Antigravity";
    this.canGuide = canGuide;
    this.privateAdminOnly = privateAdminOnly;
    this.model = model;
    this.defaultEffort = effort;
    this.readOnlyAllowDirs = readOnlyAllowDirs;
    this.sessionStore = options.sessionStore;
    this.catalog = [];
  }

  async initialize() {
    if (!this.connected) await this.connect();
    await this.listModels();
    return { protocolVersion: "1", serverInfo: { name: "antigravity-cli-bridge", version: "1.0.0" } };
  }

  async listModels() {
    const { stdout } = await exec(this.command, [...this.commandArgs, "models"], {
      env: this.env, cwd: this.defaultCwd, timeout: 15000, windowsHide: true,
    });
    const catalog = parseModels(stdout, this.model, this.defaultEffort);
    // The common bridge otherwise substitutes its first model at startup.
    if (this.model && this.model !== "default" && !catalog.some((m) => m.isDefault)) {
      this.catalog = [];
      throw new Error("Antigravity CLI: configured model unavailable; check agy models");
    }
    this.catalog = catalog;
    const data = this.catalog.map(({ variants, ...entry }) => entry);
    return { data, models: data, result: { data } };
  }

  async listThreads() {
    const result = await super.listThreads();
    for (const entry of result.data) entry.source = "antigravity";
    return result;
  }

  async resumeThread({ threadId, cwd } = {}) {
    const saved = this.sessionStore?.getBackendSession(threadId);
    const current = this.threads.get(threadId);
    if (!current && !saved?.sessionId) throw new Error("Antigravity thread not found");
    const response = await super.resumeThread({ threadId, cwd: cwd || current?.cwd || saved?.cwd });
    // A bridge thread UUID is never an agy conversation ID.
    this.threads.get(threadId).sessionId = current?.sessionId || saved?.sessionId || "";
    return response;
  }

  async steerTurn(params) {
    return guidance.steer(this, "antigravity", params);
  }

  async sendUserMessage(params = {}) {
    if (!this.catalog.length) await this.listModels();
    const id = params.model || this.model;
    const entry = id && id !== "default" ? this.catalog.find((m) => m.id === id) : this.catalog.find((m) => m.isDefault);
    if (!entry) throw new Error("Antigravity CLI: unknown model, refresh /model");
    const effort = params.effort || (entry.isDefault && this.defaultEffort) || entry.defaultReasoningEffort;
    const variant = !entry.supportedReasoningEfforts.length && entry.variants.has("")
      ? entry.variants.get("")
      : entry.variants.get(effort) || (!params.effort ? entry.variants.get(entry.defaultReasoningEffort) : undefined);
    if (!variant) throw new Error("Antigravity CLI: unsupported effort for this model");
    const state = this.threads.get(params.threadId);
    if (state && params.workspaceRoot && path.resolve(state.cwd) !== path.resolve(params.workspaceRoot)) {
      throw new Error("Antigravity conversation belongs to another workspace");
    }
    return super.sendUserMessage({ ...params, model: variant });
  }

  buildArgs({ prefix = [], prompt, model, sessionId, accessMode, workspaceRoot = "" }) {
    const normalizedAccessMode = String(accessMode || "").trim().toLowerCase();
    const readOnly = isReadOnlyAccessMode(normalizedAccessMode);
    // Auto-approval is opt-in and limited to a private admin-only bridge;
    // group-readonly and bot-relay enforce --sandbox + explicit permission deny rules.
    const permission = !readOnly && this.privateAdminOnly && normalizedAccessMode === "full-access"
      ? "--dangerously-skip-permissions" : "--sandbox";
    const args = [...prefix, permission, "--disable-slash-commands", "--output-format", "stream-json", "--model", model];
    if (readOnly) args.push("--settings", buildReadOnlySettings(workspaceRoot || this.defaultCwd, this.readOnlyAllowDirs));
    if (sessionId) args.push("--conversation", sessionId);
    return [...args, "--print", prompt];
  }

  attachTurn(run) {
    run.child.stdout.setEncoding("utf8");
    run.completedToolIds = new Set();
    run.lastStepContextTokens = 0;
    super.attachTurn(run);
  }

  translateEvent(run, event) {
    if (run.settled || run.streamError) return;
    const id = event?.conversation_id || event?.step_update?.conversation_id || event?.result?.conversation_id;
    if (id && run.state.sessionId && id !== run.state.sessionId) {
      this.failRun(run, "Antigravity returned a different conversation");
      return;
    }
    if (event?.event === "init" && typeof id === "string" && id) {
      try {
        this.sessionStore?.setBackendSession(run.threadId, { sessionId: id, cwd: run.state.cwd });
      } catch {
        this.failRun(run, "Antigravity conversation could not be saved");
        return;
      }
      run.state.sessionId = id;
      if (this.canGuide) run.guidanceSession = id;
      run.state.updatedAt = Date.now();
    } else if (event?.event === "step_update") {
      const step = event.step_update;
      const stepType = String(step?.step_type || "").toLowerCase();
      const stepState = String(step?.state || "").toUpperCase();
      if (stepType === "tool") {
        const key = `tool-${step?.step_index ?? step?.stepIndex ?? run.toolItems.size}`;
        const prev = run.toolItems.get(key);
        const item = buildAntigravityToolItem(step, prev || { id: key });
        run.toolItems.set(item.id, item);
        if (!prev) this.emit("item/started", { threadId: run.threadId, turnId: run.turnId, item });
        if ((stepState === "DONE" || stepState === "ERROR") && !run.completedToolIds?.has(item.id)) {
          run.completedToolIds?.add(item.id);
          this.emit("item/completed", { threadId: run.threadId, turnId: run.turnId, item });
        }
      } else if (stepType === "thinking" || stepType === "thought") {
        const delta = step.text_delta ?? step.thinking_delta ?? step.thought_delta;
        if (typeof delta === "string" && delta) {
          this.emit("item/reasoning/summaryTextDelta", { threadId: run.threadId, turnId: run.turnId, itemId: `agy-think-${step?.step_index ?? 0}`, delta });
        }
      } else if (stepType === "agent_response") {
        const thinkDelta = step.thinking_delta ?? step.thought_delta;
        if (typeof thinkDelta === "string" && thinkDelta) {
          this.emit("item/reasoning/summaryTextDelta", { threadId: run.threadId, turnId: run.turnId, itemId: `agy-think-${step?.step_index ?? 0}`, delta: thinkDelta });
        }
        if (typeof step.text_delta === "string" && step.text_delta) {
          super.translateEvent(run, { type: "message", role: "assistant", content: step.text_delta });
        }
      }
      if (step?.usage && typeof step.usage === "object") {
        const stepLive = numberOrZero(step.usage.input_tokens ?? step.usage.inputTokens)
          + numberOrZero(step.usage.cache_read_tokens ?? step.usage.cacheReadTokens)
          + numberOrZero(step.usage.output_tokens ?? step.usage.outputTokens);
        if (stepLive > 0) run.lastStepContextTokens = stepLive;
        const tokenUsage = buildAntigravityUsage(step.usage, run.lastStepContextTokens);
        if (tokenUsage) this.emit("thread/tokenUsage/updated", { threadId: run.threadId, turnId: run.turnId, tokenUsage });
      }
    } else if (event?.event === "result") {
      const result = event.result;
      run.sawResult = true;
      if (result?.status !== "SUCCESS" || result.error) {
        const exhausted = /accounts exhausted/i.test(result?.error || "");
        run.streamError = exhausted ? "Antigravity 暂无可用账号，请稍后重试。" : "Antigravity CLI 返回失败，请检查登录状态和模型可用性。";
        return;
      }
      // The CLI repeats the streamed answer in result.response. Append only missing text.
      const response = result.response;
      if (typeof response === "string" && response.startsWith(run.text)) {
        super.translateEvent(run, { type: "message", role: "assistant", content: response, delta: false });
      }
      if (!run.text.trim() || !run.state.sessionId) run.streamError = "Antigravity returned an incomplete response";
      const tokenUsage = buildAntigravityUsage(result.usage, run.lastStepContextTokens);
      if (tokenUsage) this.emit("thread/tokenUsage/updated", { threadId: run.threadId, turnId: run.turnId, tokenUsage });
    }
  }

  failRun(run, message) {
    guidance.closeGuidance(this, run.threadId, run);
    super.failRun(run, message);
  }

  async interrupt(threadId, expectedTurnId = "") {
    const run = this.running.get(threadId);
    if (run && (!expectedTurnId || run.turnId === expectedTurnId)) guidance.closeGuidance(this, threadId, run);
    return super.interrupt(threadId, expectedTurnId);
  }

  finishRun(run, code, signal) {
    if (run.settled) return;
    guidance.closeGuidance(this, run.threadId, run);
    if (run.buffer.trim()) this.handleStdout(run, "\n");
    if (!run.sawResult || code !== 0) run.streamError ||= "Antigravity CLI 未正常完成，请检查登录状态和模型可用性。";
    super.finishRun(run, code, signal);
  }
}

module.exports = { AntigravityRpcClient, buildReadOnlySettings, buildAntigravityUsage };
