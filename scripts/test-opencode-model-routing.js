const assert = require("node:assert/strict");
const { OpencodeRpcClient } = require("../src/infra/opencode/rpc-client");

const CONFIG = {
  model: "5yuan/deepseek-v4.1-flash",
  provider: {
    "5yuan": {
      models: {
        "deepseek-v4.1-flash": { name: "deepseek-v4.1-flash" },
        "deepseek-flash": { name: "deepseek-flash" },
      },
    },
    deepseek: {
      models: {
        "deepseek-flash": { name: "deepseek-flash" },
        "deepseek-v4-pro": { name: "deepseek-v4-pro" },
      },
    },
  },
};

function fakeResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

async function testCatalogUsesProviderPrefixes() {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), "http://opencode.test/config");
    return fakeResponse(CONFIG);
  };
  try {
    const client = new OpencodeRpcClient({ serverUrl: "http://opencode.test" });
    const response = await client.listModels();
    const models = response.result.data;
    assert.deepEqual(models.map((item) => item.model), [
      "5yuan/deepseek-v4.1-flash",
      "5yuan/deepseek-flash",
      "deepseek/deepseek-flash",
      "deepseek/deepseek-v4-pro",
    ]);
    assert.equal(models.every((item) => item.id === item.model), true);
    assert.equal(models.find((item) => item.isDefault)?.model, "5yuan/deepseek-v4.1-flash");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function testSelectionKeepsProviderAndRejectsAmbiguity() {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => fakeResponse(CONFIG);
  try {
    const client = new OpencodeRpcClient({ serverUrl: "http://opencode.test" });
    assert.deepEqual(
      await client.resolveModelSelection("5yuan/deepseek-flash"),
      { providerID: "5yuan", modelID: "deepseek-flash" }
    );
    assert.deepEqual(
      await client.resolveModelSelection("deepseek/deepseek-flash"),
      { providerID: "deepseek", modelID: "deepseek-flash" }
    );
    assert.deepEqual(
      await client.resolveModelSelection("deepseek-flash"),
      { providerID: "5yuan", modelID: "deepseek-flash" },
      "legacy bare names must follow the configured default provider when names collide"
    );
    await assert.rejects(
      client.resolveModelSelection("5yuan/not-a-model"),
      /OpenCode 模型不存在/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function testPromptSendsStructuredModel() {
  const originalFetch = globalThis.fetch;
  let requestBody = null;
  globalThis.fetch = async (url, options = {}) => {
    assert.match(String(url), /\/session\/session-1\/message$/);
    requestBody = JSON.parse(options.body);
    return fakeResponse({ info: {}, parts: [{ type: "text", text: "收到" }] });
  };
  try {
    const client = new OpencodeRpcClient({ serverUrl: "http://opencode.test" });
    client.configCache = CONFIG;
    client.configFetched = true;
    client.threads.set("session-1", { sessionId: "session-1", cwd: "/tmp" });
    client.sessionDirs.set("session-1", "/tmp");
    client.sseReady = Promise.resolve();
    await client.sendUserMessage({
      threadId: "session-1",
      text: "只回两个字：收到",
      model: "5yuan/deepseek-v4.1-flash",
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(requestBody, {
      parts: [{ type: "text", text: "只回两个字：收到" }],
      model: { providerID: "5yuan", modelID: "deepseek-v4.1-flash" },
    });
    const reports = [];
    client.onMessage(({ method, params }) => {
      if (method === "thread/tokenUsage/updated") reports.push(params.tokenUsage.turnCache);
    });
    const finish = (id, input, read, write) => client.handleSseEvent({
      type: "message.part.updated",
      properties: { part: { type: "step-finish", sessionID: "session-1", id, tokens: {
        input, output: 42, cache: { read, write },
      } } },
    });
    finish("step-1", 10, 80, 10);
    finish("step-1", 10, 80, 10);
    finish("step-2", 30, 270, 0);
    assert.deepEqual(reports, [
      { inputTokens: 100, cachedInputTokens: 80 },
      { inputTokens: 400, cachedInputTokens: 350 },
    ]);
    for (const run of client.running.values()) {
      clearTimeout(run.firstTimer);
      clearTimeout(run.turnTimer);
    }
    client.running.clear();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function testReadOnlyAccessModes() {
  const originalFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, options = {}) => {
    assert.match(String(url), /\/session\/session-ro\/message$/);
    bodies.push(JSON.parse(options.body));
    return fakeResponse({ info: {}, parts: [{ type: "text", text: "ok" }] });
  };
  const client = new OpencodeRpcClient({ serverUrl: "http://opencode.test" });
  try {
    client.configCache = CONFIG;
    client.configFetched = true;
    client.threads.set("session-ro", { sessionId: "session-ro", cwd: "/tmp" });
    client.sessionDirs.set("session-ro", "/tmp");
    client.sseReady = Promise.resolve();
    const expectedTools = {
      bash: false,
      edit: false,
      write: false,
      patch: false,
      multiedit: false,
      webfetch: false,
    };
    for (const accessMode of ["group-readonly", "bot-relay", " Bot-Relay "]) {
      await client.sendUserMessage({
        threadId: "session-ro",
        text: "只读检查",
        model: "5yuan/deepseek-v4.1-flash",
        accessMode,
      });
      await new Promise((resolve) => setImmediate(resolve));
      const body = bodies.at(-1);
      assert.equal(body.agent, "plan", `accessMode=${accessMode} must use plan agent`);
      assert.deepEqual(body.tools, expectedTools, `accessMode=${accessMode} must disable write/exec tools`);
      client.killAll();
    }
    await client.sendUserMessage({
      threadId: "session-ro",
      text: "正常请求",
      model: "5yuan/deepseek-v4.1-flash",
      accessMode: "full-access",
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(bodies.at(-1).agent, undefined);
    assert.equal(bodies.at(-1).tools, undefined);
  } finally {
    client.killAll();
    globalThis.fetch = originalFetch;
  }
}

async function testSseBoundedRetryAndGraceFailLifecycle() {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async (url) => {
    const reqUrl = typeof url === "string" ? url : url?.url;
    assert.match(String(reqUrl), /\/event\?directory=/);
    attempts += 1;
    return new Response("upstream down", { status: 503, statusText: "Service Unavailable" });
  };
  const client = new OpencodeRpcClient({ serverUrl: "http://opencode.test", sseMaxRetryAttempts: 3 });
  client._sseSleep = async () => {};
  try {
    client.scheduleGraceFail("/tmp/sse-down", "grace-fail");
    assert.equal(client._graceTimers.has("/tmp/sse-down"), true);
    const sub = await client.subscribeDirectory("/tmp/sse-down");
    assert.ok(sub.ready && typeof sub.ready.then === "function", "sub.ready must be a Promise");
    await sub.ready;
    assert.equal(attempts, 3, "SDK SSE must stop after bounded sseMaxRetryAttempts");
    assert.equal(client._graceTimers.has("/tmp/sse-down"), true, "grace fail must NOT be cleared without real SSE events");
    assert.equal(client._resubTimers.has("/tmp/sse-down"), true, "outer scheduleResubscribe must run after SDK exits");
  } finally {
    client.killAll();
    globalThis.fetch = originalFetch;
  }

  // 收到真实 SSE 事件后才清除 grace fail 并 resolve sseReady
  let streamController = null;
  globalThis.fetch = async (url) => {
    const reqUrl = typeof url === "string" ? url : url?.url;
    assert.match(String(reqUrl), /\/event\?directory=/);
    const stream = new ReadableStream({
      start(controller) {
        streamController = controller;
        controller.enqueue(new TextEncoder().encode('data: {"type":"server.connected","properties":{}}\n\n'));
      },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  const okClient = new OpencodeRpcClient({ serverUrl: "http://opencode.test", sseMaxRetryAttempts: 2 });
  okClient._sseSleep = async () => {};
  try {
    okClient.scheduleGraceFail("/tmp/sse-ok", "grace-fail");
    const sub = await okClient.subscribeDirectory("/tmp/sse-ok");
    await Promise.all([sub.ready, okClient.sseReady]);
    assert.equal(okClient._graceTimers.has("/tmp/sse-ok"), false, "real SSE event must clear grace fail");
  } finally {
    try { streamController?.close(); } catch {}
    okClient.killAll();
    globalThis.fetch = originalFetch;
  }
}

async function testSseReadyTimeoutAndNoGhostPostAfterFail() {
  const originalFetch = globalThis.fetch;
  let postCount = 0;
  globalThis.fetch = async () => {
    postCount += 1;
    return fakeResponse({ info: {}, parts: [{ type: "text", text: "ghost" }] });
  };
  const client = new OpencodeRpcClient({ serverUrl: "http://opencode.test", sseReadyTimeoutMs: 40 });
  try {
    client.configCache = CONFIG;
    client.configFetched = true;
    client.threads.set("session-ghost", { sessionId: "session-ghost", cwd: "/tmp" });
    client.sessionDirs.set("session-ghost", "/tmp");

    // 场景 1：sseReady 等待期间回合已判 turn/failed，随后 SSE 恢复也不得发出幽灵 POST
    let releaseSse = null;
    client.sseReady = new Promise((resolve) => { releaseSse = resolve; });
    const events = [];
    client.onMessage((msg) => events.push(msg));
    const turnPromise = client.sendUserMessage({
      threadId: "session-ghost",
      text: "should not post",
      model: "5yuan/deepseek-v4.1-flash",
    });
    await new Promise((resolve) => setImmediate(resolve));
    const run = client.running.get("session-ghost");
    assert.ok(run, "run must exist while waiting on sseReady");
    run.fail("first event timeout");
    releaseSse();
    await turnPromise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(postCount, 0, "must not send ghost POST after turn/failed during sseReady wait");
    assert.ok(events.some((e) => e.method === "turn/failed"));

    // 场景 2：sseReady 永不 resolve 时必须在 sseReadyTimeoutMs 内解挂，不能无限等待
    client.sseReady = new Promise(() => {});
    const started = Date.now();
    await client.sendUserMessage({
      threadId: "session-ghost",
      text: "timeout unblock",
      model: "5yuan/deepseek-v4.1-flash",
    });
    await new Promise((resolve) => setImmediate(resolve));
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `sseReady wait must be bounded, took ${elapsed}ms`);
    assert.equal(postCount, 1);
  } finally {
    client.killAll();
    globalThis.fetch = originalFetch;
  }
}

async function main() {
  await testCatalogUsesProviderPrefixes();
  await testSelectionKeepsProviderAndRejectsAmbiguity();
  await testPromptSendsStructuredModel();
  await testReadOnlyAccessModes();
  await testSseBoundedRetryAndGraceFailLifecycle();
  await testSseReadyTimeoutAndNoGhostPostAfterFail();
  console.log("OpenCode model routing fixtures ok");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
