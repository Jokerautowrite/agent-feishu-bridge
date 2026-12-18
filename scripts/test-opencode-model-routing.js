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

async function main() {
  await testCatalogUsesProviderPrefixes();
  await testSelectionKeepsProviderAndRejectsAmbiguity();
  await testPromptSendsStructuredModel();
  console.log("OpenCode model routing fixtures ok");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
