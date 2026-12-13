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
  if (!config?.allowedModels?.length) return cached;
  return { ...cached, models: pinnedModels(config, cached?.models) };
}

function restrictModels(client, config, store) {
  if (!config.allowedModels?.length) return;
  const allowed = new Set(config.allowedModels);
  const fallback = config.defaultCodexModel;
  if (!allowed.has(fallback)) throw new Error("Default model is not in AGENT_BRIDGE_ALLOWED_MODELS");
  if (client.providers) {
    for (const id of allowed) {
      const { provider, model } = client.resolveSelection(id);
      if (`${provider}/${model}` !== id || !client.providers[provider]?.models.includes(model)) {
        throw new Error("Allowed model has no configured provider route");
      }
    }
  }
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
  for (const method of ["startThread", "resumeThread", "sendUserMessage", "steerTurn"]) {
    if (typeof client[method] !== "function") continue;
    const send = client[method].bind(client);
    client[method] = async (params = {}) => {
      const model = params.model || fallback;
      if (!allowed.has(model)) throw new Error("当前模型不在允许的路由中，请用 /model 重新选择。");
      return send({ ...params, model });
    };
  }
}

module.exports = { restrictModels, policyCatalog };
