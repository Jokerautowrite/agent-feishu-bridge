const fs = require("fs");
const path = require("path");
const os = require("os");
const { normalizeLogLevel } = require("../../shared/log-level");

const TRUE_ENV_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_ENV_VALUES = new Set(["0", "false", "no", "off"]);
const ALLOWED_ACCESS_MODES = new Set(["default", "full-access"]);
const ALLOWED_ACTIVE_TURN_FOLLOW_UP_MODES = new Set(["reject", "steer"]);
const LEGACY_ENV_PREFIX = "CODEX_IM_";
const NEW_ENV_PREFIX = "AGENT_BRIDGE_";

/**
 * 兼容读取环境变量：优先读新前缀 AGENT_BRIDGE_*，未配置时回退旧前缀
 * CODEX_IM_*，保证老用户 .env 不破坏、品牌名统一。
 */
function readCompatEnv(name) {
  const raw = String(name || "").trim();
  let suffix = "";
  let legacy = raw;
  let modern = raw;
  if (raw.startsWith(LEGACY_ENV_PREFIX)) {
    suffix = raw.slice(LEGACY_ENV_PREFIX.length);
    modern = `${NEW_ENV_PREFIX}${suffix}`;
  } else if (raw.startsWith(NEW_ENV_PREFIX)) {
    suffix = raw.slice(NEW_ENV_PREFIX.length);
    legacy = `${LEGACY_ENV_PREFIX}${suffix}`;
  } else {
    return raw;
  }
  if (typeof process.env[modern] === "string" && process.env[modern].trim() !== "") {
    return modern;
  }
  if (typeof process.env[legacy] === "string" && process.env[legacy].trim() !== "") {
    return legacy;
  }
  return modern;
}

function readEnv(legacyName) {
  const name = readCompatEnv(legacyName);
  const value = process.env[name];
  return typeof value === "string" ? value.trim() : "";
}

function readCodexProvidersConfig() {
  const file = readEnv("AGENT_BRIDGE_CODEX_PROVIDERS_FILE")
    || path.join(os.homedir(), ".config/agent-bridge/codex-providers.json");
  try {
    if (!fs.existsSync(file)) {
      return { providers: null, default: "", defaultModel: "", file };
    }
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      providers: raw && typeof raw.providers === "object" ? raw.providers : null,
      resumeAliases: raw.resumeAliases,
      default: typeof raw.default === "string" ? raw.default.trim() : "",
      defaultModel: typeof raw.defaultModel === "string" ? raw.defaultModel.trim() : "",
      file,
    };
  } catch (error) {
    console.error(`[codex-im] failed to read codex providers file ${file}: ${error.message}`);
    return { providers: null, default: "", defaultModel: "", file };
  }
}

function resolveDefaultSessionsFile(homeDir = os.homedir()) {
  const nextFile = path.join(homeDir, ".config", "agent-bridge", "sessions.json");
  const legacyFile = path.join(homeDir, ".codex-im", "sessions.json");
  if (!fs.existsSync(nextFile) && fs.existsSync(legacyFile)) {
    return legacyFile;
  }
  return nextFile;
}

function readConfig() {
  const mode = process.argv[2] || "";
  const backend = (readEnv("AGENT_BRIDGE_BACKEND") || "codex").toLowerCase();
  const gatewayFile = readEnv("AGENT_BRIDGE_MODEL_GATEWAY_FILE");
  const modelGateway = gatewayFile ? JSON.parse(fs.readFileSync(gatewayFile, "utf8")) : null;
  const providerConfig = backend === "codex"
    ? readCodexProvidersConfig()
    : { providers: null, default: "", defaultModel: "", file: "" };

  return {
    mode,
    codexProviders: providerConfig.providers,
    codexDefaultProvider: providerConfig.default,
    codexDefaultModel: providerConfig.defaultModel,
    codexProvidersFile: providerConfig.file,
    codexResumeAliases: providerConfig.resumeAliases,
    workspaceAllowlist: readListEnv(readCompatEnv("CODEX_IM_WORKSPACE_ALLOWLIST")),
    defaultProjectsRoot: readEnv("CODEX_IM_PROJECTS_ROOT")
      || path.join(os.homedir(), "projects"),
    cardActionSenderAllowlist: readListEnv(readCompatEnv("CODEX_IM_CARD_ACTION_SENDER_ALLOWLIST")),
    botOpenId: readEnv("CODEX_IM_BOT_OPEN_ID"),
    adminOpenIds: readListEnv(readCompatEnv("CODEX_IM_ADMIN_OPEN_IDS")),
    privateAdminOnly: readBooleanEnv("AGENT_BRIDGE_PRIVATE_ADMIN_ONLY", false),
    privateAdminGroupChats: readListEnv("AGENT_BRIDGE_PRIVATE_ADMIN_GROUP_CHATS"),
    privateTextHookOpenIds: readListEnv("AGENT_BRIDGE_PRIVATE_TEXT_HOOK_OPEN_IDS"),
    groupMentionOnly: readBooleanEnv(readCompatEnv("CODEX_IM_GROUP_MENTION_ONLY"), true),
    groupMentionExemptChats: readListEnv(readCompatEnv("CODEX_IM_GROUP_MENTION_EXEMPT_CHATS")),
    groupSenderAllowlists: readGroupSenderAllowlists(readEnv("CODEX_IM_GROUP_SENDER_ALLOWLIST")),
    groupDefaultWorkspace: readEnv("CODEX_IM_GROUP_DEFAULT_WORKSPACE"),
    groupAllowedChats: readListEnv(readCompatEnv("AGENT_BRIDGE_GROUP_ALLOWED_CHATS")),
    groupAutoLeave: readBooleanEnv(readCompatEnv("AGENT_BRIDGE_GROUP_AUTO_LEAVE"), true),
    teamGroupChats: readListEnv("AGENT_BRIDGE_TEAM_GROUP_CHATS"),
    teamGroupDefaultWorkspace: readEnv("AGENT_BRIDGE_TEAM_GROUP_DEFAULT_WORKSPACE"),
    teamGroupBotRelay: readBooleanEnv("AGENT_BRIDGE_TEAM_GROUP_BOT_RELAY", false),
    teamGroupBotOpenIds: readListEnv("AGENT_BRIDGE_TEAM_GROUP_BOT_OPEN_IDS"),
    teamGroupBotMaxHops: readBoundedIntEnv("AGENT_BRIDGE_TEAM_GROUP_BOT_MAX_HOPS", 3, 1, 10),
    teamGroupContextDir: readEnv("AGENT_BRIDGE_TEAM_GROUP_CONTEXT_DIR")
      || path.join(os.homedir(), ".local/state/agent-bridge/team-groups"),
    externalGroupPlainText: readBooleanEnv("AGENT_BRIDGE_EXTERNAL_GROUP_PLAIN_TEXT", true),
    superAdminOpenIds: readListEnv(readCompatEnv("AGENT_BRIDGE_SUPER_ADMIN_OPEN_IDS")),
    groupMaliciousKeywords: readListEnv(readCompatEnv("AGENT_BRIDGE_GROUP_MALICIOUS_KEYWORDS")),
    groupReplyCooldownMs: readNonNegativeIntEnv(
      readCompatEnv("CODEX_IM_GROUP_REPLY_COOLDOWN_MS"),
      5000
    ),
    codexEndpoint: readEnv("CODEX_IM_CODEX_ENDPOINT"),
    codexCommand: readEnv("CODEX_IM_CODEX_COMMAND"),
    codexAppServerProfile: readEnv("CODEX_IM_CODEX_APP_SERVER_PROFILE"),
    defaultCodexModel: providerConfig.defaultModel || readEnv("CODEX_IM_DEFAULT_CODEX_MODEL"),
    modelGateway,
    allowedModels: readListEnv("AGENT_BRIDGE_ALLOWED_MODELS"),
    extraCodexModels: readListEnv(readCompatEnv("AGENT_BRIDGE_EXTRA_CODEX_MODELS")),
    modelDisplayPrefix: readEnv("AGENT_BRIDGE_MODEL_DISPLAY_PREFIX"),
    defaultCodexEffort: readEnv("CODEX_IM_DEFAULT_CODEX_EFFORT"),
    // 模型目录缓存有效期（毫秒）；0 = 每次使用都实时拉取（默认）。
    // 需要减少后端调用时可显式调大，例如 300000 = 5 分钟缓存。
    modelCatalogTtlMs: readNonNegativeIntEnv(
      readCompatEnv("CODEX_IM_MODEL_CATALOG_TTL_MS"),
      0
    ),
    // 单次实时拉取的上限；超时后回退缓存，避免后端卡住时面板打不开。
    modelCatalogTimeoutMs: readPositiveIntEnv(
      readCompatEnv("CODEX_IM_MODEL_CATALOG_TIMEOUT_MS"),
      10000
    ),
    defaultCodexAccessMode: readAccessModeEnv(readCompatEnv("CODEX_IM_DEFAULT_CODEX_ACCESS_MODE")),
    activeTurnFollowUpMode: readActiveTurnFollowUpModeEnv(
      readCompatEnv("CODEX_IM_ACTIVE_TURN_FOLLOW_UP_MODE"),
      "steer"
    ),
    logLevel: normalizeLogLevel(readEnv("CODEX_IM_LOG_LEVEL")),
    feishu: {
      appId: process.env.FEISHU_APP_ID || "",
      appSecret: process.env.FEISHU_APP_SECRET || "",
    },
    defaultWorkspaceId: readEnv("CODEX_IM_DEFAULT_WORKSPACE_ID") || "default",
    feishuStreamingOutput: readBooleanEnv(readCompatEnv("CODEX_IM_FEISHU_STREAMING_OUTPUT"), true),
    feishuGroupStreamingOutput: readBooleanEnv(
      readCompatEnv("AGENT_BRIDGE_FEISHU_GROUP_STREAMING_OUTPUT"),
      false
    ),
    feishuCardKitStreaming: readBooleanEnv(readCompatEnv("CODEX_IM_FEISHU_CARDKIT_STREAMING"), true),
    reasoningStreamMaxChars: readBoundedIntEnv(
      readCompatEnv("AGENT_BRIDGE_REASONING_STREAM_MAX_CHARS"),
      1200,
      300,
      4000
    ),
    reasoningStreamMaxLines: readBoundedIntEnv(
      readCompatEnv("AGENT_BRIDGE_REASONING_STREAM_MAX_LINES"),
      12,
      4,
      30
    ),
    reasoningFinalMaxBytes: readBoundedIntEnv(
      readCompatEnv("AGENT_BRIDGE_REASONING_FINAL_MAX_BYTES"),
      6144,
      1024,
      20000
    ),
    finalAnswerFileThresholdBytes: readBoundedIntEnv(
      readCompatEnv("AGENT_BRIDGE_FINAL_ANSWER_FILE_THRESHOLD_BYTES"),
      16384,
      4096,
      65536
    ),
    outputVisibleTailPercent: readBoundedIntEnv(
      readCompatEnv("CODEX_IM_OUTPUT_VISIBLE_TAIL_PERCENT"),
      10,
      5,
      50
    ),
    cardKitFailureCooldownMs: readNonNegativeIntEnv(
      readCompatEnv("CODEX_IM_CARDKIT_FAILURE_COOLDOWN_MS"),
      // 默认 10s（原 5 分钟）：CardKit 熔断期间只能走 legacy 卡片，
      // 冷却太久会让长任务看起来"不更新"。
      10 * 1000
    ),
    groupCardReasoningMode: readAllowedStringEnv(
      readCompatEnv("CODEX_IM_GROUP_CARD_REASONING_MODE"),
      ["none", "brief", "full"],
      "none"
    ),
    codexRpcTimeoutMs: readPositiveIntEnv(readCompatEnv("CODEX_IM_CODEX_RPC_TIMEOUT_MS"), 45000),
    // This is an RPC acknowledgement deadline, not a total task duration.
    // 创（chuang）的 turn/start 是同步跑到整轮完成才返回，长任务可达数十分钟/小时，
    // 因此不设硬性 5 分钟上限；由 env 显式配置（默认 60s，创已设 48h），
    // 卡死兜底交给 stale-turn 看门狗。
    codexTurnStartTimeoutMs: readPositiveIntEnv(
      readCompatEnv("CODEX_IM_CODEX_TURN_START_TIMEOUT_MS"),
      60000
    ),
    staleTurnTimeoutMs: readNonNegativeIntEnv(
      readCompatEnv("CODEX_IM_STALE_TURN_TIMEOUT_MS"),
      8 * 60 * 60 * 1000
    ),
    deliveryLedgerCli: readEnv("CODEX_IM_DELIVERY_LEDGER_CLI"),
    deliveryLedgerPath: readEnv("AGENT_HUB_DELIVERY_LEDGER"),
    deliveryLedgerNamespace: readEnv("CODEX_IM_DELIVERY_LEDGER_NAMESPACE"),
    proactiveOutboxDir: readEnv("AGENT_BRIDGE_PROACTIVE_OUTBOX_DIR")
      || readEnv("CHUANG_PROACTIVE_OUTBOX_DIR"),
    proactivePollSeconds: readPositiveIntEnv(
      readCompatEnv("AGENT_BRIDGE_PROACTIVE_POLL_SECONDS"),
      60
    ),
    proactiveDryRun: readBooleanEnv(
      readCompatEnv("AGENT_BRIDGE_PROACTIVE_DRY_RUN"),
      false
    ),
    proactiveChatId: readEnv("AGENT_BRIDGE_PROACTIVE_CHAT_ID"),
    attachmentsDir: readEnv("CODEX_IM_ATTACHMENTS_DIR")
      || path.join(os.homedir(), ".local", "state", "agent-bridge", "attachments"),
    attachmentExportDir: readEnv("CODEX_IM_ATTACHMENT_EXPORT_DIR"),
    maxImageBytes: readPositiveIntEnv(readCompatEnv("CODEX_IM_MAX_IMAGE_BYTES"), 10 * 1024 * 1024),
    maxAttachmentBytes: readPositiveIntEnv(readCompatEnv("CODEX_IM_MAX_ATTACHMENT_BYTES"), 100 * 1024 * 1024),
    textOnlyImageModelPatterns: readTextOnlyImageModelPatternsEnv(
      readCompatEnv("CODEX_IM_TEXT_ONLY_MODEL_PATTERNS"),
      ["deepseek", "big-pickle"]
    ),
    imageVisionModel: readEnv("CODEX_IM_IMAGE_VISION_MODEL"),
    sessionsFile: readEnv("CODEX_IM_SESSIONS_FILE") || resolveDefaultSessionsFile(),
  };
}

function readListEnv(name) {
  return String(process.env[name] || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 按群聊限制可触发机器人的发送者。
 *
 * 格式：`chatId:senderOpenId[,senderOpenId][;chatId2:sender,...]`
 * 例：`oc_abc:ou_111,ou_222;oc_def:ou_333`
 * 未列出的群聊不限制发送者；未列出发送者的群聊，只放行名单内的人。
 */
function readGroupSenderAllowlists(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  const result = {};
  if (!raw) {
    return result;
  }
  for (const chunk of raw.split(";")) {
    const entry = chunk.trim();
    if (!entry) {
      continue;
    }
    const separatorIndex = entry.indexOf(":");
    if (separatorIndex <= 0) {
      continue;
    }
    const chatId = entry.slice(0, separatorIndex).trim();
    const senders = entry
      .slice(separatorIndex + 1)
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (!chatId || senders.length === 0) {
      continue;
    }
    result[chatId] = Array.from(new Set([...(result[chatId] || []), ...senders]));
  }
  return result;
}

function readTextOnlyImageModelPatternsEnv(name, defaultPatterns) {
  const raw = String(process.env[name] || "").trim();
  if (!raw) {
    return Array.isArray(defaultPatterns) ? [...defaultPatterns] : [];
  }
  return raw.split(",").map((item) => item.trim()).filter(Boolean);
}

function readBooleanEnv(name, defaultValue) {
  const rawValue = process.env[name];
  if (typeof rawValue !== "string" || !rawValue.trim()) {
    return defaultValue;
  }

  const normalized = rawValue.trim().toLowerCase();
  if (TRUE_ENV_VALUES.has(normalized)) {
    return true;
  }
  if (FALSE_ENV_VALUES.has(normalized)) {
    return false;
  }
  return defaultValue;
}

function readTextEnv(name) {
  const value = process.env[name];
  return typeof value === "string" ? value.trim() : "";
}

function readAllowedStringEnv(name, allowedValues, defaultValue) {
  const value = readTextEnv(name);
  if (!value) {
    return defaultValue;
  }
  return allowedValues.includes(value) ? value : defaultValue;
}

function readPositiveIntEnv(name, defaultValue) {
  const rawValue = process.env[name];
  if (typeof rawValue !== "string" || !rawValue.trim()) {
    return defaultValue;
  }
  const parsed = Number.parseInt(rawValue.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue;
}

function readNonNegativeIntEnv(name, defaultValue) {
  const rawValue = process.env[name];
  if (typeof rawValue !== "string" || !rawValue.trim()) {
    return defaultValue;
  }
  const normalized = rawValue.trim().toLowerCase();
  if (FALSE_ENV_VALUES.has(normalized)) {
    return 0;
  }
  const parsed = Number.parseInt(normalized, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : defaultValue;
}

function readBoundedIntEnv(name, defaultValue, minimum, maximum) {
  const rawValue = process.env[name];
  if (typeof rawValue !== "string" || !rawValue.trim()) {
    return defaultValue;
  }
  const parsed = Number.parseInt(rawValue.trim(), 10);
  return Number.isFinite(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : defaultValue;
}

function readAccessModeEnv(name) {
  const value = readTextEnv(name).toLowerCase();
  return ALLOWED_ACCESS_MODES.has(value) ? value : "";
}

function readActiveTurnFollowUpModeEnv(name, defaultValue) {
  const value = readTextEnv(name).toLowerCase();
  return ALLOWED_ACTIVE_TURN_FOLLOW_UP_MODES.has(value) ? value : defaultValue;
}

module.exports = { readConfig };
