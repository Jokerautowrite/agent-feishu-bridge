const assert = require("node:assert/strict");
const { restrictModels } = require("../src/shared/model-policy");
const { CodexProviderRouter } = require("../src/infra/codex/provider-router");
const { loadAvailableModels } = require("../src/domain/workspace/workspace-service");

(async () => {
  const config = { allowedModels: ["gateway/group/main", "gateway/group/low"], defaultCodexModel: "gateway/group/main" };
  const router = new CodexProviderRouter({ defaultModel: config.defaultCodexModel,
    providers: { gateway: { baseURL: "https://fixture.invalid", models: ["group/main", "group/low"] } },
  });
  const sent = [];
  const send = async (params) => { sent.push(params.model); return { thread: { id: "t" } }; };
  router.ensureClient = async (name) => {
    assert.equal(name, "gateway");
    return { startThread: send, resumeThread: send, sendUserMessage: send, steerTurn: send };
  };
  const saved = [{ model: "direct/main" }, { model: config.defaultCodexModel, supportedReasoningEfforts: ["max"] }];
  let offline = false;
  router.listModels = async () => {
    if (offline) throw new Error("offline");
    return { data: [{ model: "direct/main" }, { model: "gateway/group/low" }] };
  };
  restrictModels(router, config, { getAvailableModelCatalog: () => ({ models: saved }) });
  for (offline of [false, true]) {
    const { data } = await router.listModels();
    assert.deepEqual(data.map(x => x.model), config.allowedModels);
    assert.deepEqual(data[0].supportedReasoningEfforts, ["max"]);
  }
  await router.startThread();
  await router.resumeThread({ threadId: "t" });
  await router.sendUserMessage({ threadId: "t", model: "gateway/group/low" });
  for (const method of ["startThread", "resumeThread", "sendUserMessage", "steerTurn"]) {
    await assert.rejects(router[method]({ threadId: "t", model: "direct/main" }), /路由/);
  }
  assert.deepEqual(sent, ["group/main", "group/main", "group/low"]);
  assert.throws(() => restrictModels({}, { ...config, defaultCodexModel: "direct/main" }), /Default model/);
  const runtime = {
    config: { ...config, modelCatalogTimeoutMs: 5 },
    codex: { listModels: () => new Promise(() => {}) },
    sessionStore: { getAvailableModelCatalog: () => ({ models: saved, updatedAt: new Date().toISOString() }) },
  };
  for (const forceRefresh of [false, true]) {
    const { models, source } = await loadAvailableModels(runtime, { forceRefresh });
    assert.equal(source, "cache");
    assert.deepEqual(models.map(m => m.model), config.allowedModels);
    assert.deepEqual(models[0].supportedReasoningEfforts, ["max"]);
  }

  // 离线回归：旧 provider 名 legacy 的线程恢复到 gateway。首次 resume 由
  // gateway 拒绝并提示 legacy，路由应通过 resumeAliases 兼容到 gateway，
  // 仅重试一次，且沿用原 threadId 与max 强度。
  {
    const resumeRouter = new CodexProviderRouter({
      defaultModel: "gateway/group/main",
      providers: { gateway: { baseURL: "https://fixture.invalid", models: ["group/main"] } },
      resumeAliases: { legacy: "gateway" },
    });
    const ensureCalls = [];
    const resumeCalls = [];
    const turns = [];
    const stubClients = {
      gateway: {
        resumeThread: async (params) => {
          resumeCalls.push({ provider: "gateway", ...params });
          throw new Error(
            "This chat uses legacy, but your current provider is gateway. Switch to legacy to continue."
          );
        },
      },
      legacy: {
        sendUserMessage: async (params) => turns.push(params),
        resumeThread: async (params) => {
          resumeCalls.push({ provider: "legacy", ...params });
          return { thread: { id: params.threadId } };
        },
      },
    };
    resumeRouter.ensureClient = async (name) => {
      ensureCalls.push(name);
      assert.ok(stubClients[name], `unexpected provider: ${name}`);
      return stubClients[name];
    };
    const threadId = "thread-legacy-max";
    const resumed = await resumeRouter.resumeThread({ threadId, model: "gateway/group/main" });
    // provider 名称兼容：先走 gateway，再按 legacy 别名重试。
    assert.deepEqual(ensureCalls, ["gateway", "legacy"]);
    // 保留原线程，且两次恢复使用同一份参数。
    assert.deepEqual(resumeCalls, [
      { provider: "gateway", threadId, model: "group/main" },
      { provider: "legacy", threadId, model: "group/main" },
    ]);
    assert.equal(resumed.thread.id, threadId);
    // 成功后记录原 provider 名，且别名只发送一次。
    assert.equal(resumeRouter.threadProvider.get(threadId), "legacy");
    await resumeRouter.sendUserMessage({ threadId, effort: "max", model: "gateway/group/main" });
    assert.deepEqual(turns, [{ threadId, effort: "max", model: "group/main" }]);
    stubClients.gateway.resumeThread = async () => { throw new Error("connection timeout"); };
    await assert.rejects(resumeRouter.resumeThread({ threadId: "other" }), /timeout/);
    assert.deepEqual(ensureCalls, ["gateway", "legacy", "legacy", "gateway"]);
  }

  // gateway 策略：TTL 命中缓存时也要保留后端声明的推理强度（面板 /effort 靠它）
  {
    const { policyCatalog } = require("../src/shared/model-policy");
    const gatewayConfig = {
      modelGateway: {
        url: "http://127.0.0.1:9/v1/models",
        prefix: "magpie",
        manual: ["opencode/deepseek-v4.1-flash-free"],
        exclude: [],
      },
      defaultCodexModel: "magpie/5yuan/deepseek-flash",
    };
    const catalog = policyCatalog(
      {
        getAvailableModelCatalog: () => ({
          updatedAt: new Date().toISOString(),
          models: [
            { id: "magpie/5yuan/deepseek-flash", model: "magpie/5yuan/deepseek-flash", supportedReasoningEfforts: [] },
            {
              id: "opencode/deepseek-v4.1-flash-free",
              model: "opencode/deepseek-v4.1-flash-free",
              supportedReasoningEfforts: ["low", "high", "max"],
            },
          ],
        }),
      },
      gatewayConfig,
    );
    assert.deepEqual(catalog.models.map((m) => m.model), [
      "magpie/5yuan/deepseek-flash",
      "opencode/deepseek-v4.1-flash-free",
    ]);
    assert.equal(catalog.models[0].isDefault, true);
    assert.deepEqual(catalog.models[1].supportedReasoningEfforts, ["low", "high", "max"]);

    const runtime = {
      config: { ...gatewayConfig, modelCatalogTtlMs: 5 * 60 * 1000, modelCatalogTimeoutMs: 5 },
      codex: { listModels: () => new Promise(() => {}) },
      sessionStore: {
        getAvailableModelCatalog: () => ({
          updatedAt: new Date().toISOString(),
          models: [
            { id: "magpie/5yuan/deepseek-flash", model: "magpie/5yuan/deepseek-flash", supportedReasoningEfforts: [] },
            {
              id: "opencode/deepseek-v4.1-flash-free",
              model: "opencode/deepseek-v4.1-flash-free",
              supportedReasoningEfforts: ["low", "high", "max"],
            },
          ],
        }),
      },
    };
    const ttl = await loadAvailableModels(runtime, { forceRefresh: false });
    assert.equal(ttl.source, "cache");
    assert.deepEqual(ttl.models[1].supportedReasoningEfforts, ["low", "high", "max"]);
  }

  // A ChatGPT subscription is local to this bot. Never collapse same-name routes.
  {
    const { buildProviderSpawnArgs, normalizeProviders } = require("../src/infra/codex/provider-router");
    const { directModels } = require("../src/shared/direct-models");
    const { policyCatalog } = require("../src/shared/model-policy");
    const openai = { chatgpt: true, models: ["example"], modelCatalogFile: "/tmp/example.json" };
    const providers = { gateway: { baseURL: "https://example.invalid", models: ["relay/example"] }, openai };
    const cfg = { codexProviders: providers, defaultCodexModel: "gateway/relay/example",
      modelGateway: { prefix: "gateway", manual: [], url: "https://example.invalid/models" } };
    const store = { getAvailableModelCatalog: () => ({ models: [{ model: "openai/example" }] }) };
    const routes = policyCatalog(store, cfg).models;
    assert.deepEqual(routes.map(m => m.model), [cfg.defaultCodexModel, "openai/example"]);
    assert.deepEqual(routes.map(m => m.isDefault), [true, false]);
    const sameNameConfig = {
      ...cfg,
      codexProviders: {
        ...providers,
        mirror: { baseURL: "https://mirror.example.invalid", models: ["example"] },
      },
      modelGateway: { ...cfg.modelGateway, manual: ["mirror/example"] },
    };
    assert.deepEqual(policyCatalog(store, sameNameConfig).models.map((m) => m.model),
      [cfg.defaultCodexModel, "mirror/example", "openai/example"]);
    assert.deepEqual(policyCatalog(store, { ...cfg, codexProviders: null }).models.map(m => m.model),
      [cfg.defaultCodexModel]);
    assert.throws(() => normalizeProviders({ openai: { ...openai, apiKeyEnv: "OTHER_KEY" } }), /Invalid/);
    const args = buildProviderSpawnArgs("openai", openai).join(" ");
    assert.match(args, /model_provider="openai"/);
    assert.doesNotMatch(args, /model_providers\.|base_url|auth\./);
    const r = new CodexProviderRouter({ providers, defaultModel: cfg.defaultCodexModel });
    restrictModels(r, cfg, store);
    const calls = [];
    r.ensureClient = async (provider) => ({
      startThread: async ({ model }) => {
        calls.push([provider, model]);
        return { result: { thread: { id: provider } } };
      },
    });
    await r.startThread({ model: "openai/example" });
    await assert.rejects(r.sendUserMessage({ threadId: "openai", model: cfg.defaultCodexModel }), /另一条线路/);
    await assert.rejects(r.startThread({ model: "openai/unknown" }), /路由/);
    await r.startThread({ model: cfg.defaultCodexModel });
    assert.deepEqual(calls, [["openai", "example"], ["gateway", "relay/example"]]);

    // Official default must coexist with selectable gateway routes. Similar names,
    // unregistered providers, disabled providers and unlisted official models stay out.
    const officialDefault = {
      ...cfg,
      defaultCodexModel: "openai/example",
      modelGateway: {
        ...cfg.modelGateway,
        manual: [
          "gateway/relay/example",
          "openai/example",
          "openai/example-preview",
          "unknown/hidden",
          "disabled/not-in-provider-list",
        ],
      },
    };
    const officialStore = { getAvailableModelCatalog: () => ({ models: [
      { model: "gateway/relay/example" },
      { model: "openai/example-preview" },
    ] }) };
    const officialRoutes = policyCatalog(officialStore, officialDefault).models.map((m) => m.model);
    assert.deepEqual(officialRoutes, ["gateway/relay/example", "openai/example"]);
    assert.throws(() => restrictModels({}, {
      ...officialDefault,
      defaultCodexModel: "openai/example-preview",
    }, officialStore), /Invalid gateway policy/);

    const officialRouter = new CodexProviderRouter({ providers, defaultProvider: "openai", defaultModel: "openai/example" });
    restrictModels(officialRouter, officialDefault, officialStore);
    const accepted = [];
    // Exercise the policy wrapper with configured route names and a stub backend.
    officialRouter.ensureClient = async (provider) => ({ startThread: async ({ model }) => accepted.push([provider, model]) });
    await officialRouter.startThread();
    await officialRouter.startThread({ model: "openai/example" });
    await officialRouter.startThread({ model: "gateway/relay/example" });
    await assert.rejects(officialRouter.startThread({ model: "openai/example-preview" }), /路由/);
    assert.deepEqual(accepted, [["openai", "example"], ["openai", "example"], ["gateway", "relay/example"]]);

    // An absent official config cannot bless openai routes. A bridge without
    // multi-provider config keeps the historical manual-route behavior.
    const noOfficial = { ...cfg, codexProviders: { gateway: providers.gateway },
      modelGateway: { ...cfg.modelGateway, manual: ["openai/example", "ghost/model"] } };
    assert.deepEqual(directModels(noOfficial, []).map((m) => m.model), [cfg.defaultCodexModel]);
    assert.deepEqual(directModels({ ...noOfficial, codexProviders: {} }, []).map((m) => m.model),
      [cfg.defaultCodexModel]);
    const legacyManual = { ...noOfficial, codexProviders: null };
    assert.deepEqual(directModels(legacyManual, []).map((m) => m.model),
      [cfg.defaultCodexModel, "openai/example", "ghost/model"]);
  }

  console.log("model policy: PASS");
})().catch((err) => { console.error(err); process.exitCode = 1; });
