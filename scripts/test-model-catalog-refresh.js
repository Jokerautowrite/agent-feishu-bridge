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
  loadAvailableModels,
  reconcileWorkspaceModelSelections,
  showStatusPanel,
} = require("../src/domain/workspace/workspace-service");
const { findModelByQuery } = require("../src/shared/model-catalog");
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
        models: ["group/codex"],
      },
    },
    defaultProvider: "magpie",
    defaultModel: "magpie/group/codex",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { id: "group/codex" },
          { id: "auto/deepseek-v4-pro" },
          { id: "5yuan/gpt-6.2-sol" },
          { id: "5yuan-claude/claude-opus-5-5" },
          { id: "deepseek/deepseek-flash" },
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
  ]);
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
  testBareModelQueryPrefersDefaultNamespace();
  await testProviderRouterUsesLiveProviderCatalog();
  await testMagpieQualifiedIdsAreNotPrefixedTwice();
  testReconcileRewritesLegacyPrefixAndClearsDeadEffort();
  testReconcileFallsBackToBackendDefaultWhenModelVanished();
  testReconcileLeavesValidSelectionsAlone();
  testImageModelsAreExcluded();
  console.log("model catalog refresh fixtures ok");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
