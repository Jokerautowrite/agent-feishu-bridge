const fs = require("fs");
const { normalizeReasoningEfforts, reasoningLevels } = require("../../shared/model-catalog");
const { CodexRpcClient } = require("./rpc-client");
const codexMessageUtils = require("./message-utils");

// 多上游路由：每个 provider = 一个上游 key 组，各自起一个 codex app-server，
// 通过 `-c model_provider=<name>` 让该进程的全局 provider 固定，避免 codex 的
// turn/start 校验 modelProviderMismatch。桥按 `provider/model` 把线程/消息
// 路由到对应进程。所有上游定义来自 codex-providers.json，不写 ~/.codex/config.toml。
const PROVIDER_NAME_RE = /^[A-Za-z0-9_-]+$/;
const DEFAULT_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS = 8000;
// 图片生成模型出现在上游 /v1/models 里，但不是可对话/可编码的 Codex 模型。
// 飞书模型选择器只应展示能接住 turn/start 的文本模型。
const NON_CHAT_MODEL_RE = /(?:^|[-_/])(?:gpt-image|dall-e|stable-diffusion|flux|imagen)(?:$|[-_.\d])/i;
// Magpie 的 `auto/<model>` / `group/auto-<model>` 是内部自动路由别名，
// 不是 codex-providers.json 中声明的 provider。放进模型选择器会生成
// 无法稳定归属的 `provider/model`，所以统一从目录中剔除。
const INTERNAL_AUTO_MODEL_RE = /(?:^|\/)(?:auto\/|group\/auto-)/i;
const RETIRED_MAGPIE_MODEL_RE = /^magpie\/group\/role-(?:fast|brain|reviewer|free|vision)$/i;

class CodexProviderRouter {
  constructor(options = {}) {
    const {
      providers = {},
      resumeAliases = {},
      defaultProvider = "",
      defaultModel = "",
      logLevel = "normal",
      onTransportFailure = null,
      fetchImpl = globalThis.fetch,
      modelDiscoveryTimeoutMs = DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS,
      ...clientOptions
    } = options;

    this.providers = normalizeProviders(providers);
    this.providerNames = Object.keys(this.providers);
    // A saved chat is bound to its original provider *name*. Compatibility
    // names can only reuse a configured destination, never an old endpoint.
    this.resumeAliases = new Map();
    for (const [alias, target] of Object.entries(resumeAliases || {})) {
      if (!PROVIDER_NAME_RE.test(alias) || alias in this.providers || !this.providerNames.includes(target)
          || this.providers[target]?.chatgpt) {
        throw new Error("Invalid provider resume alias");
      }
      this.resumeAliases.set(alias, target);
    }
    if (!this.providerNames.length) {
      throw new Error("CodexProviderRouter requires at least one provider");
    }
    this.defaultProvider = this.providerNames.includes(defaultProvider)
      ? defaultProvider
      : this.providerNames[0];
    this.defaultModel = normalizeNonEmptyString(defaultModel);
    this.logLevel = logLevel;
    this.onTransportFailure = typeof onTransportFailure === "function" ? onTransportFailure : null;
    this.fetchImpl = typeof fetchImpl === "function" ? fetchImpl : null;
    this.modelDiscoveryTimeoutMs = positiveNumber(
      modelDiscoveryTimeoutMs,
      DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS
    );
    this.clientOptions = clientOptions;
    this.clients = new Map();
    this.connecting = new Map();
    this.listeners = new Set();
    this.threadProvider = new Map();
    this.requestProvider = new Map();
  }

  get mode() {
    const client = this.clients.get(this.defaultProvider);
    return client ? client.mode : "spawn";
  }

  get child() {
    const client = this.clients.get(this.defaultProvider);
    return client ? client.child : null;
  }

  onMessage(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async connect() {
    await this.ensureClient(this.defaultProvider);
  }

  async initialize() {
    await this.ensureClient(this.defaultProvider);
  }

  async ensureClient(provider) {
    const name = this.providerNames.includes(provider) || this.resumeAliases.has(provider)
      ? provider : this.defaultProvider;
    if (this.connecting.has(name)) return this.connecting.get(name);
    if (this.clients.has(name)) {
      return this.clients.get(name);
    }
    const ready = this.connectClient(name).finally(() => this.connecting.delete(name));
    this.connecting.set(name, ready);
    return ready;
  }

  async connectClient(name) {
    const spec = this.providers[this.resumeAliases.get(name) || name];
    const overrides = {};
    if (spec.chatgpt) {
      // The built-in provider must use its own local process and Codex sign-in.
      overrides.endpoint = "";
      overrides.appServerProfile = "";
      overrides.env = { ...(this.clientOptions.env || process.env) };
      for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "OPENAI_API_BASE",
        ...Object.values(this.providers).map((p) => p.apiKeyEnv).filter(Boolean)]) {
        delete overrides.env[key];
      }
    }
    const client = new CodexRpcClient({
      ...this.clientOptions,
      ...overrides,
      modelDisplayPrefix: "",
      extraModels: [],
      spawnArgs: buildProviderSpawnArgs(name, spec),
      logLevel: this.logLevel,
      onTransportFailure: (info) => {
        if (this.onTransportFailure) {
          this.onTransportFailure({ ...info, provider: name });
        }
      },
    });
    client.onMessage((message) => this.handleProviderMessage(name, message));
    this.clients.set(name, client);
    try {
      await client.connect();
      await client.initialize();
      if (spec.chatgpt) {
        const account = await client.sendRequest("account/read", {});
        if (account.result?.account?.type !== "chatgpt") {
          throw new Error("官方号未登录，请先登录 ChatGPT，或选择自有中转。");
        }
      }
    } catch (error) {
      const child = client.child;
      client.child = null;
      child?.kill();
      this.clients.delete(name);
      throw error;
    }
    return client;
  }

  handleProviderMessage(provider, message) {
    if (message && message.id != null && typeof message.method === "string") {
      this.requestProvider.set(String(message.id), provider);
    }
    if ((message?.id != null && message.method) || message?.method === "serverRequest/resolved") {
      message = { ...message, bridgeProvider: provider };
      Object.defineProperty(message, "bridgeClient", { value: this.clients.get(provider) });
    }
    const threadId = extractMessageThreadId(message);
    if (threadId) {
      this.threadProvider.set(threadId, provider);
    }
    for (const listener of this.listeners) {
      try {
        const result = listener(message);
        if (result && typeof result.catch === "function") {
          result.catch((error) => {
            console.error(`[codex-im] provider router listener rejected: ${formatError(error)}`);
          });
        }
      } catch (error) {
        console.error(`[codex-im] provider router listener failed: ${formatError(error)}`);
      }
    }
  }

  resolveSelection(model) {
    const normalized = normalizeNonEmptyString(model) || this.defaultModel;
    if (this.providers.openai?.chatgpt && normalized.startsWith("openai/")
        && !this.providers.openai.models.includes(normalized.slice(7))) {
      throw new Error("官方模型不可用，请刷新模型列表。");
    }
    if (normalized) {
      const slash = normalized.indexOf("/");
      if (slash > 0) {
        const provider = normalized.slice(0, slash);
        const bare = normalized.slice(slash + 1);
        if (this.providers[provider] && bare) {
          return { provider, model: bare, qualified: true };
        }
        if (bare && this.isMagpieRoute(normalized)) {
          return { provider: "magpie", model: normalized, qualified: true };
        }
      }
    }
    return {
      provider: this.defaultProvider,
      model: normalized,
      qualified: false,
    };
  }

  isMagpieRoute(model) {
    const slash = model.indexOf("/");
    if (slash <= 0) return false;
    const prefix = model.slice(0, slash + 1);
    return Boolean(this.providers.magpie?.models.some((item) => item.startsWith(prefix)));
  }

  providerForThread(threadId, model) {
    const selection = this.resolveSelection(model);
    const known = threadId ? this.threadProvider.get(threadId) : "";
    if (known && this.resumeAliases.get(known) === selection.provider) {
      return { ...selection, provider: known };
    }
    if (selection.qualified) return selection;
    if (known) {
      return { provider: known, model: selection.model, qualified: false };
    }
    return selection;
  }

  async startThread({ cwd, model = null } = {}) {
    const selection = this.resolveSelection(model);
    const client = await this.ensureClient(selection.provider);
    const response = await client.startThread({ cwd, model: selection.model || null });
    const threadId = codexMessageUtils.extractThreadId(response);
    if (threadId) {
      this.threadProvider.set(threadId, selection.provider);
    }
    return response;
  }

  async resumeThread({ threadId, model = null } = {}) {
    const normalizedThreadId = normalizeNonEmptyString(threadId);
    if (!normalizedThreadId) {
      throw new Error("thread/resume requires a non-empty threadId");
    }
    const selection = this.providerForThread(normalizedThreadId, model);
    const client = await this.ensureClient(selection.provider);
    const params = { threadId: normalizedThreadId, model: selection.model };
    let response;
    let provider = selection.provider;
    try {
      response = await client.resumeThread(params);
    } catch (error) {
      // Retry only a rejected resume, never a turn or a transport failure.
      const alias = /This chat uses (?:model provider [“"])?([A-Za-z0-9_-]+)(?:[”"]|, but your current provider is )/.exec(error.message || "")?.[1];
      if (!alias || this.resumeAliases.get(alias) !== provider) throw error;
      provider = alias;
      response = await (await this.ensureClient(alias)).resumeThread(params);
    }
    this.threadProvider.set(normalizedThreadId, provider);
    return response;
  }

  async sendUserMessage(payload = {}) {
    const { threadId, model = null, ...rest } = payload;
    const selection = this.providerForThread(threadId, model);
    const owner = this.threadProvider.get(threadId);
    if (owner && owner !== selection.provider && (this.providers[owner]?.chatgpt || this.providers[selection.provider]?.chatgpt)) {
      throw new Error("当前线程属于另一条线路，请重新选择模型。");
    }
    const client = await this.ensureClient(selection.provider);
    const bareModel = selection.model;
    const response = await client.sendUserMessage({
      threadId,
      model: bareModel || null,
      ...rest,
    });
    if (threadId) {
      this.threadProvider.set(threadId, selection.provider);
    }
    return response;
  }

  async steerTurn(payload = {}) {
    const { threadId, model = null, ...rest } = payload;
    const selection = this.providerForThread(threadId, model);
    // A policy default must not move an in-flight turn to a different provider.
    const client = await this.ensureClient(this.threadProvider.get(threadId) || selection.provider);
    return client.steerTurn({
      threadId,
      model: selection.model || null,
      ...rest,
    });
  }

  async sendRequest(method, params = {}) {
    const threadId = params && typeof params === "object" ? params.threadId : "";
    const provider = (threadId && this.threadProvider.get(threadId)) || this.defaultProvider;
    const client = await this.ensureClient(provider);
    return client.sendRequest(method, params);
  }

  async sendResponse(id, result) {
    const provider = this.requestProvider.get(String(id)) || this.defaultProvider;
    const client = await this.ensureClient(provider);
    const out = await client.sendResponse(id, result);
    this.requestProvider.delete(String(id));
    return out;
  }

  killAll() {
    for (const client of this.clients.values()) {
      try { client?.killAll?.(); } catch {}
    }
    this.clients.clear();
  }

  async listThreads(params) {
    const client = await this.ensureClient(this.defaultProvider);
    return client.listThreads(params);
  }

  async listModels() {
    const defaultQualified = this.defaultModel.includes("/")
      ? this.defaultModel
      : `${this.defaultProvider}/${this.defaultModel}`;

    const catalogs = await Promise.all(
      Object.entries(this.providers).map(async ([provider, spec]) => {
        const fallback = buildConfiguredCatalog(provider, spec.models, defaultQualified);
        if (spec.chatgpt) {
          const catalog = JSON.parse(fs.readFileSync(spec.modelCatalogFile, "utf8"));
          return catalog.models.filter((m) => m.visibility === "list" && spec.models.includes(m.slug))
            .map((m) => normalizeDiscoveredModel(provider, { ...m, id: m.slug }, defaultQualified));
        }
        try {
          const live = await fetchProviderCatalog({
            fetchImpl: this.fetchImpl,
            provider,
            spec,
            defaultQualified,
            timeoutMs: this.modelDiscoveryTimeoutMs,
          });
          const routable = provider === "magpie"
            ? live.filter(({ model }) => model.startsWith("magpie/")
              || (!this.providers[model.split("/")[0]]?.chatgpt
                && (this.providers[model.split("/")[0]] || this.isMagpieRoute(model))))
            : live;
          if (routable.length) {
            return routable;
          }
          console.warn(
            `[codex-im] model discovery returned no models for ${provider}; using configured fallback`
          );
        } catch (error) {
          console.warn(
            `[codex-im] model discovery failed for ${provider}: ${formatError(error)}; using configured fallback`
          );
        }
        return fallback;
      })
    );

    const data = [];
    const seen = new Set();
    for (const catalog of catalogs) {
      for (const model of catalog) {
        const key = normalizeNonEmptyString(model?.model || model?.id).toLowerCase();
        if (!key || seen.has(key)) {
          continue;
        }
        seen.add(key);
        data.push(model);
      }
    }
    return { result: { data }, data, models: data };
  }

  async restartSpawn(options = {}) {
    const tasks = [];
    for (const [provider, client] of this.clients) {
      tasks.push(
        client.restartSpawn(this.providers[provider]?.chatgpt ? { ...options, appServerProfile: "" } : options).catch((error) => {
          console.error(`[codex-im] provider router restart failed: ${formatError(error)}`);
        })
      );
    }
    await Promise.all(tasks);
  }
}

function createCodexClient(options = {}) {
  const providers = options.codexProviders;
  if (providers && typeof providers === "object" && Object.keys(providers).length) {
    return new CodexProviderRouter({
      ...options,
      providers,
      defaultProvider: options.codexDefaultProvider || "",
      resumeAliases: options.codexResumeAliases,
      defaultModel: options.defaultCodexModel || "",
    });
  }
  return new CodexRpcClient(options);
}

function buildProviderSpawnArgs(name, spec) {
  if (!PROVIDER_NAME_RE.test(name)) {
    throw new Error(`invalid provider name "${name}" (allowed: letters, digits, _ and -)`);
  }
  const baseURL = normalizeNonEmptyString(spec.baseURL || spec.base_url);
  if (spec.chatgpt && name === "openai") {
    return ["-c", 'model_provider="openai"', "-c", `model=${tomlString(spec.models[0])}`,
      "-c", `model_catalog_json=${tomlString(spec.modelCatalogFile)}`];
  }
  const wireApi = normalizeNonEmptyString(spec.wireApi || spec.wire_api) || "responses";
  const args = [
    "-c", `model_provider=${tomlString(name)}`,
    "-c", `model_providers.${name}.name=${tomlString(name)}`,
    "-c", `model_providers.${name}.base_url=${tomlString(baseURL)}`,
    "-c", `model_providers.${name}.wire_api=${tomlString(wireApi)}`,
    "-c", `model_providers.${name}.requires_openai_auth=false`,
  ];
  const apiKeyFile = normalizeNonEmptyString(spec.apiKeyFile || spec.api_key_file);
  const apiKeyEnv = normalizeNonEmptyString(spec.apiKeyEnv || spec.api_key_env);
  if (apiKeyFile) {
    args.push("-c", `model_providers.${name}.auth.command=${tomlString("/usr/bin/cat")}`);
    args.push("-c", `model_providers.${name}.auth.args=${tomlArray([apiKeyFile])}`);
  } else if (apiKeyEnv) {
    args.push("-c", `model_providers.${name}.auth.command=${tomlString("/usr/bin/printenv")}`);
    args.push("-c", `model_providers.${name}.auth.args=${tomlArray([apiKeyEnv])}`);
  }
  return args;
}

function normalizeProviders(providers) {
  const out = {};
  if (!providers || typeof providers !== "object") {
    return out;
  }
  for (const [name, spec] of Object.entries(providers)) {
    if (!spec || typeof spec !== "object") {
      continue;
    }
    const models = Array.isArray(spec.models)
      ? spec.models.map((item) => normalizeNonEmptyString(item)).filter(Boolean)
      : [];
    const baseURL = normalizeNonEmptyString(spec.baseURL || spec.base_url);
    if (spec.chatgpt === true) {
      const modelCatalogFile = normalizeNonEmptyString(spec.modelCatalogFile);
      if (name !== "openai" || baseURL || spec.apiKeyEnv || spec.apiKeyFile || spec.api_key_env || spec.api_key_file
          || !modelCatalogFile || !models.length || models.some((m) => !/^[a-zA-Z0-9][\w.-]*$/.test(m))) {
        throw new Error("Invalid built-in ChatGPT provider configuration");
      }
      out[name] = { chatgpt: true, modelCatalogFile, models };
      continue;
    }
    if (!PROVIDER_NAME_RE.test(name) || !baseURL || !models.length) {
      continue;
    }
    out[name] = {
      baseURL,
      wireApi: normalizeNonEmptyString(spec.wireApi || spec.wire_api) || "responses",
      apiKeyFile: normalizeNonEmptyString(spec.apiKeyFile || spec.api_key_file),
      apiKeyEnv: normalizeNonEmptyString(spec.apiKeyEnv || spec.api_key_env),
      models,
    };
  }
  return out;
}

async function fetchProviderCatalog({
  fetchImpl,
  provider,
  spec,
  defaultQualified,
  timeoutMs,
}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch is unavailable");
  }
  const baseURL = normalizeNonEmptyString(spec.baseURL || spec.base_url).replace(/\/+$/, "");
  if (!baseURL) {
    throw new Error("provider baseURL is empty");
  }
  const headers = { accept: "application/json" };
  const apiKey = readProviderApiKey(spec);
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  const signal = typeof AbortSignal?.timeout === "function"
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  const response = await fetchImpl(`${baseURL}/models`, { headers, signal });
  if (!response || response.ok === false) {
    throw new Error(`HTTP ${response?.status || "error"}`);
  }
  const payload = await response.json();
  const candidates = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : [];
  return candidates
    .map((entry) => normalizeDiscoveredModel(provider, entry, defaultQualified))
    .filter(Boolean)
    .filter((model) => isChatModelId(model.model));
}

function buildConfiguredCatalog(provider, models, defaultQualified) {
  return (Array.isArray(models) ? models : [])
    .map((modelId) => {
      const normalized = normalizeNonEmptyString(modelId);
      if (!normalized || isInternalAutoModelId(normalized)) {
        return null;
      }
      const qualified = shouldKeepPublishedQualifier(provider, normalized)
        ? normalized
        : `${provider}/${normalized}`;
      return {
        id: qualified,
        model: qualified,
        displayName: qualified,
        isDefault: qualified === defaultQualified,
        effortsInferred: true,
        supportedReasoningEfforts: [...DEFAULT_REASONING_EFFORTS],
      };
    })
    .filter(Boolean)
    .filter((model) => isChatModelId(model.model));
}

function normalizeDiscoveredModel(provider, entry, defaultQualified) {
  const modelId = normalizeNonEmptyString(entry?.id || entry?.model);
  if (!modelId) {
    return null;
  }
  if (isInternalAutoModelId(modelId)) {
    return null;
  }
  // Magpie publishes both routing groups (`group/...`) and upstream-qualified
  // routes (`5yuan/...`, `5yuan-claude/...`, `deepseek/...`). Routing groups
  // belong to Magpie and need its prefix; upstream-qualified routes are
  // routable only as-is. Prefixing those again produces `magpie/5yuan/...`,
  // which Magpie 404s. Other providers publish bare ids and still need their
  // own qualification.
  const qualified = shouldKeepPublishedQualifier(provider, modelId)
    ? modelId
    : `${provider}/${modelId}`;
  const levels = reasoningLevels(entry);
  return {
    id: qualified,
    model: qualified,
    displayName: normalizeNonEmptyString(entry?.display_name || entry?.displayName) || qualified,
    isDefault: qualified === defaultQualified,
    effortsInferred: !Array.isArray(levels),
    supportedReasoningEfforts: Array.isArray(levels)
      ? normalizeReasoningEfforts(levels)
      : [...DEFAULT_REASONING_EFFORTS],
    defaultReasoningEffort: normalizeNonEmptyString(
      entry?.default_reasoning_effort
      || entry?.default_reasoning_level
      || entry?.reasoning_effort
    ),
    contextWindow: positiveNumber(
      entry?.context_window ?? entry?.contextWindow ?? entry?.context_length,
      0
    ),
  };
}

function shouldKeepPublishedQualifier(provider, modelId) {
  if (provider !== "magpie") {
    return false;
  }
  const slash = modelId.indexOf("/");
  if (slash <= 0 || slash >= modelId.length - 1) {
    return false;
  }
  return !modelId.startsWith("group/");
}

function isChatModelId(modelId) {
  const normalized = normalizeNonEmptyString(modelId);
  if (!normalized) {
    return false;
  }
  if (isInternalAutoModelId(normalized) || RETIRED_MAGPIE_MODEL_RE.test(normalized)) {
    return false;
  }
  const bare = normalized.split("/").pop() || normalized;
  return !NON_CHAT_MODEL_RE.test(bare);
}

function isInternalAutoModelId(modelId) {
  return INTERNAL_AUTO_MODEL_RE.test(normalizeNonEmptyString(modelId));
}

function readProviderApiKey(spec) {
  const apiKeyFile = normalizeNonEmptyString(spec?.apiKeyFile || spec?.api_key_file);
  if (apiKeyFile) {
    try {
      return fs.readFileSync(apiKeyFile, "utf8").trim();
    } catch {
      return "";
    }
  }
  const apiKeyEnv = normalizeNonEmptyString(spec?.apiKeyEnv || spec?.api_key_env);
  return apiKeyEnv ? normalizeNonEmptyString(process.env[apiKeyEnv]) : "";
}

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function extractMessageThreadId(message) {
  const params = message && typeof message === "object" ? message.params : null;
  if (!params || typeof params !== "object") {
    return "";
  }
  return normalizeNonEmptyString(
    params.threadId
    || (params.thread && params.thread.id)
    || params.thread_id
  );
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function tomlArray(values) {
  return JSON.stringify(values.map((item) => String(item)));
}

function normalizeNonEmptyString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

module.exports = {
  CodexProviderRouter,
  createCodexClient,
  buildProviderSpawnArgs,
  fetchProviderCatalog,
  isChatModelId,
  normalizeProviders,
};
