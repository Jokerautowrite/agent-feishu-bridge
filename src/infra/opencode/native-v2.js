"use strict";

const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const enc = encodeURIComponent;
const sessionPath = id => `/session/${enc(id)}`;

// OpenCode 2.x has one global event stream. A prompt response is an inbox
// receipt, not an assistant message. Only the matching history can close a turn.
class NativeV2 {
  constructor(bridge, headers) {
    this.bridge = bridge;
    this.headers = headers;
    this.base = bridge.serverUrl.replace(/\/$/, "") + "/api";
    this.active = new Map();
  }

  async request(path, body, { method = body === undefined ? "GET" : "POST", signal, timeout = 12000 } = {}) {
    const deadline = AbortSignal.timeout(timeout);
    const resp = await fetch(this.base + path, {
      method, redirect: "error", headers: this.headers(body === undefined ? {} : { "Content-Type": "application/json" }),
      body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    if (!resp.ok) {
      await resp.body?.cancel();
      throw Object.assign(new Error(`OpenCode v2 ${method} HTTP ${resp.status}`), { status: resp.status });
    }
    if (resp.status === 204) return {};
    if (!resp.headers.get("content-type")?.includes("application/json")) throw Error("OpenCode v2 expected JSON");
    return resp.json();
  }

  async events(options) {
    const { createClient } = await import("@opencode-ai/sdk/v2/gen/client");
    const client = createClient({ baseUrl: this.base, headers: this.headers() });
    return client.sse.get({ url: "/event", ...options, redirect: "error" });
  }

  async start(cwd, extra = {}) {
    const { data } = await this.request("/session", {
      title: "Feishu chat (agent-feishu-bridge)", ...(cwd && { location: { directory: cwd } }), ...extra,
    });
    if (!data?.id || !data.location?.directory) throw Error("OpenCode v2 invalid session receipt");
    return data;
  }

  async resume(id) {
    try {
      const { data } = await this.request(sessionPath(id));
      if (data?.id !== id || !data.location?.directory) throw Error("OpenCode v2 mismatched session");
      return data;
    } catch (error) {
      if (error.status === 404) throw Error("opencode session not found: " + id);
      throw error;
    }
  }

  async list(limit) {
    const { data } = await this.request(`/session?limit=${Number(limit)}&archived=false`);
    if (!Array.isArray(data)) throw Error("OpenCode v2 invalid session list");
    return data.map(s => ({ id: s.id, cwd: s.location?.directory || "", name: s.title || "",
      updatedAt: s.time?.updated || 0, source: "unknown" }));
  }

  models() {
    // The startup listModels() call warms the same cache used by the first turn.
    // A concurrent refresh must not race it or start another retry loop.
    this.modelLoad ??= this.readModels().finally(() => { this.modelLoad = null; });
    return this.modelLoad;
  }

  async readModels() {
    // Plugin startup can expose an empty snapshot, then just built-in models.
    // The provider can appear before its configured model. Don't cache a
    // transient built-in default when the bridge specifies a qualified route.
    const expected = this.bridge.catalogDefault;
    const signal = AbortSignal.timeout(8000);
    let available, defaultId, attempts = 0;
    try {
      for (let wait = 250; ; wait = Math.min(wait * 2, 1000)) {
        attempts++;
        const catalog = await this.request("/model", undefined, { signal });
        if (!Array.isArray(catalog?.data)) throw Error("Invalid OpenCode v2 model list");
        available = catalog.data.filter(m => m?.enabled && m.id && m.providerID);
        if (available.length && (!expected || available.some(m =>
          m.providerID === expected.providerID && m.id === expected.modelID))) break;
        await delay(wait, undefined, { signal });
      }
      if (expected) {
        defaultId = expected.id;
      } else {
        const { data } = await this.request("/model/default", undefined, { signal });
        if (data?.providerID && data.id) defaultId = `${data.providerID}/${data.id}`;
      }
      signal.throwIfAborted();
    } catch (error) {
      if (signal.aborted) throw Error("OpenCode 模型目录在 8 秒内未就绪，请稍后重试。", { cause: error });
      throw error;
    }
    const provider = Object.create(null);
    const variants = new Map();
    const data = [];
    let model = "";
    for (const m of available) {
      const id = `${m.providerID}/${m.id}`;
      const isDefault = id === defaultId;
      if (isDefault) model = id;
      const efforts = (m.variants || []).map(v => v.id).filter(Boolean);
      data.push({ id, model: id, displayName: m.name || id, isDefault, supportedReasoningEfforts: efforts });
      (provider[m.providerID] ||= { models: Object.create(null) }).models[m.id] = { name: m.name, limit: m.limit };
      if (!variants.has(m.providerID)) variants.set(m.providerID, new Map());
      variants.get(m.providerID).set(m.id, efforts);
    }
    if (!this.bridge.configFetched || attempts > 1) {
      console.log(`[opencode-im] native v2 model catalog ready: ${data.length} enabled, ${attempts} read(s)`);
    }
    this.bridge.configCache = { model, provider };
    this.bridge.configFetched = true;
    this.bridge.modelVariants = variants;
    return { data, result: { data }, models: data };
  }

  async send(tid, run, text, selection, variant, readOnly) {
    const b = this.bridge;
    const signal = run.controller.signal;
    const current = () => b.running.get(tid) === run && !run.cancelling && !run.settled;
    // V2 permissions are persistent session properties, not per-prompt flags.
    // Never change permissions on an existing session for a group/relay turn.
    const thread = b.threads.get(tid);
    if (readOnly && !thread.readOnlyId) {
      const isolated = await this.start(thread.cwd, {
        agent: "plan", permissions: [{ action: "*", resource: "*", effect: "deny" }],
      });
      thread.readOnlyId = isolated.id;
    }
    const id = readOnly ? thread.readOnlyId : tid;
    if (!current()) return;
    const p = sessionPath(id);
    const { data: busy } = await this.request("/session/active", undefined, { signal });
    if (busy?.[id]) return run.fail("OpenCode 会话仍在运行，未重复提交。");
    run.nativeId = id;
    run.promptId = `msg_${randomUUID().replaceAll("-", "")}`;
    run.readOnly = readOnly;
    this.active.set(id, { tid, run });
    try {
      if (selection) {
        const model = { providerID: selection.providerID, id: selection.modelID, ...(variant && { variant }) };
        await this.request(p + "/model", { model }, { signal });
      }
      if (!current()) return;
      run.submitted = true;
      const receipt = await this.request(p + "/prompt", { id: run.promptId, text }, { signal });
      if (receipt.data?.id !== run.promptId || receipt.data.sessionID !== id) throw Error("OpenCode v2 prompt receipt mismatch");
      // SSE is volatile. Wait for the server, then reconcile even if the stream
      // disconnected or the last text delta never reached us. Never replay POST /prompt.
      while (current()) {
        try {
          await this.request(`/experimental${p}/wait`, {}, { signal, timeout: 45000 });
        } catch (error) {
          if (error.name === "TimeoutError" && current()) continue;
          throw error;
        }
        const messages = await this.readTurn(p, run, signal);
        if (!current()) return;
        const idle = messages.find(m => m.type === "idle");
        if (idle) {
          run.ending = true;
          const missed = [...(run.steers || [])].filter(([, state]) => state === "queued");
          if (missed.length) {
            await Promise.all(missed.map(([key]) => this.cancelPendingSteer(run, key)));
            if (!current()) return;
            b.emit("turn/guidanceUnconsumed", { threadId: tid, turnId: run.turnId, count: missed.length });
          }
          if (idle.outcome === "interrupted") return this.cancel(tid, run);
          if (idle.outcome !== "succeeded") return b.failProviderRun(tid, run, idle.error);
          // /wait may finish ahead of the final SSE step. Both paths use the
          // same step id, so the bridge counts each usage record only once.
          for (const m of messages.slice().reverse()) {
            if (m.type === "assistant" && m.tokens) this.usage(tid, m.id, m.tokens);
          }
          const answer = messages.find(m => m.type === "assistant");
          const full = answer?.content.filter(c => c.type === "text").map(c => c.text).join("") || "";
          if (!full) return run.fail("OpenCode 本轮未返回正文。");
          if (full.startsWith(run.buffer)) {
            if (full.length > run.buffer.length) b.emitAnswerDelta(run, tid, full.slice(run.buffer.length));
          } else {
            b.emit("item/completed", { threadId: tid, turnId: run.turnId,
              item: { type: "agentMessage", id: answer.id, text: full } });
          }
          run.postPending = false;
          return b.completeTurn(tid, run, tid, run.turnId);
        }
        if ((run.emptyReads = (run.emptyReads || 0) + 1) >= 5) return run.fail("未能确认 OpenCode 本轮回执，请检查会话。");
        await delay(400, undefined, { signal });
      }
    } finally {
      if (this.active.get(id)?.run === run) this.active.delete(id);
      for (const [key, state] of run.steers || []) {
        if (state === "submitting" || state === "queued") await this.cancelPendingSteer(run, key);
      }
    }
  }

  // Only withdraw this bridge's unconsumed guidance; never touch other inbox items.
  async cancelPendingSteer(run, key) {
    try {
      await this.request(`${sessionPath(run.nativeId)}/inbox/${enc(key)}`, undefined, { method: "DELETE", timeout: 2500 });
      run.steers.set(key, "withdrawn");
    } catch {
      console.warn("[opencode-im] pending guidance cancellation not confirmed");
    }
  }

  usage(tid, id, tokens) {
    this.bridge.handleSseEvent({ type: "message.part.updated", properties: {
      sessionID: tid, part: { type: "step-finish", id, tokens },
    } });
  }

  async readTurn(p, run, signal) {
    const rows = [];
    let cursor;
    do {
      const page = await this.request(`${p}/message?order=desc&limit=50${cursor ? `&cursor=${enc(cursor)}` : ""}`, undefined, { signal });
      for (const m of page.data) {
        if (m.type === "user") {
          if (m.id === run.promptId) return rows;
          if (!run.steers?.has(m.id)) return [];
          run.steers.set(m.id, "delivered");
        }
        if (m.type === "idle" && rows.length) return [];
        rows.push(m);
      }
      cursor = page.cursor?.next;
    } while (cursor && rows.length < 1000);
    return [];
  }

  handle(event) {
    const d = event?.data;
    const slot = this.active.get(d?.sessionID || d?.form?.sessionID);
    if (!slot) return;
    const { tid, run } = slot;
    const b = this.bridge;
    if (run.cancelling || run.settled || b.running.get(tid) !== run) return;
    if (event.type === "session.inbox.delivered") {
      if (d.inboxID === run.promptId) run.delivered = true;
      else if (run.steers?.has(d.inboxID)) run.steers.set(d.inboxID, "delivered");
    }
    if (!run.delivered) return;
    clearTimeout(run.firstTimer);
    const forward = (type, fields) => b.handleSseEvent({ type, properties: { ...fields, sessionID: tid } });
    const tool = (status, name) => forward("message.part.updated", { part: {
      type: "tool", callID: d.id, tool: name || run.toolItems.get(d.id)?.name, state: { status, input: d.input },
    } });
    switch (event.type) {
      case "session.execution.succeeded": case "session.execution.failed": case "session.execution.interrupted":
        run.ending = true;
        break;
      case "session.text.delta":
        if (d.delta) b.emitAnswerDelta(run, tid, d.delta);
        break;
      case "session.reasoning.delta":
        b.emit("item/reasoning/summaryTextDelta", { threadId: tid, turnId: run.turnId,
          itemId: `${d.assistantMessageID}:${d.ordinal}`, delta: d.delta });
        break;
      case "session.tool.input.started": return tool("pending", d.name);
      case "session.tool.called": return tool("running");
      case "session.tool.progress":
        if (run.toolItems.has(d.id)) b.emit("item/mcpToolCall/progress", {
          threadId: tid, turnId: run.turnId, itemId: d.id,
        });
        break;
      case "session.tool.success": return tool("completed");
      case "session.tool.failed": return tool("error");
      case "session.step.ended": return this.usage(tid, d.assistantMessageID, d.tokens);
      case "session.retry.scheduled": return forward("session.status", { status: { ...d.error, type: "retry", attempt: d.attempt } });
      case "permission.asked": return forward(event.type, { id: d.id, permission: d.action, patterns: d.resources });
      case "permission.replied": return forward(event.type, { requestID: d.requestID, reply: d.reply });
      case "form.created": {
        const fields = d.form.fields;
        (run.forms ||= new Map()).set(d.form.id, fields);
        const supported = fields.every(f => ["string", "multiselect"].includes(f.type) && !f.hidden && !f.when);
        return forward("question.asked", { id: d.form.id, questions: supported ? fields.map(f => ({
          question: f.title || f.key, options: f.options || [], multiple: f.type === "multiselect", custom: f.custom,
        })) : [] });
      }
      case "form.replied": case "form.cancelled":
        run.forms?.delete(d.id);
        return forward(event.type === "form.replied" ? "question.replied" : "question.rejected", { requestID: d.id });
    }
  }

  async reply(run, kind, requestId, action, body) {
    const p = sessionPath(run.nativeId);
    const reject = action === "reject" || body?.reply === "reject";
    if (kind === "permission") {
      const decision = body?.reply === "once" && !run.readOnly ? "once" : "reject";
      await this.request(`${p}/permission/${enc(requestId)}/reply`, { decision }, { timeout: 1800 });
      return { status: decision === "reject" ? "rejected" : "resolved" };
    }
    const fields = run.forms?.get(requestId);
    if (!fields) throw Error("OpenCode form expired");
    const form = `${p}/form/${enc(requestId)}`;
    if (reject) await this.request(form, undefined, { method: "DELETE", timeout: 1800 });
    else {
      const answer = Object.fromEntries(fields.map((f, i) => {
        const values = body.answers[i].map(v => f.options?.find(o => o.label === v)?.value ?? v);
        return [f.key, f.type === "multiselect" ? values : values[0]];
      }));
      await this.request(form + "/reply", { answer }, { timeout: 1800 });
    }
    return { status: reject ? "rejected" : "resolved" };
  }

  cancel(tid, run) {
    if (run.settled) return;
    run.settled = true;
    clearTimeout(run.firstTimer);
    clearTimeout(run.turnTimer);
    run.controller.abort();
    this.bridge.running.delete(tid);
    this.bridge.emit("turn/cancelled", { threadId: tid, turnId: run.turnId });
  }
}

module.exports = { NativeV2 };
