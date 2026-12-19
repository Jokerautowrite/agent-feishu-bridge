const fs = require("fs");
const path = require("path");
const os = require("os");

const DEFAULT_MAX_HISTORY = 40;
const DEFAULT_CONTEXT_ITEMS = 6;
const DEFAULT_MAX_ITEM_CHARS = 240;
const COMPACT_LINE_THRESHOLD = 160;
const MAX_SEEN_IDS = 512;

const SECRET_RE = /(?:bearer\s+|(?:sk|ghp|gho|ghu|ghs|ghr|xox[baprs])[-_][A-Za-z0-9_-]{12,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY)/i;
const seenMessageIdsByFile = new Map();

function sanitizeText(text, maxChars = DEFAULT_MAX_ITEM_CHARS) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (SECRET_RE.test(clean)) return "[已脱敏敏感片段]";
  return clean.length > maxChars ? `${clean.slice(0, maxChars)}…` : clean;
}

function getContextFilePath(config, chatId) {
  const dir = String(config?.teamGroupContextDir || "").trim()
    || path.join(os.homedir(), ".local/state/agent-bridge/team-groups");
  const safeChat = String(chatId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  return path.join(dir, `${safeChat || "default"}.jsonl`);
}

function isTeamGroup(config, chatId) {
  const list = Array.isArray(config?.teamGroupChats) ? config.teamGroupChats : [];
  return Boolean(chatId && list.includes(chatId));
}

function isExternalGroup(config, chatId, chatType = "group") {
  if (chatType !== "group" || !chatId) {
    return false;
  }
  return !isTeamGroup(config, chatId);
}

function readRecentEntries(config, chatId, maxItems = DEFAULT_MAX_HISTORY) {
  const file = getContextFilePath(config, chatId);
  try {
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    const out = [];
    for (const line of lines.slice(-maxItems)) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object") out.push(parsed);
      } catch {
        // Ignore malformed historical line.
      }
    }
    return out;
  } catch {
    return [];
  }
}

function getSeenSet(file) {
  let set = seenMessageIdsByFile.get(file);
  if (!set) {
    set = new Set();
    seenMessageIdsByFile.set(file, set);
  }
  return set;
}

function rememberSeenId(file, messageId) {
  if (!messageId) return;
  const set = getSeenSet(file);
  set.add(messageId);
  while (set.size > MAX_SEEN_IDS) {
    const oldest = set.values().next().value;
    if (!oldest) break;
    set.delete(oldest);
  }
}

function maybeCompactContextFile(file) {
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  const lines = raw.split("\n").filter(Boolean);
  if (lines.length <= COMPACT_LINE_THRESHOLD) {
    return;
  }
  const kept = lines.slice(-DEFAULT_MAX_HISTORY);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${kept.join("\n")}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function recordTeamMessage(config, {
  chatId,
  messageId = "",
  senderType = "user",
  senderId = "",
  senderLabel = "",
  text = "",
  hop = 0,
}) {
  if (!isTeamGroup(config, chatId)) return;
  const cleaned = sanitizeText(text);
  if (!cleaned) return;
  const file = getContextFilePath(config, chatId);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (messageId) {
      const seen = getSeenSet(file);
      if (seen.has(messageId)) {
        return;
      }
      const existing = readRecentEntries(config, chatId, DEFAULT_MAX_HISTORY);
      if (existing.some((item) => item.messageId === messageId)) {
        rememberSeenId(file, messageId);
        return;
      }
    }
    const entry = {
      ts: new Date().toISOString(),
      messageId: String(messageId || ""),
      senderType: (senderType === "app" || senderType === "bot") ? "app" : "user",
      senderId: String(senderId || "").slice(0, 64),
      senderLabel: String(senderLabel || (senderType === "app" ? "bot" : "owner")).slice(0, 32),
      hop: Math.max(0, Number(hop) || 0),
      text: cleaned,
    };
    const line = `${JSON.stringify(entry)}\n`;
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND, 0o600);
    try {
      fs.writeSync(fd, line, null, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    if (messageId) {
      rememberSeenId(file, messageId);
    }
    maybeCompactContextFile(file);
  } catch (err) {
    console.warn(`[codex-im] team-group context write failed: ${err.message}`);
  }
}

function getCurrentBotHop(config, chatId) {
  const entries = readRecentEntries(config, chatId, 12);
  let hops = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].senderType === "user") break;
    hops += 1;
  }
  return hops;
}

function buildTeamContextPrefix(config, chatId, currentMessageId = "", maxItems = DEFAULT_CONTEXT_ITEMS) {
  if (!isTeamGroup(config, chatId)) return "";
  const entries = readRecentEntries(config, chatId, DEFAULT_MAX_HISTORY)
    .filter((item) => !currentMessageId || item.messageId !== currentMessageId)
    .slice(-maxItems);
  if (!entries.length) return "";
  const lines = entries.map((item) => {
    const who = item.senderType === "app" ? `[机器人:${item.senderLabel}]` : "[老爸]";
    return `- ${who} ${item.text}`;
  });
  return `[群聊全局上下文（仅作背景参考，勿重复回复历史消息）]\n${lines.join("\n")}\n\n`;
}

module.exports = {
  isTeamGroup,
  isExternalGroup,
  recordTeamMessage,
  readRecentEntries,
  getCurrentBotHop,
  buildTeamContextPrefix,
  getContextFilePath,
  sanitizeText,
};
