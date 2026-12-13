const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  CodexProviderRouter,
  buildProviderSpawnArgs,
  normalizeProviders,
} = require("../src/infra/codex/provider-router");
const { restrictModels } = require("../src/shared/model-policy");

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

  const allowedModels = (process.env.AGENT_BRIDGE_ALLOWED_MODELS || "").split(",").map(s => s.trim()).filter(Boolean);
  restrictModels(router, { allowedModels, defaultCodexModel: cfg.defaultModel }, { getAvailableModelCatalog: () => null });
  await router.connect();
  const catalog = await router.listModels();
  const ids = catalog.result.data.map((item) => item.id);
  const providerNames = new Set(Object.keys(cfg.providers));
  // Magpie also publishes valid upstream-qualified routes (for example
  // `5yuan-claude/...`) that are passed through under the Magpie provider.
  // They do not need to be bridge-level providers, but must be declared by
  // Magpie itself.
  const magpieRoutePrefixes = new Set(
    (cfg.providers.magpie?.models || [])
      .map((model) => String(model).split("/")[0])
      .filter(Boolean)
  );
  assert.ok(ids.length > 0, "catalog should contain live provider models");
  if (allowedModels.length) assert.deepEqual(ids, allowedModels);
  assert.equal(new Set(ids).size, ids.length, "catalog ids should be unique");
  for (const id of ids) {
    const provider = id.split("/")[0];
    assert.ok(
      providerNames.has(provider) || magpieRoutePrefixes.has(provider),
      `catalog id has unknown or undeclared provider: ${id}`
    );
  }
  if (!allowedModels.length && cfg.providers.deepseek?.models.includes("deepseek-flash")) assert.ok(ids.includes("deepseek/deepseek-flash"));
  assert.equal(
    ids.some((id) => id.startsWith("magpie/5yuan/")
      || id.startsWith("magpie/5yuan-claude/")
      || id.startsWith("magpie/5yuan-gemini/")
      || id.startsWith("magpie/deepseek/")),
    false,
    "Magpie provider-qualified ids must not be prefixed a second time"
  );
  assert.equal(
    ids.some((id) => /(?:^|\/)gpt-image(?:$|[-_.])/.test(id)),
    false,
    "image generation models must not appear in the chat model catalog"
  );
  assert.equal(
    ids.some((id) => /^magpie\/group\/role-(fast|brain|reviewer|free|vision)$/.test(id)),
    false,
    "catalog must not expose retired Magpie role models"
  );
  assert.equal(
    ids.some((id) => /(?:^|\/)(?:group\/)?auto[-/]/.test(id)),
    false,
    "catalog must not expose Magpie internal auto-routing aliases"
  );
  console.log("[router] live catalog checks passed");

  // Keep catalog correctness independent from third-party chat availability.
  // External models can be temporarily unavailable; that must not mask a
  // catalog regression or make this fixture flaky.
  if (process.env.CODEX_PROVIDER_ROUTER_LIVE_TURN !== "1" || process.env.CODEX_PROVIDER_ROUTER_SKIP_LIVE_TURN === "1") {
    console.log("Codex provider router live fixtures ok (catalog only)");
    process.exit(0);
  }

  const cases = [
    { model: "deepseek/deepseek-flash", label: "deepseek" },
    { model: "5yuan-gemini/gemini-3.8-flash", label: "5yuan-gemini" },
  ];
  for (const item of cases) {
    if (!ids.includes(item.model)) continue;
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
