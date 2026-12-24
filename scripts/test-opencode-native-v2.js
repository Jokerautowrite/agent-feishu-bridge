#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { OpencodeRpcClient } = require("../src/infra/opencode/rpc-client");

async function main() {
  const options = { serverUrl: "http://opencode.test", defaultCodexModel: "mock/demo/flash" };
  const bridge = new OpencodeRpcClient(options);
  const original = global.fetch;
  const cwd = process.cwd();
  const session = { id: "ses_demo", location: { directory: cwd } };
  const model = { id: "demo/flash", providerID: "mock", enabled: true, variants: [{ id: "high" }] };
  const events = [];
  let promptId, prompts = 0, mode = "stream";
  let reads = 0, defaults = 0, catalogMode = "cold";
  const json = data => Response.json({ data });
  const empty = () => new Response(null, { status: 204 });
  bridge.onMessage(event => events.push(event));
  global.fetch = async (url, opts = {}) => {
    const { pathname } = new URL(url);
    const body = opts.body && JSON.parse(opts.body);
    switch (`${opts.method || "GET"} ${pathname}`) {
      case "GET /api/session": return json([session]);
      case "POST /api/session":
        assert.deepEqual(body.location, { directory: cwd });
        return json(session);
      case "GET /api/session/ses_demo": return json(session);
      case "GET /api/session/active": return json({});
      case "GET /api/model":
        reads++;
        if (catalogMode === "denied") return new Response(null, { status: 401 });
        if (catalogMode === "malformed") return json(null);
        if (catalogMode === "empty" || reads === 1) return json([]);
        if (reads === 2) return json([{ ...model, providerID: "builtin" }, { ...model, enabled: false }]);
        if (reads === 3) return json([{ ...model, id: "demo/other" }]);
        return json([model]);
      case "GET /api/model/default":
        defaults++;
        return json(model);
      case "POST /api/session/ses_demo/model":
        assert.deepEqual(body.model, { providerID: "mock", id: "demo/flash", variant: "high" });
        return empty();
      case "POST /api/session/ses_demo/prompt": {
        assert.equal(body.text, "fixture");
        assert.match(body.id, /^msg_/);
        prompts++;
        promptId = body.id;
        if (mode === "stream") {
          const fire = (type, data) => bridge.v2.handle({ type, data: { sessionID: session.id, ...data } });
          fire("session.text.delta", { delta: "stale" });
          fire("session.inbox.delivered", { inboxID: promptId });
          fire("session.text.delta", { sessionID: "unrelated", delta: "unrelated" });
          fire("session.text.delta", { delta: "new" });
          fire("session.step.ended", { assistantMessageID: "assistant", tokens: { input: 7, output: 2 } });
        }
        return json({ id: promptId, sessionID: session.id });
      }
      case "POST /api/experimental/session/ses_demo/wait": return empty();
      case "GET /api/session/ses_demo/message": return json([
        { type: "idle", outcome: mode === "failed" ? "failed" : "succeeded" },
        { id: "assistant", type: "assistant", content: [{ type: "reasoning", text: "private" },
          { type: "text", text: "new answer" }], tokens: { input: 7, output: 2 } },
        { type: "user", id: promptId },
        { type: "assistant", content: [{ type: "text", text: "old answer" }] },
      ]);
      default: throw Error(`Unexpected API path: ${pathname}`);
    }
  };
  try {
    await bridge.ping();
    assert.ok(bridge.v2);
    bridge.sseReadyResolve();
    assert.equal((await bridge.startThread({ cwd })).threadId, session.id);
    assert.equal((await bridge.resumeThread({ threadId: session.id })).threadId, session.id);
    assert.equal((await bridge.listThreads()).data[0].cwd, cwd);
    const [warm, selection] = await Promise.all([
      bridge.listModels(), bridge.resolveModelSelection("mock/demo/flash"),
    ]);
    assert.equal(warm.models[0].id, "mock/demo/flash");
    assert.deepEqual(selection, { providerID: "mock", modelID: "demo/flash" });
    assert.deepEqual([reads, defaults, prompts], [4, 0, 0]);
    assert.equal(bridge.configCache.model, "mock/demo/flash");
    const unpinned = new OpencodeRpcClient({ serverUrl: options.serverUrl });
    await unpinned.ping();
    assert.equal((await unpinned.listModels()).models[0].isDefault, true);
    assert.equal(unpinned.configCache.model, "mock/demo/flash");
    assert.deepEqual([reads, defaults], [5, 1]);
    unpinned.killAll();
    const cache = bridge.configCache;
    catalogMode = "denied";
    await assert.rejects(bridge.listModels(), /HTTP 401/);
    catalogMode = "malformed";
    await assert.rejects(bridge.listModels(), /Invalid OpenCode v2 model list/);
    assert.deepEqual([reads, defaults], [7, 1]);
    assert.equal(bridge.configCache, cache);
    const unavailable = new OpencodeRpcClient(options);
    await unavailable.ping();
    catalogMode = "empty";
    const started = performance.now();
    await assert.rejects(unavailable.sendUserMessage({
      threadId: session.id, text: "fixture", model: "mock/demo/flash",
    }), /8 秒内未就绪/);
    assert.ok(performance.now() - started < 9500, "use one deadline across retries");
    assert.ok(reads > 6 && reads < 20);
    assert.equal(unavailable.configCache, null);
    assert.equal(unavailable.running.size, 0);
    assert.equal(prompts, 0);
    catalogMode = "ready";
    assert.equal((await unavailable.listModels()).models[0].id, "mock/demo/flash");
    unavailable.killAll();
    const readsBeforeTurns = reads;
    for (mode of ["stream", "disconnected", "failed"]) {
      events.length = 0;
      await bridge.sendUserMessage({ threadId: session.id, text: "fixture", effort: "high" });
      for (let i = 0; i < 50 && bridge.running.size; i++) await new Promise(resolve => setImmediate(resolve));
      const methods = name => events.filter(e => e.method === name);
      assert.equal(methods("turn/started").length, 1);
      assert.equal(methods(mode === "failed" ? "turn/failed" : "turn/completed").length, 1);
      assert.equal(methods("item/agentMessage/delta").map(e => e.params.delta).join(""), mode === "failed" ? "" : "new answer");
      assert.equal(methods("thread/tokenUsage/updated").length, mode === "failed" ? 0 : 1);
    }
    assert.equal(prompts, 3);
    assert.equal(reads, readsBeforeTurns, "turns use the warmed cache");
    assert.deepEqual(await bridge.v2.readTurn("/session/ses_demo", { promptId: "different" }), []);
    const run = { nativeId: session.id, turnId: "op", delivered: true, controller: new AbortController(), toolItems: new Map() };
    bridge.running.set(session.id, run);
    bridge.v2.active.set(session.id, { tid: session.id, run });
    const fire = (type, data) => bridge.v2.handle({ type, data: { sessionID: session.id, ...data } });
    const progress = () => bridge.getTurnProgress(session.id, "op");
    fire("session.tool.input.started", { id: "tool", name: "shell" });
    assert.equal(progress().waitingSince, undefined);
    fire("session.tool.called", { id: "tool", input: { command: "fixture-input" } });
    const start = progress().waitingSince;
    assert.ok(start && progress().command);
    assert.equal(bridge.getTurnProgress(session.id, "previous"), undefined);
    fire("session.tool.progress", { id: "tool", metadata: { detail: "fixture-output" } });
    assert.equal(events.at(-1).method, "item/mcpToolCall/progress");
    assert.doesNotMatch(JSON.stringify([progress(), events.at(-1)]), /fixture-input|fixture-output/);
    const ids = [];
    global.fetch = async (url, opts) => {
      if (url.endsWith("/session/active")) return json({ [session.id]: {} });
      const { id, delivery, resume } = JSON.parse(opts.body);
      assert.equal(delivery, "steer");
      assert.equal(resume, false);
      ids.push(id);
      if (ids.length === 2) fire("session.inbox.delivered", { inboxID: id });
      return json({ id, sessionID: session.id, delivery });
    };
    const steer = () => bridge.steerTurn({ threadId: session.id, expectedTurnId: "op", text: "follow up" });
    assert.equal((await steer()).delivery, "queued");
    assert.equal((await steer()).delivery, "delivered");
    fire("session.inbox.delivered", { inboxID: ids[0], sessionID: "other" });
    assert.deepEqual(progress(), { waitingSince: start, command: true, queued: 1, delivered: 1 });
    fire("session.tool.success", { id: "tool" });
    fire("session.inbox.delivered", { inboxID: ids[0] });
    assert.deepEqual(progress(), { waitingSince: undefined, command: false, queued: 0, delivered: 2 });
    fire("session.execution.succeeded", {});
    await assert.rejects(steer(), /turn changed/);
    assert.equal(ids.length, 2);
    bridge.running.delete(session.id);
    global.fetch = async () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } });
    await assert.rejects(new OpencodeRpcClient({ serverUrl: "http://opencode.test" }).ping(), /unreachable/);
  } finally {
    bridge.killAll();
    global.fetch = original;
  }
  console.log("OpenCode native v2 fixtures ok");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
