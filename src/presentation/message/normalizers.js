const codexMessageUtils = require("../../infra/codex/message-utils");

const RICH_TEXT_MESSAGE_TYPES = new Set([
  "interactive",
  "card",
  "share_chat",
  "share_user",
  "merge_forward",
  "forward",
]);

function normalizeFeishuTextEvent(event, config) {
  const message = event?.message || {};
  const sender = event?.sender || {};
  if (message.message_type !== "text") {
    return normalizeFeishuNonTextEvent(message, sender, config);
  }

  const rawText = parseFeishuMessageText(message.content);
  if (!rawText) {
    return null;
  }
  const mentions = extractFeishuMentions(message);
  const text = replaceMentionKeysInText(rawText, mentions);
  if (!text) {
    return null;
  }

  return {
    provider: "feishu",
    workspaceId: config.defaultWorkspaceId,
    chatId: message.chat_id || "",
    threadKey: message.root_id || "",
    senderId: sender?.sender_id?.open_id || sender?.sender_id?.user_id || "",
    senderUserId: sender?.sender_id?.user_id || "",
    senderType: normalizeIdentifier(sender?.sender_type) || "user",
    senderOpenId: sender.sender_type === "user" ? sender.sender_id?.open_id || "" : "",
    chatType: normalizeIdentifier(message.chat_type),
    mentions,
    messageId: message.message_id || "",
    text,
    command: parseCommand(text),
    receivedAt: new Date().toISOString(),
  };
}

function extractFeishuMentions(message) {
  const raw = Array.isArray(message?.mentions) ? message.mentions : [];
  const mentions = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const key = normalizeIdentifier(entry.key);
    if (!key) {
      continue;
    }
    mentions.push({
      key,
      openId: normalizeIdentifier(entry.id?.open_id),
      userId: normalizeIdentifier(entry.id?.user_id),
      name: normalizeIdentifier(entry.name),
    });
  }
  return mentions;
}

function replaceMentionKeysInText(text, mentions) {
  if (!Array.isArray(mentions) || !mentions.length) {
    return typeof text === "string" ? text : "";
  }
  let result = String(text || "");
  for (const mention of mentions) {
    const key = String(mention.key || "").trim();
    if (!key) {
      continue;
    }
    const displayName = mention.name
      ? `@${mention.name}`
      : key;
    result = result.split(key).join(displayName);
  }
  return result;
}

function normalizeFeishuNonTextEvent(message, sender, config) {
  const messageType = typeof message.message_type === "string" ? message.message_type.trim() : "";
  if (!messageType) {
    return null;
  }
  const attachments = extractFeishuMessageAttachments(messageType, message.content);
  const text = parseFeishuNonTextMessageText(messageType, message.content);
  const command = text
    ? parseCommand(text)
    : attachments.some((attachment) => attachment?.kind === "image")
    ? "image_message"
    : attachments.length
      ? "attachment_message"
      : "unsupported_message";
  return {
    provider: "feishu",
    workspaceId: config.defaultWorkspaceId,
    chatId: message.chat_id || "",
    threadKey: message.root_id || "",
    senderId: sender?.sender_id?.open_id || sender?.sender_id?.user_id || "",
    senderUserId: sender?.sender_id?.user_id || "",
    senderType: normalizeIdentifier(sender?.sender_type) || "user",
    chatType: normalizeIdentifier(message.chat_type),
    mentions: extractFeishuMentions(message),
    messageId: message.message_id || "",
    text,
    command,
    attachments,
    unsupportedMessageType: messageType,
    receivedAt: new Date().toISOString(),
  };
}

function extractCardAction(data) {
  const action = data?.action || {};
  let value = action.value && typeof action.value === "object" ? action.value : {};
  if (!value.kind && typeof action.option === "string" && action.option.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(action.option);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        value = parsed;
      }
    } catch {
      // Ignore invalid JSON option strings and fall back to action.value.
    }
  }
  if (!value.kind) {
    console.log("[codex-im] card callback action missing kind", {
      action,
      hasValue: !!action.value,
    });
    return null;
  }

  if (value.kind === "interaction") {
    return {
      kind: "interaction",
      interactionId: value.interactionId || "",
      action: value.action || "",
      decision: value.decision || "",
      formValue: extractCardFormValue(action),
    };
  }
  if (value.kind === "approval") {
    return {
      kind: value.kind,
      decision: value.decision,
      scope: value.scope || "once",
      requestId: value.requestId,
      threadId: value.threadId,
    };
  }
  if (value.kind === "panel") {
    const selectedValue = extractCardSelectedValue(action, value);
    return {
      kind: value.kind,
      action: value.action || "",
      selectedValue,
      threadId: value.threadId || "",
      requestId: value.requestId || "",
    };
  }
  if (value.kind === "thread") {
    return {
      kind: value.kind,
      action: value.action || "",
      threadId: value.threadId || "",
    };
  }
  if (value.kind === "workspace") {
    return {
      kind: value.kind,
      action: value.action || "",
      workspaceRoot: value.workspaceRoot || "",
    };
  }
  if (value.kind === "form") {
    return {
      kind: value.kind,
      action: value.action || "",
      formValue: extractCardFormValue(action),
    };
  }
  return null;
}

function extractCardFormValue(action) {
  const raw = action?.form_value || action?.formValue || {};
  if (!raw || typeof raw !== "object") {
    return {};
  }
  const result = {};
  for (const [key, val] of Object.entries(raw)) {
    result[key] = typeof val === "string" ? val.trim() : val;
  }
  return result;
}

function normalizeCardActionContext(data, config) {
  const messageId = normalizeIdentifier(data?.context?.open_message_id);
  const chatId = extractCardChatId(data);
  const senderId = normalizeIdentifier(
    data?.operator?.open_id
      || data?.operator?.user_id
      || data?.operator?.openId
      || data?.operator?.userId
  );

  if (!chatId || !messageId || !senderId) {
    console.log("[codex-im] card callback missing required context", {
      context_open_message_id: data?.context?.open_message_id,
      context_open_chat_id: data?.context?.open_chat_id,
      operator_open_id: data?.operator?.open_id,
    });
    return null;
  }

  return {
    provider: "feishu",
    workspaceId: config.defaultWorkspaceId,
    chatId,
    // 卡片回调可能不带 chat_type；带上解析结果，让 /new 等群聊兜底逻辑
    // 能直接拿到会话类型（未知时下游还会查缓存兜底）。
    chatType: extractCardChatType(data),
    threadKey: normalizeIdentifier(data?.action?.value?.threadKey),
    senderId,
    messageId,
    text: "",
    command: "",
    receivedAt: new Date().toISOString(),
  };
}

function extractCardChatType(data) {
  return normalizeIdentifier(
    data?.context?.chat_type
      || data?.context?.chatType
      || data?.chat_type
      || data?.chatType
  ).toLowerCase();
}

function mapCodexMessageToImEvent(message) {
  return codexMessageUtils.mapCodexMessageToImEvent(message);
}

function parseFeishuMessageText(rawContent) {
  const parsed = parseFeishuMessageContent(rawContent);
  return typeof parsed.text === "string" ? parsed.text.trim() : "";
}

function parseFeishuMessageContent(rawContent) {
  try {
    return JSON.parse(rawContent || "{}");
  } catch {
    return {};
  }
}

function extractFeishuMessageAttachments(messageType, rawContent) {
  const parsed = parseFeishuMessageContent(rawContent);
  if (messageType === "image") {
    const imageKey = normalizeIdentifier(parsed.image_key || parsed.imageKey || parsed.file_key || parsed.fileKey);
    return imageKey
      ? [{
        kind: "image",
        resourceKey: imageKey,
        resourceType: "image",
      }]
      : [];
  }
  if (messageType === "post") {
    return extractPostImageKeys(parsed).map((resourceKey) => ({
      kind: "image",
      resourceKey,
      resourceType: "image",
    }));
  }
  if (messageType === "file") {
    const resourceKey = normalizeIdentifier(parsed.file_key || parsed.fileKey);
    return resourceKey
      ? [{
        kind: "file",
        resourceKey,
        resourceType: "file",
        fileName: normalizeIdentifier(parsed.file_name || parsed.fileName || parsed.name),
        fileSize: normalizeNumber(parsed.file_size || parsed.fileSize || parsed.size),
        fileType: normalizeIdentifier(parsed.file_type || parsed.fileType),
      }]
      : [];
  }
  if (messageType === "audio" || messageType === "voice") {
    const resourceKey = normalizeIdentifier(parsed.file_key || parsed.fileKey);
    return resourceKey
      ? [{
        kind: "audio",
        resourceKey,
        resourceType: "file",
        fileName: normalizeIdentifier(parsed.file_name || parsed.fileName || parsed.name) || "audio.opus",
        fileSize: normalizeNumber(parsed.file_size || parsed.fileSize || parsed.size),
        fileType: normalizeIdentifier(parsed.file_type || parsed.fileType),
        duration: normalizeNumber(parsed.duration),
      }]
      : [];
  }
  if (messageType === "media") {
    const resourceKey = normalizeIdentifier(parsed.file_key || parsed.fileKey || parsed.media_key || parsed.mediaKey);
    return resourceKey
      ? [{
        kind: "audio",
        resourceKey,
        resourceType: "media",
        fileName: normalizeIdentifier(parsed.file_name || parsed.fileName || parsed.name) || "media.mp4",
        fileSize: normalizeNumber(parsed.file_size || parsed.fileSize || parsed.size),
        fileType: normalizeIdentifier(parsed.file_type || parsed.fileType) || "mp4",
        duration: normalizeNumber(parsed.duration),
      }]
      : [];
  }
  return [];
}

function parseFeishuNonTextMessageText(messageType, rawContent) {
  const parsed = parseFeishuMessageContent(rawContent);
  if (messageType === "post") {
    return extractPostPlainText(parsed).trim();
  }
  if (RICH_TEXT_MESSAGE_TYPES.has(messageType)) {
    return extractRichMessageText(parsed).trim();
  }
  return "";
}

function extractRichMessageText(parsed) {
  const fragments = [];
  collectRichTextFragments(parsed, fragments, new Set());
  return compactRichTextFragments(fragments);
}

function collectRichTextFragments(value, fragments, seen) {
  if (!value) {
    return;
  }
  if (typeof value === "string") {
    const parsed = parseMaybeJson(value);
    if (parsed && parsed !== value) {
      collectRichTextFragments(parsed, fragments, seen);
      return;
    }
    const clean = value.trim();
    if (clean && !looksLikeOpaqueResourceValue(clean)) {
      fragments.push(clean);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectRichTextFragments(item, fragments, seen);
    }
    return;
  }
  if (typeof value !== "object" || seen.has(value)) {
    return;
  }
  seen.add(value);

  const tag = normalizeIdentifier(value.tag).toLowerCase();
  const candidateKeys = tag === "markdown"
    ? ["content", "text", "title"]
    : ["text", "content", "title", "subtitle", "desc", "description"];
  for (const key of candidateKeys) {
    const item = value[key];
    if (typeof item === "string" && item.trim() && !looksLikeOpaqueResourceValue(item)) {
      fragments.push(item.trim());
    }
  }

  for (const [key, child] of Object.entries(value)) {
    if (["url", "href", "image_key", "imageKey", "file_key", "fileKey", "open_id", "openId"].includes(key)) {
      continue;
    }
    if (child && typeof child === "object") {
      collectRichTextFragments(child, fragments, seen);
    }
  }
}

function parseMaybeJson(value) {
  const clean = String(value || "").trim();
  if (!(clean.startsWith("{") || clean.startsWith("["))) {
    return null;
  }
  try {
    return JSON.parse(clean);
  } catch {
    return null;
  }
}

function looksLikeOpaqueResourceValue(value) {
  const clean = String(value || "").trim();
  return (
    /^img_[A-Za-z0-9_-]{8,}$/.test(clean)
    || /^file_[A-Za-z0-9_-]{8,}$/.test(clean)
    || /^om_[A-Za-z0-9_-]{8,}$/.test(clean)
  );
}

function compactRichTextFragments(fragments) {
  const result = [];
  for (const fragment of fragments) {
    const clean = String(fragment || "").replace(/\n{3,}/g, "\n\n").trim();
    if (!clean) {
      continue;
    }
    if (result.some((existing) => existing === clean || existing.includes(clean))) {
      continue;
    }
    result.push(clean);
  }
  return result.join("\n").replace(/\n{3,}/g, "\n\n");
}

function extractPostPlainText(parsed) {
  const content = findPostContentRows(parsed);
  if (Array.isArray(content)) {
    const lines = content
      .map((row) => extractPostText(row).trimEnd())
      .filter((line) => line.trim());
    if (lines.length) {
      return lines.join("\n").replace(/\n{3,}/g, "\n\n");
    }
  }
  return extractPostText(parsed).trim();
}

function findPostContentRows(value) {
  if (!value || typeof value !== "object") {
    return null;
  }
  if (Array.isArray(value?.content)) {
    return value.content;
  }
  if (value.post && typeof value.post === "object") {
    for (const localeValue of Object.values(value.post)) {
      const rows = findPostContentRows(localeValue);
      if (rows) {
        return rows;
      }
    }
  }
  return null;
}

function extractPostImageKeys(value, result = []) {
  if (!value) {
    return result;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      extractPostImageKeys(item, result);
    }
    return dedupeStrings(result);
  }
  if (typeof value !== "object") {
    return result;
  }

  const tag = normalizeIdentifier(value.tag).toLowerCase();
  const imageKey = normalizeIdentifier(
    value.image_key
      || value.imageKey
      || value.file_key
      || value.fileKey
      || (tag === "img" ? value.key : "")
  );
  if (imageKey) {
    result.push(imageKey);
  }

  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      extractPostImageKeys(child, result);
    }
  }
  return dedupeStrings(result);
}

function extractPostText(value, fragments = []) {
  if (!value) {
    return fragments.join("").replace(/\n{3,}/g, "\n\n");
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      extractPostText(item, fragments);
    }
    return fragments.join("").replace(/\n{3,}/g, "\n\n");
  }
  if (typeof value !== "object") {
    return fragments.join("").replace(/\n{3,}/g, "\n\n");
  }

  const tag = normalizeIdentifier(value.tag).toLowerCase();
  if (tag === "text" && typeof value.text === "string") {
    fragments.push(value.text);
  } else if ((tag === "a" || tag === "at") && typeof value.text === "string") {
    fragments.push(value.text);
  } else if (tag === "br") {
    fragments.push("\n");
  }

  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      extractPostText(child, fragments);
    }
  }
  return fragments.join("").replace(/\n{3,}/g, "\n\n");
}

function dedupeStrings(values) {
  return [...new Set(values.filter(Boolean))];
}

function parseCommand(text) {
  const normalized = text.trim().toLowerCase();
  if (/^\/(?:codex\s+)?goal(?:\s|$)/.test(normalized)) return "goal";

  // 命令前缀：通用 / 前缀优先（/bind 等），兼容旧用户 /codex、/claude、/opencode
  const COMMAND_PREFIXES = [
    "/opencode", "/claude", "/chuang", "/codex", "/gemini", "/antigravity", "/",
  ];

  const exactCommands = {
    stop: ["stop"],
    where: ["where"],
    inspect_message: ["message"],
    help: ["help"],
    workspace: ["workspace"],
    remove: ["remove"],
    send: ["send"],
    new: ["new"],
    model: ["model"],
    effort: ["effort"],
    profile: ["profile"],
    approve: ["approve", "approve workspace"],
    reject: ["reject"],
  };

  for (const [command, suffixes] of Object.entries(exactCommands)) {
    for (const prefix of COMMAND_PREFIXES) {
      if (matchesExactCommand(normalized, suffixes, prefix)) {
        return command;
      }
    }
  }

  for (const prefix of COMMAND_PREFIXES) {
    if (matchesPrefixCommand(normalized, "switch", prefix)) {
      return "switch";
    }
    if (matchesPrefixCommand(normalized, "remove", prefix)) {
      return "remove";
    }
    if (matchesPrefixCommand(normalized, "send", prefix)) {
      return "send";
    }
    if (matchesPrefixCommand(normalized, "bind", prefix)) {
      return "bind";
    }
    if (matchesPrefixCommand(normalized, "model", prefix)) {
      return "model";
    }
    if (matchesPrefixCommand(normalized, "effort", prefix)) {
      return "effort";
    }
    if (matchesPrefixCommand(normalized, "profile", prefix)) {
      return "profile";
    }
  }

  for (const prefix of COMMAND_PREFIXES) {
    if (normalized.startsWith(`${prefix} `) || normalized === prefix) {
      return "unknown_command";
    }
  }
  if (text.trim()) {
    return "message";
  }

  return "";
}

function matchesExactCommand(text, suffixes, prefix) {
  return suffixes.some((suffix) => {
    // 通用前缀 "/" 直接拼接（/approve），带名前缀需要空格（/codex approve）
    const full = prefix === "/" ? `${prefix}${suffix}` : `${prefix} ${suffix}`;
    return text === full;
  });
}

function matchesPrefixCommand(text, command, prefix) {
  const full = prefix === "/" ? `${prefix}${command} ` : `${prefix} ${command} `;
  return text.startsWith(full);
}

function extractCardChatId(data) {
  return normalizeIdentifier(
    data?.context?.open_chat_id
    || data?.context?.chat_id
    || data?.message?.chat_id
    || data?.chat_id
    || data?.open_chat_id
    || data?.event?.message?.chat_id
  );
}

function extractCardSelectedValue(action, value) {
  if (typeof action?.option?.value === "string" && action.option.value.trim()) {
    return action.option.value.trim();
  }
  if (typeof action?.option === "string" && action.option.trim()) {
    return action.option.trim();
  }
  return typeof value?.selectedValue === "string" ? value.selectedValue.trim() : "";
}

function normalizeIdentifier(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function extractCardOperatorSenderId(data) {
  return normalizeIdentifier(data?.operator?.open_id || data?.operator?.user_id);
}

function extractCardOperatorSenderIds(data) {
  const openId = normalizeIdentifier(data?.operator?.open_id);
  const userId = normalizeIdentifier(data?.operator?.user_id);
  const ids = [];
  if (openId) ids.push(openId);
  if (userId && userId !== openId) ids.push(userId);
  return ids;
}

function normalizeNumber(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

module.exports = {
  extractCardAction,
  extractCardChatId,
  extractCardOperatorSenderId,
  extractCardOperatorSenderIds,
  mapCodexMessageToImEvent,
  normalizeCardActionContext,
  extractCardChatType,
  normalizeFeishuTextEvent,
  parseCommand,
};
