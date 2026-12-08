const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  CodexProviderRouter,
  buildProviderSpawnArgs,
  normalizeProviders,
} = require("../src/infra/codex/provider-router");

function loadProviderConfig() {
  const file = process.env.AGENT_BRIDGE_CODEX_PROVIDERS_FILE
    || path.join(os.homedir(), ".config/agent-bridge/codex-providers.json");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function testSpawnArgs() {
  const args = buildProviderSpawnArgs("5yuan", {
    baseURL: "https://5yuantoken.org/v1",
    apiKeyFile: "/tmp/key",
  });
  const joined = args.join(" ");
  assert.ok(joined.includes('model_provider="5yuan"'));
  assert.ok(joined.includes('model_providers.5yuan.base_url="https://5yuantoken.org/v1"'));
  assert.ok(joined.includes('model_providers.5yuan.auth.args=["/tmp/key"]'));
}

function testNormalize() {
  const providers = normalizeProviders({
    a: { baseURL: "https://x/v1", models: ["m1"] },
    "bad.name": { baseURL: "https://x/v1", models: ["m1"] },
    b: { baseURL: "", models: ["m1"] },
    c: { baseURL: "https://x/v1", models: [] },
  });
  assert.deepEqual(Object.keys(providers), ["a"]);
}

async function waitTurn(router, threadId, model, text) {
  const deltas = [];
  const listener = (message) => {
    const params = message && message.params;
    if (params && typeof params === "object" && typeof params.delta === "string") {
      deltas.push(params.delta);
    }
  };
  const off = router.onMessage(listener);
  try {
    await router.sendUserMessage({ threadId, model, text });
    const started = Date.now();
    while (Date.now() - started < 60000) {
      if (deltas.join("").trim().length > 0) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  } finally {
    off();
  }
  return deltas.join("").trim();
}

async function main() {
  testSpawnArgs();
  testNormalize();

  const cfg = loadProviderConfig();
  const router = new CodexProviderRouter({
    providers: cfg.providers,
    defaultProvider: cfg.default,
    defaultModel: cfg.defaultModel,
    codexCommand: process.env.AGENT_BRIDGE_CODEX_COMMAND || "",
    logLevel: "quiet",
  });

  await router.connect();
  const catalog = await router.listModels();
  const ids = catalog.result.data.map((item) => item.id);
  const expected = Object.entries(cfg.providers)
    .reduce((sum, [, spec]) => sum + spec.models.length, 0);
  assert.equal(ids.length, expected, `catalog should have ${expected} entries`);
  assert.ok(ids.includes("deepseek/deepseek-chat") || ids.includes("deepseek/deepseek-flash"));

  const cases = [
    { model: "deepseek/deepseek-flash", label: "deepseek" },
    { model: "5yuan-gemini/gemini-3.8-flash", label: "5yuan-gemini" },
  ];
  for (const item of cases) {
    const thread = await router.startThread({ cwd: "/tmp", model: item.model });
    const threadId = thread?.result?.thread?.id || thread?.result?.threadId;
    assert.ok(threadId, `thread/start returned no id for ${item.label}`);
    const text = await waitTurn(router, threadId, item.model, "只回复两个字：你好");
    assert.ok(text.length > 0, `${item.label} returned empty response`);
    console.log(`[router] ${item.model} -> "${text.slice(0, 40)}"`);
  }

  console.log("Codex provider router live fixtures ok");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
