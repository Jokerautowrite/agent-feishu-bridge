const { CodexRpcClient } = require("./rpc-client");
const codexMessageUtils = require("./message-utils");

// 多上游路由：每个 provider = 一个上游 key 组，各自起一个 codex app-server，
// 通过 `-c model_provider=<name>` 让该进程的全局 provider 固定，避免 codex 的
// turn/start 校验 modelProviderMismatch。桥按 `provider/model` 把线程/消息
// 路由到对应进程。所有上游定义来自 codex-providers.json，不写 ~/.codex/config.toml。
const PROVIDER_NAME_RE = /^[A-Za-z0-9_-]+$/;
const DEFAULT_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

class CodexProviderRouter {
  constructor(options = {}) {
    const {
      providers = {},
      defaultProvider = "",
      defaultModel = "",
      logLevel = "normal",
      onTransportFailure = null,
      ...clientOptions
    } = options;

    this.providers = normalizeProviders(providers);
    this.providerNames = Object.keys(this.providers);
    if (!this.providerNames.length) {
      throw new Error("CodexProviderRouter requires at least one provider");
    }
    this.defaultProvider = this.providerNames.includes(defaultProvider)
      ? defaultProvider
      : this.providerNames[0];
    this.defaultModel = normalizeNonEmptyString(defaultModel);
    this.logLevel = logLevel;
    this.onTransportFailure = typeof onTransportFailure === "function" ? onTransportFailure : null;
    this.clientOptions = clientOptions;
    this.clients = new Map();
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
    const name = this.providers[provider] ? provider : this.defaultProvider;
    if (this.clients.has(name)) {
      return this.clients.get(name);
    }
    const spec = this.providers[name];
    const client = new CodexRpcClient({
      ...this.clientOptions,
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
    } catch (error) {
      this.clients.delete(name);
      throw error;
    }
    return client;
  }

  handleProviderMessage(provider, message) {
    if (message && message.id != null && typeof message.method === "string") {
      this.requestProvider.set(String(message.id), provider);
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
    const normalized = normalizeNonEmptyString(model);
    if (normalized) {
      const slash = normalized.indexOf("/");
      if (slash > 0) {
        const provider = normalized.slice(0, slash);
        const bare = normalized.slice(slash + 1);
        if (this.providers[provider] && bare) {
          return { provider, model: bare, qualified: true };
        }
      }
    }
    return {
      provider: this.defaultProvider,
      model: normalized || this.defaultModel,
      qualified: false,
    };
  }

  providerForThread(threadId, model) {
    const selection = this.resolveSelection(model);
    if (selection.qualified) {
      return selection;
    }
    const known = threadId ? this.threadProvider.get(threadId) : "";
    if (known) {
      return { provider: known, model: selection.model, qualified: false };
    }
    return selection;
  }

  async startThread({ cwd, model = null } = {}) {
    const selection = this.resolveSelection(model);
    const client = await this.ensureClient(selection.provider);
    const response = await client.startThread({ cwd });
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
    const response = await client.resumeThread({ threadId: normalizedThreadId, model: selection.model });
    this.threadProvider.set(normalizedThreadId, selection.provider);
    return response;
  }

  async sendUserMessage(payload = {}) {
    const { threadId, model = null, ...rest } = payload;
    const selection = this.providerForThread(threadId, model);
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
    const client = await this.ensureClient(selection.provider);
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
    return client.sendResponse(id, result);
  }

  async listThreads(params) {
    const client = await this.ensureClient(this.defaultProvider);
    return client.listThreads(params);
  }

  async listModels() {
    const data = [];
    const defaultQualified = this.defaultModel.includes("/")
      ? this.defaultModel
      : `${this.defaultProvider}/${this.defaultModel}`;
    for (const [provider, spec] of Object.entries(this.providers)) {
      for (const modelId of spec.models) {
        const qualified = `${provider}/${modelId}`;
        data.push({
          id: qualified,
          model: qualified,
          displayName: qualified,
          isDefault: qualified === defaultQualified,
          supportedReasoningEfforts: [...DEFAULT_REASONING_EFFORTS],
        });
      }
    }
    return { result: { data }, data, models: data };
  }

  async restartSpawn(options = {}) {
    const tasks = [];
    for (const client of this.clients.values()) {
      tasks.push(
        client.restartSpawn(options).catch((error) => {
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
  normalizeProviders,
};
