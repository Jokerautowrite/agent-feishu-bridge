const { normalizeReasoningEfforts, reasoningLevels } = require("./model-catalog");
const { directModels, discoverModels } = require("./direct-models");

// Optional deployment policy. The catalogue supplies capabilities, not permission.
// Keep the same exact route IDs on startup, manual refresh and outbound calls.
function pinnedModels(config, cached, live) {
  return [...new Set(config.allowedModels)].map((id) => {
    const exact = (item) => (item?.model || item?.id) === id;
    const entry = (Array.isArray(live) && live.find(exact))
      || (Array.isArray(cached) && cached.find(exact)) || {};
    return { ...entry, id, model: id, isDefault: id === config.defaultCodexModel };
  });
}

// Also applies when an outer timeout wins the race with client.listModels().
function policyCatalog(store, config) {
  const cached = store.getAvailableModelCatalog();
  if (config?.modelGateway) {
    return { ...cached, models: directModels(config, cached?.models || []) };
  }
  if (!config?.allowedModels?.length) return cached;
  return { ...cached, models: pinnedModels(config, cached?.models) };
}

// A backend may omit the gateway namespace, but never match a bare model
// across providers. An exact route always wins over an unprefixed route.
function gatewayEfforts(data, backendModels, prefix, defaultEfforts = []) {
  const fallbackLevels = normalizeReasoningEfforts(defaultEfforts);
  const routes = new Map();
  for (const item of backendModels) {
    for (const key of [item?.id, item?.model]) {
      if (key && !routes.has(key)) routes.set(key, item);
    }
  }
  return data.map((entry) => {
    const route = entry.id;
    const local = route.startsWith(`${prefix}/`) ? route.slice(prefix.length + 1) : "";
    const match = routes.get(route) || (local.includes("/") && routes.get(local));
    const levels = normalizeReasoningEfforts(reasoningLevels(match));
    if (levels.length && !(match.effortsInferred && entry.supportedReasoningEfforts?.length)) {
      return {
        ...entry,
        supportedReasoningEfforts: levels,
        defaultReasoningEffort: match.defaultReasoningEffort || match.default_reasoning_effort || entry.defaultReasoningEffort,
      };
    }
    if (!entry.supportedReasoningEfforts?.length && fallbackLevels.length) {
      return {
        ...entry,
        supportedReasoningEfforts: [...fallbackLevels],
      };
    }
    return entry;
  });
}

function isConfiguredOfficialRoute(config, model) {
  const official = config.codexProviders?.openai;
  return typeof model === "string" && model.startsWith("openai/")
    && official?.chatgpt === true && Array.isArray(official.models)
    && official.models.includes(model.slice("openai/".length));
}

function restrictModels(client, config, store) {
  if (config.modelGateway) {
    store.trackThreadModels = true;
    const { prefix, manual, url } = config.modelGateway;
    if (!prefix || !url || !Array.isArray(manual) || config.allowedModels?.length
        || (!config.defaultCodexModel?.startsWith(`${prefix}/`)
          && !isConfiguredOfficialRoute(config, config.defaultCodexModel))) {
      throw new Error("Invalid gateway policy or conflicting pinned routes");
    }
    // A new thread can use the signed-in default without any saved selection.
    if (config.codexProviders?.openai?.chatgpt) store.defaultThreadModel = config.defaultCodexModel;
    const listBackendModels = typeof client.listModels === "function" ? client.listModels.bind(client) : null;
    client.listModels = async () => {
      const data = await discoverModels(config, store.getAvailableModelCatalog()?.models || []);
      // Magpie 网关目录不带推理强度；从后端（opencode /config/providers）取每个模型的
      // 真实 variants 合并进来，面板 /effort 才能列出该模型支持的强度。
      if (listBackendModels) {
        try {
          const backendResp = await listBackendModels();
          const backendModels = backendResp?.result?.data || backendResp?.data || [];
          const merged = gatewayEfforts(data, backendModels, prefix, client.defaultSupportedReasoningEfforts);
          return { result: { data: merged }, data: merged };
        } catch (error) {
          console.warn(`[agent-bridge] backend model variant merge skipped: ${error.message}`);
        }
      }
      const fallbackData = client.defaultSupportedReasoningEfforts?.length
        ? gatewayEfforts(data, [], prefix, client.defaultSupportedReasoningEfforts)
        : data;
      return { result: { data: fallbackData }, data: fallbackData };
    };
  } else if (!config.allowedModels?.length) return;
  const allowed = new Set(config.allowedModels);
  const fallback = config.defaultCodexModel;
  if (!config.modelGateway && !allowed.has(fallback)) throw new Error("Default model is not in AGENT_BRIDGE_ALLOWED_MODELS");
  if (client.providers) {
    for (const id of allowed) {
      const { provider, model } = client.resolveSelection(id);
      if (`${provider}/${model}` !== id || !client.providers[provider]?.models.includes(model)) {
        throw new Error("Allowed model has no configured provider route");
      }
    }
  }
  if (!config.modelGateway) {
    const list = client.listModels.bind(client);
    client.listModels = async () => {
      const cached = store.getAvailableModelCatalog()?.models || [];
      let live = [];
      try {
        const response = await list();
        live = response?.result?.data || response?.data || [];
      } catch {
        console.warn("[agent-bridge] discovery unavailable; using pinned model routes");
      }
      const data = pinnedModels(config, cached, live);
      return { result: { data }, data };
    };
  }
  for (const method of ["startThread", "resumeThread", "sendUserMessage", "steerTurn"]) {
    if (typeof client[method] !== "function") continue;
    const send = client[method].bind(client);
    client[method] = async (params = {}) => {
      const model = params.model || fallback;
      const permitted = config.modelGateway
        ? policyCatalog(store, config).models.some((entry) => entry.model === model)
        : allowed.has(model);
      if (!permitted) throw new Error("当前模型不在允许的路由中，请用 /model 重新选择。");
      return send({ ...params, model });
    };
  }
}

module.exports = { restrictModels, policyCatalog };
