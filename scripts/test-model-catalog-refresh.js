#!/usr/bin/env node
/**
 * 模型目录实时性回归：
 * - TTL 内：走缓存，不打扰后端；
 * - TTL 过期：实时拉取并更新缓存；
 * - 实时拉取失败：回退旧缓存且不抛错；
 * - 面板打开（showStatusPanel）在缓存过期时会触发实时拉取；
 * - 目录刷新后，会话里存的旧模型/无效 effort 自动对齐到新目录。
 */
const assert = require("node:assert/strict");
const {
  handleEffortCommand,
  handleModelCommand,
  loadAvailableModels,
  reconcileWorkspaceModelSelections,
  showStatusPanel,
} = require("../src/domain/workspace/workspace-service");
const { handlePanelCardAction } = require("../src/app/command-dispatcher");
const { CodexRpcClient } = require("../src/infra/codex/rpc-client");
const { findModelByQuery, extractModelCatalogFromListResponse } = require("../src/shared/model-catalog");
const {
  CodexProviderRouter,
  isChatModelId,
} = require("../src/infra/codex/provider-router");

function createRuntime({ updatedAt, listModels, config = {} }) {
  let savedCatalog = null;
  return {
    config: { modelCatalogTtlMs: 5 * 60 * 1000, modelCatalogTimeoutMs: 200, ...config },
    sessionStore: {
      getAvailableModelCatalog: () => ({
        models: [{ id: "old-model", model: "old-model" }],
        updatedAt,
      }),
      setAvailableModelCatalog: (models) => {
        savedCatalog = { models, updatedAt: new Date().toISOString() };
        return savedCatalog;
      },
    },
    codex: { listModels },
    getSavedCatalog: () => savedCatalog,
  };
}

async function testFreshCacheSkipsBackend() {
  let calls = 0;
  const runtime = createRuntime({
    updatedAt: new Date().toISOString(),
    listModels: async () => { calls += 1; return { data: [{ id: "fresh", model: "fresh" }] }; },
  });
  const result = await loadAvailableModels(runtime, { forceRefresh: false });
  assert.equal(calls, 0, "fresh cache must not hit the backend");
  assert.equal(result.source, "cache");
  assert.equal(result.models[0].model, "old-model");
}

async function testStaleCacheRefreshesLive() {
  let calls = 0;
  const staleAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const runtime = createRuntime({
    updatedAt: staleAt,
    listModels: async () => {
      calls += 1;
      return { data: [{ id: "brand-new", model: "brand-new" }] };
    },
  });
  const result = await loadAvailableModels(runtime, { forceRefresh: false });
  assert.equal(calls, 1, "stale cache must refresh from the backend");
  assert.equal(result.source, "live");
  assert.equal(result.models[0].model, "brand-new");
  assert.ok(runtime.getSavedCatalog(), "fresh models must be persisted");
}

async function testFailureFallsBackToCache() {
  const staleAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const runtime = createRuntime({
    updatedAt: staleAt,
    listModels: async () => { throw new Error("synthetic backend outage"); },
  });
  const result = await loadAvailableModels(runtime, { forceRefresh: false });
  assert.equal(result.error, "");
  assert.equal(result.source, "cache");
  assert.equal(result.models[0].model, "old-model");
  assert.match(result.warning || "", /synthetic backend outage/);
}

async function testStatusPanelTriggersLiveRefresh() {
  let calls = 0;
  const staleAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const runtime = createRuntime({
    updatedAt: staleAt,
    listModels: async () => {
      calls += 1;
      return { data: [{ id: "panel-model", model: "panel-model" }] };
    },
  });
  runtime.getBindingContext = () => ({ bindingKey: "binding", workspaceRoot: "/fixture/project" });
  runtime.resolveReplyToMessageId = (_normalized, replyToMessageId) => replyToMessageId || "message";
  runtime.resolveWorkspaceThreadState = async () => ({ threads: [], threadId: "" });
  runtime.resolveThreadIdForBinding = () => "";
  runtime.describeWorkspaceStatus = () => ({ code: "idle" });
  runtime.getCodexParamsForWorkspace = () => ({ model: "", effort: "" });
  runtime.sendInteractiveCard = async () => { runtime.panelSent = true; };
  runtime.buildStatusPanelCard = () => ({});
  await showStatusPanel(runtime, { chatId: "chat", messageId: "message" });
  assert.equal(calls, 1, "opening the panel with an expired cache must refresh models");
  assert.equal(runtime.panelSent, true);
}

async function testOfficialMenu() {
  const builders = require("../src/presentation/card/builders");
  const name = "gpt-1-example";
  const official = "openai/" + name;
  const relay = "magpie/source/" + name;
  const runtime = createRuntime({
    config: {
      defaultCodexModel: official,
      modelGateway: { prefix: "magpie", manual: [] },
      codexProviders: { openai: { chatgpt: true, models: [name] } },
    },
    listModels: async () => ({ data: [
      { id: relay, model: relay, supportedReasoningEfforts: ["medium"] },
      { id: official, model: official, isDefault: true, supportedReasoningEfforts: ["high"] },
    ] }),
  });
  let panel, info, selected = "";
  runtime.getBindingContext = () => ({ bindingKey: "binding", workspaceRoot: "/fixture/project" });
  runtime.resolveReplyToMessageId = () => "local";
  runtime.resolveWorkspaceThreadState = async () => ({ threads: [], threadId: "" });
  runtime.resolveThreadIdForBinding = () => "";
  runtime.describeWorkspaceStatus = () => ({ code: "idle" });
  runtime.getCodexParamsForWorkspace = () => ({ model: selected, effort: "" });
  runtime.buildStatusPanelCard = (value) => { panel = value; return {}; };
  runtime.sendInteractiveCard = async () => {};
  runtime.buildModelInfoText = builders.buildModelInfoText;
  runtime.buildModelListText = builders.buildModelListText;
  runtime.sendInfoCardMessage = async ({ text }) => { info = text; };
  const msg = { chatId: "chat", messageId: "local" };
  await showStatusPanel(runtime, msg);
  assert.equal(panel.codexParams.model, official);
  assert.deepEqual(panel.modelOptions, [
    { label: "官方 · 1 Example", value: official },
    { label: "Magpie · source/" + name, value: relay },
  ]);
  assert.ok(panel.effortOptions.some((o) => o.value === "high"));
  for (const text of ["/model", "/model update"]) {
    await handleModelCommand(runtime, { ...msg, text });
    assert.match(info, /\*\*OpenAI 官方\*\*[\s\S]+openai\/gpt-1-example`（默认）[\s\S]+\*\*Magpie\*\*/);
    assert.ok(info.includes(relay));
  }
  selected = relay;
  await showStatusPanel(runtime, msg);
  assert.equal(panel.codexParams.model, relay);
  assert.ok(panel.effortOptions.some((o) => o.value === "medium"));
}

function testBareModelQueryPrefersDefaultNamespace() {
  const models = [
    { id: "deepseek/deepseek-flash", model: "deepseek/deepseek-flash", isDefault: false },
    { id: "5yuan/deepseek-flash", model: "5yuan/deepseek-flash", isDefault: true },
  ];
  assert.equal(
    findModelByQuery(models, "deepseek-flash")?.model,
    "5yuan/deepseek-flash",
    "bare model queries must prefer the backend default when namespaced models collide"
  );
  assert.equal(
    findModelByQuery(models, "deepseek/deepseek-flash")?.model,
    "deepseek/deepseek-flash",
    "fully qualified model queries must remain exact"
  );
}

async function testProviderRouterUsesLiveProviderCatalog() {
  const calls = [];
  const router = new CodexProviderRouter({
    providers: {
      live: {
        baseURL: "https://live.example/v1",
        apiKeyEnv: "TEST_PROVIDER_KEY",
        models: ["stale-model"],
      },
      fallback: {
        baseURL: "https://fallback.example/v1",
        models: ["configured-model"],
      },
    },
    defaultProvider: "live",
    defaultModel: "live/current-model",
    fetchImpl: async (url, options) => {
      calls.push({ url, authorization: options?.headers?.authorization || "" });
      if (url.startsWith("https://live.example/")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              {
                id: "current-model",
                display_name: "Current model",
                reasoning_levels: ["low", "high"],
              },
            ],
          }),
        };
      }
      throw new Error("synthetic provider outage");
    },
  });
  process.env.TEST_PROVIDER_KEY = "test-secret";
  try {
    const result = await router.listModels();
    assert.deepEqual(
      result.result.data.map((item) => item.model),
      ["live/current-model", "fallback/configured-model"],
      "live provider catalogs must replace stale configured models; failed providers keep the configured fallback"
    );
    assert.equal(
      result.result.data[0].supportedReasoningEfforts.includes("medium"),
      false,
      "reasoning efforts must come from the live provider catalog when available"
    );
    assert.equal(
      calls.find((call) => call.url.startsWith("https://live.example/"))?.authorization,
      "Bearer test-secret",
      "provider discovery must authenticate with the configured provider key"
    );
  } finally {
    delete process.env.TEST_PROVIDER_KEY;
  }
}

async function testMagpieQualifiedIdsAreNotPrefixedTwice() {
  const router = new CodexProviderRouter({
    providers: {
      magpie: {
        baseURL: "http://magpie.example/v1",
        models: ["group/codex", "5yuan/gpt-6.2-sol", "5yuan-claude/claude-opus-5-5", "deepseek/deepseek-flash"],
      },
      "5yuan": { baseURL: "https://5yuan.example/v1", models: ["gpt-6.3-astra"] },
    },
    defaultProvider: "5yuan",
    defaultModel: "5yuan/gpt-6.3-astra",
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: url.startsWith("https://5yuan.example/") ? [{ id: "gpt-6.3-astra" }] : [
          { id: "group/codex" },
          { id: "auto/deepseek-v4-pro" },
          { id: "5yuan/gpt-6.2-sol" },
          { id: "5yuan-claude/claude-opus-5-5" },
          { id: "deepseek/deepseek-flash" },
          { id: "dot/gpt-6.1-terra" },
          { id: "group/role-reviewer" },
        ],
      }),
    }),
  });
  const result = await router.listModels();
  assert.deepEqual(result.result.data.map((item) => item.model), [
    "magpie/group/codex",
    "5yuan/gpt-6.2-sol",
    "5yuan-claude/claude-opus-5-5",
    "deepseek/deepseek-flash",
    "5yuan/gpt-6.3-astra",
  ]);
  assert.deepEqual(router.resolveSelection("5yuan-claude/claude-opus-5-5"), {
    provider: "magpie", model: "5yuan-claude/claude-opus-5-5", qualified: true,
  });
  assert.deepEqual(router.resolveSelection("5yuan/gpt-6.3-astra"), {
    provider: "5yuan", model: "gpt-6.3-astra", qualified: true,
  });
}

function createReconcileRuntime({ bindings, defaultModel = "", defaultEffort = "", models }) {
  const state = JSON.parse(JSON.stringify(bindings));
  return {
    config: { defaultCodexModel: defaultModel, defaultCodexEffort: defaultEffort },
    models,
    sessionStore: {
      listBindings: () => Object.entries(state).map(([bindingKey, binding]) => ({ bindingKey, ...binding })),
      getCodexParamsForWorkspace: (bindingKey, workspaceRoot) => {
        const raw = state[bindingKey]?.codexParamsByWorkspaceRoot?.[workspaceRoot];
        return raw ? { model: raw.model || "", effort: raw.effort || "" } : { model: "", effort: "" };
      },
      setCodexParamsForWorkspace: (bindingKey, workspaceRoot, { model, effort }) => {
        state[bindingKey].codexParamsByWorkspaceRoot[workspaceRoot] = { model, effort };
      },
    },
    state,
  };
}

async function testHighEffortsSurviveIncompleteDiscovery() {
  const model = "live/fixture";
  const levels = ["medium", "high", "xhigh", "max", "ultra"];
  const router = new CodexProviderRouter({
    providers: { live: { baseURL: "https://live.example/v1", models: ["fixture"] } },
    fetchImpl: async () => ({ json: async () => ({ data: [{ id: "fixture" }] }) }),
  });
  const runtime = createReconcileRuntime({
    bindings: { chat: { codexParamsByWorkspaceRoot: { "/proj": { model, effort: "high" } } } },
    defaultModel: model, defaultEffort: "medium",
  });
  let models = [{ model, supportedReasoningEfforts: levels }];
  runtime.sessionStore.getAvailableModelCatalog = () => ({ models, updatedAt: new Date().toISOString() });
  runtime.sessionStore.setAvailableModelCatalog = (next) => { models = next; };
  runtime.codex = router;
  runtime.resolveReplyToMessageId = () => "msg";
  runtime.getBindingContext = () => ({ bindingKey: "chat", workspaceRoot: "/proj" });
  runtime.getCodexParamsForWorkspace = runtime.sessionStore.getCodexParamsForWorkspace;
  runtime.showStatusPanel = async () => {};
  runtime.queueCardActionWithFeedback = (_, __, run) => run();
  runtime.handleEffortCommand = (message) => handleEffortCommand(runtime, message);
  const client = new CodexRpcClient({});
  client.sendRequest = (method, params) => { assert.equal(method, "turn/start"); return params; };
  router.clients.set("live", client);
  for (const effort of ["ultra", "max", "xhigh"]) {
    await handlePanelCardAction(runtime, { action: "set_effort", selectedValue: effort }, {});
    await loadAvailableModels(runtime, { forceRefresh: true });
    const saved = runtime.getCodexParamsForWorkspace("chat", "/proj");
    assert.equal(saved.effort, effort, "missing metadata must not clear the selected effort");
    const params = await router.sendUserMessage({ ...saved, threadId: "thread", text: "test" });
    assert.equal(params.effort, effort);
  }
  const explicit = extractModelCatalogFromListResponse({ data: [
    { id: model, supported_reasoning_levels: [{ effort: "medium" }, { value: "high" }] },
  ] }, models);
  assert.deepEqual(explicit[0].supportedReasoningEfforts, ["medium", "high"]);
  const other = extractModelCatalogFromListResponse(await router.listModels(), [
    { model: "other/fixture", supportedReasoningEfforts: levels },
  ]);
  assert.ok(!other[0].supportedReasoningEfforts.includes("ultra"));
}

function testReconcileRewritesLegacyPrefixAndClearsDeadEffort() {
  const models = [
    {
      id: "group/claude",
      model: "group/claude",
      isDefault: true,
      supportedReasoningEfforts: ["low", "high", "max"],
    },
    {
      id: "5yuan/deepseek-v4.1-flash",
      model: "5yuan/deepseek-v4.1-flash",
      supportedReasoningEfforts: ["low", "high"],
    },
  ];
  const runtime = createReconcileRuntime({
    bindings: {
      chatA: {
        codexParamsByWorkspaceRoot: {
          "/proj/one": { model: "magpie/group/claude", effort: "max" },
          "/proj/two": { model: "5yuan/deepseek-v4.1-flash", effort: "max" },
        },
      },
    },
    defaultModel: "magpie/group/codex",
    models,
  });
  const result = reconcileWorkspaceModelSelections(runtime, models);
  assert.equal(result.updated, 2, "both stale selections must be rewritten");
  assert.deepEqual(runtime.state.chatA.codexParamsByWorkspaceRoot["/proj/one"], {
    model: "group/claude",
    effort: "max",
  });
  assert.deepEqual(
    runtime.state.chatA.codexParamsByWorkspaceRoot["/proj/two"],
    { model: "5yuan/deepseek-v4.1-flash", effort: "" },
    "an effort the refreshed model no longer supports must be cleared"
  );
}

function testReconcileFallsBackToBackendDefaultWhenModelVanished() {
  const models = [
    { id: "group/claude", model: "group/claude", isDefault: true, supportedReasoningEfforts: ["high"] },
    { id: "group/opencode", model: "group/opencode", supportedReasoningEfforts: ["high"] },
  ];
  const runtime = createReconcileRuntime({
    bindings: {
      chatB: {
        codexParamsByWorkspaceRoot: {
          "/proj/one": { model: "group/role-claude", effort: "max" },
        },
      },
    },
    defaultModel: "magpie/group/codex",
    models,
  });
  const result = reconcileWorkspaceModelSelections(runtime, models);
  assert.equal(result.updated, 1);
  assert.deepEqual(runtime.state.chatB.codexParamsByWorkspaceRoot["/proj/one"], {
    model: "group/claude",
    effort: "",
  });
}

function testReconcileLeavesValidSelectionsAlone() {
  const models = [{ id: "group/claude", model: "group/claude", isDefault: true }];
  const runtime = createReconcileRuntime({
    bindings: {
      chatC: { codexParamsByWorkspaceRoot: { "/proj/one": { model: "group/claude", effort: "" } } },
    },
    defaultModel: "group/claude",
    models,
  });
  const result = reconcileWorkspaceModelSelections(runtime, models);
  assert.equal(result.updated, 0, "valid selections must not be touched");
}

async function testGatewayModelSwitchDropsUnsupportedEffort() {
  const models = [
    { id: "magpie/5yuan/deepseek-flash", model: "magpie/5yuan/deepseek-flash", supportedReasoningEfforts: [] },
    {
      id: "opencode/deepseek-v4.1-flash-free",
      model: "opencode/deepseek-v4.1-flash-free",
      supportedReasoningEfforts: ["low", "high", "max"],
    },
  ];
  const paramsByWorkspace = { "/proj": { model: "magpie/5yuan/deepseek-flash", effort: "medium" } };
  const infos = [];
  let threadSeq = 0;
  const runtime = {
    config: {
      modelGateway: {
        url: "http://127.0.0.1:9/v1/models",
        prefix: "magpie",
        manual: ["opencode/deepseek-v4.1-flash-free"],
        exclude: [],
      },
      defaultCodexModel: "magpie/5yuan/deepseek-flash",
      modelCatalogTtlMs: 5 * 60 * 1000,
    },
    activeTurnIdByThreadId: new Map(),
    resumedThreadIds: new Set(),
    sessionStore: {
      getAvailableModelCatalog: () => ({ models, updatedAt: new Date().toISOString() }),
      getBinding: () => ({ threadIdByWorkspaceRoot: { "/proj": "thread-0" } }),
      getCodexParamsForWorkspace: (_k, root) => paramsByWorkspace[root] || { model: "", effort: "" },
      setCodexParamsForWorkspace: (_k, root, params) => { paramsByWorkspace[root] = params; },
      setThreadIdForWorkspace: () => {},
    },
    codex: { startThread: async () => ({ result: { thread: { id: `thread-${++threadSeq}` } } }) },
    resolveReplyToMessageId: () => "msg",
    getBindingContext: () => ({ bindingKey: "chat", workspaceRoot: "/proj" }),
    getCodexParamsForWorkspace: (_k, root) => paramsByWorkspace[root] || { model: "", effort: "" },
    sendInfoCardMessage: async (message) => { infos.push(message); },
    showStatusPanel: async () => {},
    setPendingThreadContext: () => {},
    setThreadBindingKey: () => {},
    setThreadWorkspaceRoot: () => {},
    buildModelValidationErrorText: () => "",
  };

  await handleModelCommand(runtime, {
    chatId: "oc_group",
    messageId: "m1",
    text: "/model opencode/deepseek-v4.1-flash-free",
  });
  assert.deepEqual(
    paramsByWorkspace["/proj"],
    { model: "opencode/deepseek-v4.1-flash-free", effort: "" },
    "an effort the newly selected model cannot run must be cleared, not silently kept",
  );
  assert.deepEqual(infos, []);

  paramsByWorkspace["/proj"] = { model: "opencode/deepseek-v4.1-flash-free", effort: "high" };
  await handleModelCommand(runtime, {
    chatId: "oc_group",
    messageId: "m2",
    text: "/model opencode/deepseek-v4.1-flash-free",
  });
  assert.deepEqual(
    paramsByWorkspace["/proj"],
    { model: "opencode/deepseek-v4.1-flash-free", effort: "high" },
    "a supported effort must survive re-selecting the same model",
  );
}

async function testNonGatewayModelSwitchDropsUnsupportedEffort() {
  const models = [
    { id: "gemini-4-neon", model: "gemini-4-neon", supportedReasoningEfforts: ["low", "medium", "high", "xhigh"], defaultReasoningEffort: "high", isDefault: true },
    { id: "gemini-4-carbon", model: "gemini-4-carbon", supportedReasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium" },
    { id: "gemini-helium", model: "gemini-helium", supportedReasoningEfforts: ["low", "medium", "high", "xhigh"], defaultReasoningEffort: "medium" },
    { id: "gemini-pro-orchestrator-neon", model: "gemini-pro-orchestrator-neon", supportedReasoningEfforts: [], defaultReasoningEffort: "" },
  ];
  const paramsByWorkspace = { "/proj": { model: "gemini-4-neon", effort: "xhigh" } };
  const runtime = {
    config: { defaultCodexModel: "gemini-4-neon", modelCatalogTtlMs: 5 * 60 * 1000 },
    sessionStore: {
      getAvailableModelCatalog: () => ({ models, updatedAt: new Date().toISOString() }),
      getCodexParamsForWorkspace: (_k, root) => paramsByWorkspace[root] || { model: "", effort: "" },
      setCodexParamsForWorkspace: (_k, root, params) => { paramsByWorkspace[root] = params; },
    },
    resolveReplyToMessageId: () => "msg",
    getBindingContext: () => ({ bindingKey: "chat", workspaceRoot: "/proj" }),
    getCodexParamsForWorkspace: (_k, root) => paramsByWorkspace[root] || { model: "", effort: "" },
    sendInfoCardMessage: async () => {},
    showStatusPanel: async () => {},
    buildModelValidationErrorText: () => "",
  };
  await handleModelCommand(runtime, { chatId: "oc_p2p", messageId: "m1", text: "/model gemini-pro-orchestrator-neon" });
  assert.deepEqual(paramsByWorkspace["/proj"], { model: "gemini-pro-orchestrator-neon", effort: "" });

  paramsByWorkspace["/proj"] = { model: "gemini-4-neon", effort: "xhigh" };
  await handleModelCommand(runtime, { chatId: "oc_p2p", messageId: "m2", text: "/model gemini-4-carbon" });
  assert.deepEqual(paramsByWorkspace["/proj"], { model: "gemini-4-carbon", effort: "" });

  paramsByWorkspace["/proj"] = { model: "gemini-4-neon", effort: "xhigh" };
  await handleModelCommand(runtime, { chatId: "oc_p2p", messageId: "m3", text: "/model gemini-helium" });
  assert.deepEqual(paramsByWorkspace["/proj"], { model: "gemini-helium", effort: "xhigh" });
}

function testImageModelsAreExcluded() {
  assert.equal(isChatModelId("5yuan/gpt-image-2"), false);
  assert.equal(isChatModelId("5yuan/gpt-image-2.6-flare-official"), false);
  assert.equal(isChatModelId("auto/deepseek-v4-pro"), false);
  assert.equal(isChatModelId("magpie/group/auto-deepseek-v4-pro"), false);
  assert.equal(isChatModelId("5yuan/gpt-6.2-sol"), true);
  assert.equal(isChatModelId("magpie/group/codex"), true);
}

async function main() {
  await testFreshCacheSkipsBackend();
  await testStaleCacheRefreshesLive();
  await testFailureFallsBackToCache();
  await testStatusPanelTriggersLiveRefresh();
  await testOfficialMenu();
  testBareModelQueryPrefersDefaultNamespace();
  await testProviderRouterUsesLiveProviderCatalog();
  await testMagpieQualifiedIdsAreNotPrefixedTwice();
  await testHighEffortsSurviveIncompleteDiscovery();
  testReconcileRewritesLegacyPrefixAndClearsDeadEffort();
  testReconcileFallsBackToBackendDefaultWhenModelVanished();
  testReconcileLeavesValidSelectionsAlone();
  await testGatewayModelSwitchDropsUnsupportedEffort();
  await testNonGatewayModelSwitchDropsUnsupportedEffort();
  testImageModelsAreExcluded();
  console.log("model catalog refresh fixtures ok");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
