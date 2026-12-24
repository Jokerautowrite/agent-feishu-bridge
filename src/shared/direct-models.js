"use strict";

const FETCH_TIMEOUT_MS = 2500;
const ID_CHAR = "[A-Za-z0-9._:@+~-]";
const SAFE_ID = new RegExp(`^${ID_CHAR}+(?:/${ID_CHAR}+)*$`);
const NON_CHAT = /(image|embed|audio|speech|transcri|whisper|tts|dall-?e|rerank|moderation)/i;

function validId(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 512 || !SAFE_ID.test(value)) return false;
  return value.split("/").every((part) => part !== "." && part !== ".." && !part.startsWith("."));
}

// 目录刷新只决定「有哪些路由」，不该丢掉缓存里已知的模型能力。推理强度这些字段
// 来自后端（opencode /config/providers 的 variants），Magpie 网关目录不提供；
// 每次重建条目都丢掉它，面板 /effort 就会变成「没有可用推理强度」。
function knownMeta(entry) {
  const meta = {};
  if (!entry || typeof entry !== "object") return meta;
  const displayName = typeof entry.displayName === "string" ? entry.displayName.trim() : "";
  if (displayName) meta.displayName = displayName;
  const efforts = Array.isArray(entry.supportedReasoningEfforts)
    ? entry.supportedReasoningEfforts.filter((item) => typeof item === "string" && item.trim())
    : [];
  if (efforts.length) meta.supportedReasoningEfforts = [...efforts];
  const defaultEffort = typeof entry.defaultReasoningEffort === "string"
    ? entry.defaultReasoningEffort.trim()
    : "";
  if (defaultEffort) meta.defaultReasoningEffort = defaultEffort;
  return meta;
}

function metaIndex(entries) {
  const index = new Map();
  for (const item of Array.isArray(entries) ? entries : []) {
    for (const key of [item?.model, item?.id]) {
      const id = typeof key === "string" ? key.trim() : "";
      if (id && !index.has(id)) index.set(id, item);
    }
  }
  return index;
}

// Only concrete gateway routes belong here. Never infer a channel from a bare name.
function directModels(config, entries, { live = false, bootstrap = true } = {}) {
  const { prefix, exclude = [], manual = [] } = config.modelGateway;
  const marker = `${prefix}/`;
  const ids = new Set();
  for (const item of Array.isArray(entries) ? entries : []) {
    const value = live ? item?.id : item?.model || item?.id;
    if (!validId(value) || (!live && !value.startsWith(marker))) continue;
    const raw = value.startsWith(marker) ? value.slice(marker.length) : value;
    const [source, name] = raw.split("/");
    if (!name || /^(group|auto)$/i.test(source) || NON_CHAT.test(name) || exclude.includes(raw)) continue;
    ids.add(marker + raw);
  }
  if (!ids.size && bootstrap && config.defaultCodexModel.startsWith(marker)) {
    const raw = config.defaultCodexModel.slice(marker.length);
    if (!exclude.includes(raw) && validId(raw) && raw.includes("/") && !/^(group|auto)\//i.test(raw)) {
      ids.add(config.defaultCodexModel);
    }
  }
  // Shared manual entries may belong to a different bot. Keep only local routes.
  const providers = config.codexProviders;
  for (const id of manual) {
    if (!validId(id)) continue;
    if (providers) {
      const [provider, ...parts] = id.split("/");
      const models = providers[provider]?.models;
      if (!Array.isArray(models) || !models.includes(parts.join("/"))) continue;
    }
    ids.add(id);
  }
  // Local sign-in routes are opt-in per bot, never supplied by the shared gateway.
  const official = config.codexProviders?.openai;
  if (official?.chatgpt === true && Array.isArray(official.models)) {
    for (const model of official.models) ids.add(`openai/${model}`);
  }
  const known = metaIndex(entries);
  return [...ids].map((id) => ({
    ...knownMeta(known.get(id)),
    id,
    model: id,
    isDefault: id === config.defaultCodexModel,
  }));
}

async function discoverModels(config, cached, fetchImpl = globalThis.fetch) {
  const { url, prefix } = config.modelGateway;
  try {
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const response = await fetchImpl(url, { method: "GET", redirect: "error", signal });
    if (response.ok) {
      const data = directModels(config, (await response.json())?.data, { live: true, bootstrap: false });
      if (data.some((item) => item.id.startsWith(`${prefix}/`))) {
        // 网关只给 id；能力字段沿用本地缓存，别在实时刷新时丢一轮。
        const known = metaIndex(cached);
        return data.map((entry) => ({
          ...knownMeta(known.get(entry.id) || known.get(entry.model)),
          ...entry,
        }));
      }
    }
  } catch {
    // Discovery is optional; keep a known catalogue and local manual routes offline.
  }
  return directModels(config, cached);
}

module.exports = { directModels, discoverModels };
