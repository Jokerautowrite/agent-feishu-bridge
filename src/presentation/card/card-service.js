const crypto = require("crypto");
const path = require("path");
const cardFlow = require("../../domain/interaction/card-flow");
const { compactPrivateCard, progressView } = require("../../domain/interaction/task-progress");
const codexMessageUtils = require("../../infra/codex/message-utils");
const messageNormalizers = require("../message/normalizers");
const reactionRepo = require("../../infra/feishu/reaction-repo");
const {
  formatCardKitAssistantMarkdown,
  sanitizeAssistantMarkdown,
  splitAssistantReplyForDisplay,
} = require("../../shared/assistant-markdown");
const { formatFailureText } = require("../../shared/error-text");
const { splitOutputForCollapsedDisplay } = require("../../shared/output-collapse");
const {
  buildApprovalCard,
  buildApprovalResolvedCard,
  buildAssistantReplyCard,
  buildCardResponse,
  buildCardToast,
  buildInfoCard,
  mergeReplyText,
  resolveAgentMeta,
} = require("./builders");
const {
  STREAMING_CONFIG,
  buildCardKitHeader,
  buildHeaderTags,
} = require("./card-polish");
const { splitMarkdownWithNativeTables } = require("./markdown-table");

const CARDKIT_STREAMING_ELEMENT_ID = "streaming_content";
const CARDKIT_REASONING_ELEMENT_ID = "reasoning_md";
const EXPORT_CACHE_MAX_ENTRIES = 64;
const CARDKIT_STREAMING_MAX_AGE_MS = 7.5 * 60 * 1000;
const CARDKIT_BODY_MAX_BYTES = 16 * 1024;
const CARD_ACTION_DEDUPE_WINDOW_MS = 2000;
const cardActionLastSeen = new Map();

function isDuplicateCardAction(action, normalized) {
  const key = [
    normalized?.chatId || "",
    normalized?.threadKey || "",
    // 卡片 messageId 参与去重键：不同卡片（如刚发出的面板）在 2s 内点击
    // 不应互相吞掉；同一张卡片的重复回调仍会被正常拦截。
    normalized?.messageId || "",
    action?.kind || "",
    action?.action || "",
    action?.selectedValue
      || action?.threadId
      || action?.workspaceRoot
      || action?.formValue?.project_name
      || action?.requestId
      || "",
  ].join("|");
  if (!key || key === "|||" || key === "||||") {
    return false;
  }
  const now = Date.now();
  const last = cardActionLastSeen.get(key) || 0;
  if (now - last < CARD_ACTION_DEDUPE_WINDOW_MS) {
    return true;
  }
  cardActionLastSeen.set(key, now);
  if (cardActionLastSeen.size > 500) {
    for (const [seenKey, seenAt] of cardActionLastSeen) {
      if (now - seenAt > 10 * 1000) {
        cardActionLastSeen.delete(seenKey);
      }
    }
  }
  return false;
}

// 按 UTF-8 字节拆分，保留原文和空白，避免切开多字节字符。
function splitUtf8(text, limit, nextLimit = limit) {
  if (Buffer.byteLength(text) <= limit) return [text];
  const bytes = Buffer.from(text);
  const chunks = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + limit, bytes.length);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    chunks.push(bytes.toString("utf8", start, end));
    start = end;
    limit = nextLimit;
  }
  return chunks;
}

function processPanelBudget(answer) {
  // 为正文、按钮和页脚预留空间。正文继续增长时同步切换主卡预算。
  return Buffer.byteLength(answer) > 8 * 1024 ? 6 * 1024 : 14 * 1024;
}

function utf8Tail(text, budget) {
  const bytes = Buffer.from(text);
  let start = Math.max(0, bytes.length - budget);
  while ((bytes[start] & 0xc0) === 0x80) start++;
  return bytes.toString("utf8", start);
}

// The live panel is a sliding window. Keep the underlying trace for the
// collapsed final panel; only answer text may generate more messages.
const STREAMING_REASONING_VISUAL_COLS = 64;
const STREAMING_MODIFIER_RE = /\p{M}|\u200D|\uFE0E|\uFE0F/u;

function charDisplayWidth(ch) {
  if (!ch) return 0;
  if (STREAMING_MODIFIER_RE.test(ch)) return 0;
  const cp = ch.codePointAt(0);
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return 0;
  if (
    cp >= 0x1100 && (
      cp <= 0x115f || cp === 0x2329 || cp === 0x232a
      || (cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f)
      || (cp >= 0x3250 && cp <= 0x4dbf)
      || (cp >= 0x4e00 && cp <= 0xa4c6)
      || (cp >= 0xa960 && cp <= 0xa97c)
      || (cp >= 0xac00 && cp <= 0xd7a3)
      || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0xfe10 && cp <= 0xfe19)
      || (cp >= 0xfe30 && cp <= 0xfe6b)
      || (cp >= 0xff01 && cp <= 0xff60)
      || (cp >= 0xffe0 && cp <= 0xffe6)
      || (cp >= 0x1f300 && cp <= 0x1faff)
      || (cp >= 0x20000 && cp <= 0x3fffd)
    )
  ) return 2;
  return 1;
}

function lineDisplayCols(line) {
  let cols = 0;
  for (const ch of String(line || "")) cols += charDisplayWidth(ch);
  return cols;
}

function lineVisualRows(line, visualCols = STREAMING_REASONING_VISUAL_COLS) {
  if (!line) return 1;
  return Math.max(1, Math.ceil(lineDisplayCols(line) / visualCols));
}

function takeTailByCols(line, maxCols) {
  const chars = Array.from(String(line || ""));
  let cols = 0;
  let start = chars.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const w = charDisplayWidth(chars[i]);
    if (cols + w > maxCols && start < chars.length) break;
    cols += w;
    start = i;
  }
  while (start < chars.length && STREAMING_MODIFIER_RE.test(chars[start])) start += 1;
  return chars.slice(start).join("");
}

function normalizeStreamingReasoningText(text) {
  const cleaned = String(text || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => !/^\s*(?:```|~~~)/.test(line))
    .map((line) => line.replace(/^\s*#{1,6}\s+(.+?)\s*#*\s*$/, "**$1**"))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "");
  return cleaned;
}

function fixDanglingTopInlineMarkers(lines) {
  if (!lines.length) return lines;
  let top = lines[0];
  const full = lines.join("\n");
  if (((full.match(/\*\*/g) || []).length % 2) === 1 && top.includes("**")) {
    top = top.replace("**", "");
  }
  const fullAfterBold = [top, ...lines.slice(1)].join("\n");
  if (((fullAfterBold.match(/`/g) || []).length % 2) === 1 && top.includes("`")) {
    top = top.replace("`", "");
  }
  return [top, ...lines.slice(1)];
}

function sliceFixedVisualTail(text, { maxLines = 12, visualCols = STREAMING_REASONING_VISUAL_COLS, maxChars = 1200 } = {}) {
  const normalized = normalizeStreamingReasoningText(text);
  if (!normalized) return "";
  const lines = normalized.split("\n");
  const totalRows = lines.reduce((sum, line) => sum + lineVisualRows(line, visualCols), 0);
  let result;
  if (totalRows <= maxLines) {
    result = normalized;
  } else {
    const kept = [];
    let usedRows = 0;
    let skippedAny = false;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      const rows = lineVisualRows(line, visualCols);
      if (usedRows + rows <= maxLines) {
        if (!line && usedRows + rows === maxLines) {
          skippedAny = true;
          continue;
        }
        let item = line;
        if (usedRows + rows === maxLines && (i > 0 || skippedAny)) {
          const budgetCols = rows * visualCols;
          if (lineDisplayCols("… " + item) <= budgetCols) {
            item = "… " + item;
          } else {
            item = "… " + takeTailByCols(item, Math.max(4, budgetCols - 2));
          }
        }
        kept.push(item);
        usedRows += rows;
        if (usedRows >= maxLines) break;
      } else {
        const remaining = maxLines - usedRows;
        if (remaining > 0) {
          const budgetCols = Math.max(4, remaining * visualCols - 2);
          let tail = takeTailByCols(line, budgetCols);
          const trimmed = tail.replace(/^ +/, "");
          if (trimmed && lineVisualRows("… " + trimmed, visualCols) === remaining) {
            tail = trimmed;
          }
          kept.push("… " + tail);
        }
        break;
      }
    }
    kept.reverse();
    result = fixDanglingTopInlineMarkers(kept).join("\n");
  }
  const chars = Array.from(result);
  if (chars.length > maxChars) {
    let start = Math.max(0, chars.length - Math.max(2, maxChars - 2));
    while (start < chars.length && STREAMING_MODIFIER_RE.test(chars[start])) start += 1;
    result = "… " + chars.slice(start).join("");
  }
  return result;
}

function processWindow(text, streaming, budget, runtime) {
  const raw = String(text || "");
  if (streaming) {
    const maxChars = Number(runtime?.config?.reasoningStreamMaxChars) || 1200;
    const maxLines = Number(runtime?.config?.reasoningStreamMaxLines) || 12;
    return sliceFixedVisualTail(raw, { maxLines, maxChars });
  }
  const finalCap = Math.min(budget || 6144, Number(runtime?.config?.reasoningFinalMaxBytes) || 6144);
  if (Buffer.byteLength(raw) <= finalCap) return raw;
  const hint = "_（较早推理已自动省略，仅保留最近片段）_\n\n";
  const tailRaw = utf8Tail(raw, Math.max(512, finalCap - Buffer.byteLength(hint)));
  const nl = tailRaw.indexOf("\n");
  const cleanTail = nl > 0 && nl < 200 ? tailRaw.slice(nl + 1) : tailRaw;
  return hint + cleanTail.trimStart();
}

function resolveEntryChatType(runtime, entry) {
  return String(
    entry?.chatType
    || (typeof runtime?.resolveChatType === "function" ? runtime.resolveChatType(entry?.chatId) : "")
    || (typeof runtime?.getChatType === "function" ? runtime.getChatType(entry?.chatId) : "")
    || ""
  ).trim().toLowerCase();
}

function privateProcessDisplay(runtime, runKey, entry, display) {
  const chatType = resolveEntryChatType(runtime, entry);
  if (chatType === "group" && resolveGroupCardReasoningMode(runtime?.config) === "none") {
    return { preview: "", pages: [] };
  }
  const streaming = entry.state === "streaming";
  const trace = runtime.reasoningTraceByRunKey?.get(runKey);
  if (!trace?.length && !display.notes?.trim()) return { preview: "", pages: [] };
  const text = formatThinkingText({
    reasoningTrace: streaming ? trace?.slice(-32) : trace,
    assistantNotes: display.notes,
    state: entry.state,
  });
  const budget = processPanelBudget(display.answer);
  return { preview: processWindow(text, streaming, budget, runtime), pages: [] };
}


/**
 * 长消息分片：把超长正文按段落切成多块（每块 <= maxBytes），
 * 尽量在段落边界切分，避免拆散代码块。
 */
function splitLongText(text, maxBytes) {
  const normalized = String(text || "").trim();
  if (!normalized) {
    return [];
  }
  if (Buffer.byteLength(normalized, "utf8") <= maxBytes) {
    return [normalized];
  }

  // 优先按段落（\n\n）切；段落过长时再按行兜底
  const paragraphs = normalized.split(/\n{2,}/);
  const chunks = [];
  let current = "";

  const flush = () => {
    if (!current.trim()) return;
    chunks.push(current.trim());
    current = "";
  };

  for (const paragraph of paragraphs) {
    if (!paragraph.trim()) continue;
    const candidate = current ? `${current}\n\n${paragraph}` : paragraph;
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      current = candidate;
      continue;
    }
    flush();
    if (Buffer.byteLength(paragraph, "utf8") <= maxBytes) {
      current = paragraph;
      continue;
    }
    // 单个段落超长：按行拆
    const lines = paragraph.split("\n");
    let lineChunk = "";
    for (const line of lines) {
      const next = lineChunk ? `${lineChunk}\n${line}` : line;
      if (Buffer.byteLength(next, "utf8") <= maxBytes) {
        lineChunk = next;
      } else {
        if (lineChunk) chunks.push(lineChunk.trim());
        lineChunk = line;
      }
    }
    if (lineChunk) chunks.push(lineChunk.trim());
    lineChunk = "";
  }
  flush();
  return (chunks.length ? chunks : [normalized]).flatMap((chunk) => splitUtf8(chunk, maxBytes));
}

/**
 * 飞书回复卡片外观参数（改这里即可换肤，无需动其他代码）
 *
 * 所有颜色均支持 light_mode（浅色主题）与 dark_mode（深色主题）两套值，
 * 格式为 rgba(r,g,b,a)，a 为透明度（0~1）。
 *
 * | 参数名 | 作用 | 阈值逻辑 |
 * | --- | --- | --- |
 * | cus-progress-green | 进度条实心格颜色（低占用） | 上下文 <70% |
 * | cus-progress-yellow | 进度条实心格颜色（中占用） | 上下文 70%~89% |
 * | cus-progress-red | 进度条实心格颜色（高占用） | 上下文 >=90% |
 * | cus-line-green | 底部分割线颜色（低占用） | 上下文 <70%，与进度条同逻辑 |
 * | cus-line-yellow | 底部分割线颜色（中占用） | 上下文 70%~89% |
 * | cus-line-red | 底部分割线颜色（高占用） | 上下文 >=90% |
 * | cus-panel-green | 🛠️ 执行耗时面板 描边+标题色 | 固定 |
 * | cus-panel-blue | 💭 推理过程面板 描边+标题色 | 固定 |
 * | cus-panel-purple | 📄 输出结果面板 描边+标题色 | 固定 |
 * | cus-body-bg | 正文区淡底色（column_set background_style） | 固定 |
 * | cus-foot-grey | footer 模型/强度/耗时 灰字 | 固定 |
 *
 * 其他可调参数：
 * - 进度条格数：buildNativeProgressBarText(pct, cells=7) 的 cells
 * - 上下文阈值：buildNativeProgressBarText 内 safePct >= 90 / >= 70
 * - header 状态色：buildCardKitHeaderTemplate（streaming=indigo / completed=green / failed=red）
 * - 工具面板行数上限：formatToolTraceText 内 clipLines(..., 2)
 * - 正文段落间距：src/shared/assistant-markdown.js 内 \n{4,} 归并规则
 */
const CARDKIT_CUSTOM_COLORS = {
  "cus-body-bg": {
    light_mode: "rgba(64,120,255,0.10)",
    dark_mode: "rgba(64,120,255,0.12)",
  },
  "cus-line-green": {
    light_mode: "rgba(52,199,89,1)",
    dark_mode: "rgba(52,199,89,1)",
  },
  "cus-line-yellow": {
    light_mode: "rgba(245,217,10,1)",
    dark_mode: "rgba(245,217,10,1)",
  },
  "cus-line-red": {
    light_mode: "rgba(255,69,58,1)",
    dark_mode: "rgba(255,69,58,1)",
  },
  "cus-panel-green": {
    light_mode: "rgba(52,199,89,1)",
    dark_mode: "rgba(52,199,89,1)",
  },
  "cus-panel-blue": {
    light_mode: "rgba(84,140,255,1)",
    dark_mode: "rgba(84,140,255,1)",
  },
  "cus-panel-purple": {
    light_mode: "rgba(123,97,255,1)",
    dark_mode: "rgba(164,143,255,1)",
  },
  "cus-foot-grey": {
    light_mode: "rgba(31,35,41,0.85)",
    dark_mode: "rgba(255,255,255,0.85)",
  },
  "cus-progress-green": {
    light_mode: "rgba(52,199,89,1)",
    dark_mode: "rgba(52,199,89,1)",
  },
  "cus-progress-yellow": {
    light_mode: "rgba(245,217,10,1)",
    dark_mode: "rgba(245,217,10,1)",
  },
  "cus-progress-red": {
    light_mode: "rgba(255,69,58,1)",
    dark_mode: "rgba(255,69,58,1)",
  },
};

async function sendInfoCardMessage(runtime, { chatId, text, replyToMessageId = "", replyInThread = false, kind = "info" }) {
  if (!chatId || !text) {
    return null;
  }

  return sendInteractiveCard(runtime, {
    chatId,
    replyToMessageId,
    replyInThread,
    card: buildInfoCard(text, { kind }),
  });
}

async function sendFeedbackByContext(runtime, normalized, { text, kind = "info", replyToMessageId = "" } = {}) {
  if (!normalized?.chatId || !text) {
    return null;
  }
  return sendInfoCardMessage(runtime, {
    chatId: normalized.chatId,
    replyToMessageId: replyToMessageId || normalized.messageId || "",
    text,
    kind,
  });
}

async function sendInteractiveApprovalCard(runtime, { chatId, approval, replyToMessageId = "", replyInThread = false }) {
  if (!chatId || !approval) {
    return null;
  }

  return sendInteractiveCard(runtime, {
    chatId,
    replyToMessageId,
    replyInThread,
    card: buildApprovalCard(approval, runtime?.backend || process.env.AGENT_BRIDGE_BACKEND || ""),
  });
}

async function updateInteractiveCard(runtime, { messageId, approval }) {
  if (!messageId || !approval) {
    return null;
  }
  return patchInteractiveCard(runtime, {
    messageId,
    card: buildApprovalResolvedCard(approval, runtime?.backend || process.env.AGENT_BRIDGE_BACKEND || ""),
  });
}

async function sendInteractiveCard(runtime, { chatId, card, replyToMessageId = "", replyInThread = false }) {
  if (!chatId || !card) {
    return null;
  }
  return runtime.requireFeishuAdapter().sendInteractiveCard({
    chatId,
    card,
    replyToMessageId,
    replyInThread,
  });
}

async function patchInteractiveCard(runtime, { messageId, card }) {
  if (!messageId || !card) {
    return null;
  }
  return runtime.requireFeishuAdapter().patchInteractiveCard({ messageId, card });
}

async function handleCardAction(runtime, data) {
  const action = messageNormalizers.extractCardAction(data);
  const senderAllowlist = Array.isArray(runtime.config?.cardActionSenderAllowlist)
    ? runtime.config.cardActionSenderAllowlist
    : [];
  const operatorSenderIds = messageNormalizers.extractCardOperatorSenderIds
    ? messageNormalizers.extractCardOperatorSenderIds(data)
    : [];
  const chatId = messageNormalizers.extractCardChatId
    ? messageNormalizers.extractCardChatId(data)
    : "";
  const callbackChatType = messageNormalizers.extractCardChatType?.(data) || "";
  const chatType = callbackChatType || (typeof runtime.resolveChatType === "function"
    ? runtime.resolveChatType(chatId)
    : "");
  if (chatId && chatType && typeof runtime.setChatType === "function") {
    runtime.setChatType(chatId, chatType);
  }
  const isAllowedOperator = isAllowedCardOperator(
    runtime,
    operatorSenderIds,
    senderAllowlist,
    chatType,
    chatId
  );
  console.log(
    `[codex-im] card callback kind=${action?.kind || "-"} action=${action?.action || "-"} `
    + `thread=${action?.threadId || "-"} request=${action?.requestId || "-"} selected=${action?.selectedValue || "-"}`
  );
  if (!action) {
    runCardActionTask(runtime, sendCardActionFeedback(runtime, data, "无法识别卡片操作。", "error"));
    return buildCardResponse({});
  }

  if (action.kind === "interaction") {
    if (!isAllowedOperator || chatType !== "p2p") return buildCardResponse({ toast: "无权处理这张卡片" });
    const toast = await cardFlow.submit(runtime, action, {
      chatId, senderIds: operatorSenderIds, messageId: data?.context?.open_message_id,
    });
    return buildCardResponse({ toast });
  }
  if (action.kind === "approval") {
    if (!isAllowedOperator) {
      console.warn("[codex-im] card approval rejected by sender allowlist", {
        operatorIds: operatorSenderIds,
      });
      // 群聊里非管理员点审批按钮 → 静默忽略。
      // chatType 未知（解析不出群聊上下文，如外部群）也保守静默，防止群里刷提示。
      if (chatType === "group" || !chatType) {
        return buildCardResponse({});
      }
      runCardActionTask(runtime, sendCardActionFeedback(runtime, data, "你没有审批该请求的权限。", "error"));
      return buildCardResponse({});
    }
    runCardActionTask(runtime, runtime.handleApprovalCardActionAsync(action, data));
    return buildCardResponse({});
  }

  const normalized = messageNormalizers.normalizeCardActionContext(data, runtime.config);
  if (!normalized) {
    runCardActionTask(runtime, sendCardActionFeedback(runtime, data, "无法解析当前卡片上下文。", "error"));
    return buildCardResponse({});
  }

  if (!isAllowedOperator) {
    console.warn("[codex-im] card action rejected by sender allowlist", {
      operatorIds: operatorSenderIds,
      actionKind: action.kind,
      actionName: action.action || "",
    });
    // 群聊里非管理员点卡片按钮 → 静默忽略（不回复任何提示，防止刷屏）。
    // chatType 未知（解析不出群聊上下文，如外部群）也保守静默。
    if (chatType === "group" || !chatType) {
      return buildCardResponse({});
    }
    runCardActionTask(
      runtime,
      sendCardActionFeedbackByContext(runtime, normalized, "你没有操作该卡片的权限。", "error")
    );
    return buildCardResponse({});
  }

  if (isDuplicateCardAction(action, normalized)) {
    // 群聊里重复点击 → 静默忽略
    if (chatType === "group") {
      return buildCardResponse({});
    }
    runCardActionTask(
      runtime,
      sendCardActionFeedbackByContext(runtime, normalized, "操作已处理，请勿重复点击。", "info")
    );
    return buildCardResponse({});
  }

  try {
    const handled = runtime.dispatchCardAction(action, normalized);
    if (handled) {
      return handled;
    }
  } catch (error) {
    runCardActionTask(
      runtime,
      sendCardActionFeedbackByContext(runtime, normalized, formatFailureText("处理失败", error), "error")
    );
    return buildCardResponse({});
  }

  runCardActionTask(runtime, sendCardActionFeedbackByContext(runtime, normalized, "未支持的卡片操作。", "error"));
  return buildCardResponse({});
}

function isAllowedCardOperator(runtime, operatorSenderIds, senderAllowlist, chatType, chatId) {
  const [openId = "", userId = ""] = operatorSenderIds;
  const configuredAdminIds = [
    ...(Array.isArray(runtime?.config?.adminOpenIds) ? runtime.config.adminOpenIds : []),
    ...(Array.isArray(runtime?.config?.superAdminOpenIds) ? runtime.config.superAdminOpenIds : []),
  ];
  if (!Array.isArray(senderAllowlist) || senderAllowlist.length === 0) {
    if (chatType === "p2p") {
      if (runtime?.config?.privateAdminOnly) {
        return operatorSenderIds.some((id) => id && configuredAdminIds.includes(id));
      }
      return Boolean(openId || userId);
    }
    if (chatType !== "group") {
      // Card callbacks may omit chat type. An explicitly configured admin is
      // still safe to authorize; ordinary unknown-context senders fail closed.
      return operatorSenderIds.some((id) => id && configuredAdminIds.includes(id));
    }
    return operatorSenderIds.some((id) => id && (
      configuredAdminIds.includes(id)
      || Boolean(runtime?.groupAdmins?.isAdmin?.(chatId, id))
    ));
  }
  // 私聊：优先校验 user_id；当飞书回调仅下发同应用固定的 open_id（无 user_id）时，允许 open_id 命中白名单。
  if (chatType === "p2p") {
    if (userId) {
      return senderAllowlist.includes(userId);
    }
    return Boolean(openId && senderAllowlist.includes(openId));
  }
  // 群聊：user_id 或 open_id 任一命中即可。
  if (chatType === "group") {
    return operatorSenderIds.some((id) => id && senderAllowlist.includes(id));
  }
  // 显式白名单已配置时，未知会话类型仍可凭精确身份命中。
  return operatorSenderIds.some((id) => id && senderAllowlist.includes(id));
}

function queueCardActionWithFeedback(runtime, normalized, feedbackText, task, { startImmediately = false } = {}) {
  runCardActionTask(runtime, (async () => {
    try {
      await task();
    } catch (error) {
      console.error(`[codex-im] async card action failed: ${error.message}`);
      await sendCardActionFeedbackByContext(
        runtime,
        normalized,
        formatCardActionFailureText(error),
        "error"
      );
    }
  })());
  return buildCardToast(feedbackText);
}

function formatCardActionFailureText(error) {
  if (isMacFilePermissionError(error)) {
    const nodePath = process.execPath || "/opt/homebrew/bin/node";
    return [
      "需要 macOS 完整磁盘访问权限。",
      "",
      "Agent Bridge 飞书桥需要读取本地项目文件，但被系统拦住了：",
      `\`${error.message}\``,
      "",
      "请在“系统设置 -> 隐私与安全性 -> 完整磁盘访问权限”里允许：",
      "- `/opt/homebrew/bin/node`",
      `- \`${nodePath}\``,
      "",
      "授权后重启 codex-im 进程。",
    ].join("\n");
  }
  return formatFailureText("处理失败", error);
}

function isMacFilePermissionError(error) {
  const code = String(error?.code || "");
  const message = String(error?.message || "");
  return (
    code === "EPERM"
    || code === "EACCES"
    || /operation not permitted/i.test(message)
  );
}

function runCardActionTask(runtime, taskPromise) {
  Promise.resolve(taskPromise).catch((error) => {
    console.error(`[codex-im] async card action failed: ${error.message}`);
  });
}

async function sendCardActionFeedbackByContext(runtime, normalized, text, kind = "info") {
  await sendFeedbackByContext(runtime, normalized, { text, kind });
}

async function sendCardActionFeedback(runtime, data, text, kind = "info") {
  const normalized = messageNormalizers.normalizeCardActionContext(data, runtime.config);
  if (!normalized) {
    return;
  }
  await sendCardActionFeedbackByContext(runtime, normalized, text, kind);
}

async function upsertAssistantReplyCard(
  runtime,
  { threadId, turnId, chatId, text, state, mode = "delta", deferFlush = false, resetText = false }
) {
  if (!threadId || !chatId) {
    return;
  }

  const resolvedTurnId = turnId
    || runtime.activeTurnIdByThreadId.get(threadId)
    || codexMessageUtils.extractTurnIdFromRunKey(runtime.currentRunKeyByThreadId.get(threadId) || "")
    || "";
  const preferredRunKey = codexMessageUtils.buildRunKey(threadId, resolvedTurnId);
  let runKey = preferredRunKey;
  let existing = runtime.replyCardByRunKey.get(runKey) || null;
  let reusedCurrentRunForTerminalState = false;

  if (!existing) {
    const currentRunKey = runtime.currentRunKeyByThreadId.get(threadId) || "";
    const currentEntry = runtime.replyCardByRunKey.get(currentRunKey) || null;
    const hasTerminalState = state === "completed" || state === "failed";
    const shouldReuseCurrent = !!(
      currentEntry
      && currentEntry.state !== "completed"
      && currentEntry.state !== "failed"
      && (
        !resolvedTurnId
        || !currentEntry.turnId
        || currentEntry.turnId === resolvedTurnId
        || hasTerminalState
      )
    );
    if (shouldReuseCurrent) {
      runKey = currentRunKey;
      existing = currentEntry;
      reusedCurrentRunForTerminalState = hasTerminalState
        && !!resolvedTurnId
        && !!currentEntry.turnId
        && currentEntry.turnId !== resolvedTurnId;
    }
  }

  if (!existing) {
    existing = {
      messageId: "",
      chatId,
      replyToMessageId: "",
      text: "",
      answerText: "",
      processText: "",
      state: "streaming",
      threadId,
      turnId: resolvedTurnId,
      compactCard: compactPrivateCard(runtime, { chatId }),
      model: resolveConfiguredReplyModel(runtime, threadId),
      effort: resolveConfiguredReplyEffort(runtime, threadId),
      startedAt: Date.now(),
      cardKitCardId: "",
      cardKitSequence: 0,
      cardKitGeneration: 0,
      cardKitLastStreamedText: "",
      cardKitLastStatusSignature: "",
      cardKitLastStructuralSignature: "",
      cardKitLastReasoningText: "",
      cardKitHasReasoningElement: false,
      fallbackUsed: false,
    };
  }

  // A late progress label may replace another label, never accumulated output.
  if (mode === "progress" && (isTerminalReply(existing) || (existing.answerText && !existing.showingProgress))) {
    return;
  }
  if (resetText && existing.showingProgress) {
    existing.text = "";
    existing.answerText = "";
  }
  if (typeof text === "string" && text.length > 0) {
    applyAssistantReplyText(existing, text, mode);
    existing.showingProgress = mode === "progress";
  }
  existing.chatId = chatId;
  existing.replyToMessageId = runtime.pendingChatContextByThreadId.get(threadId)?.messageId || existing.replyToMessageId || "";
  if (state) {
    const currentState = String(existing.state || "");
    const nextState = String(state || "");
    const currentIsTerminal = currentState === "completed" || currentState === "failed";
    const nextIsTerminal = nextState === "completed" || nextState === "failed";
    if (!(currentIsTerminal && !nextIsTerminal)) {
      existing.state = nextState;
    }
  }
  if (resolvedTurnId && !reusedCurrentRunForTerminalState) {
    existing.turnId = resolvedTurnId;
  }
  if (!existing.model) {
    existing.model = resolveConfiguredReplyModel(runtime, threadId);
  }
  if (!existing.effort) {
    existing.effort = resolveConfiguredReplyEffort(runtime, threadId);
  }

  runtime.setReplyCardEntry(runKey, existing);
  runtime.setCurrentRunKeyForThread(threadId, runKey);

  if (deferFlush && existing.state !== "completed" && existing.state !== "failed") {
    return;
  }

  const shouldFlushImmediately = existing.state === "completed"
    || existing.state === "failed"
    || (!existing.messageId && typeof existing.text === "string" && existing.text.trim());
  return scheduleReplyCardFlush(runtime, runKey, { immediate: shouldFlushImmediately });
}

function applyAssistantReplyText(entry, text, mode = "delta") {
  const incoming = typeof text === "string" ? text : "";
  if (!incoming) {
    return;
  }
  if (mode === "append_delta") {
    entry.text = (entry.text || "") + incoming;
    entry.answerText = (entry.answerText || "") + incoming;
    return;
  }
  if (mode === "completed_snapshot") {
    applyCompletedAssistantSnapshot(entry, incoming);
    return;
  }
  if (mode === "progress") {
    // 工作步骤进度：替换语义（每次显示当前步骤，不累积成流水账）。
    entry.text = incoming;
    entry.answerText = incoming;
    return;
  }
  entry.text = mergeReplyText(entry.text, incoming);
  entry.answerText = mergeReplyText(entry.answerText || "", incoming);
}

function applyCompletedAssistantSnapshot(entry, text) {
  const completedText = sanitizeAssistantMarkdown(text, { preserveHeadings: true });
  if (!completedText) {
    return;
  }

  const accumulated = sanitizeAssistantMarkdown(entry.answerText || entry.text || "", { preserveHeadings: true });
  const processPrefix = extractProcessPrefixFromCompletedSnapshot(accumulated, completedText);
  if (processPrefix) {
    entry.processText = mergeProcessText(entry.processText, processPrefix);
  }

  // The completed snapshot is the authoritative final text. Never let a short
  // partial snapshot overwrite a longer body, but avoid merging: delta text and
  // snapshot can differ in whitespace/punctuation, and a naive concat would
  // duplicate the answer.
  const rawCompleted = String(text || "").replace(/<\/?think>/gi, "").trim();
  if (processPrefix || !accumulated || completedText.length >= accumulated.length) {
    entry.answerText = completedText;
    entry.text = completedText;
    if (rawCompleted.length >= String(entry.rawFinalText || "").length) {
      entry.rawFinalText = rawCompleted;
    }
  }
}

function extractProcessPrefixFromCompletedSnapshot(accumulated, completedText) {
  const normalizedAccumulated = String(accumulated || "").trim();
  const normalizedCompleted = String(completedText || "").trim();
  if (!normalizedAccumulated || !normalizedCompleted || normalizedAccumulated === normalizedCompleted) {
    return "";
  }

  // Only treat a prefix as "process" text when the completed snapshot starts
  // with an explicit conclusion marker. Reasoning models (deepseek) may emit
  // partial snapshots that end at a mid-sentence boundary; blindly stripping
  // "everything before the snapshot" used to swallow the real opening of the
  // answer.
  const conclusionMarker = /(?:^(?:已完成|结论是|先说结论|答案是|处理好了)[，,。；;：:\s])/;
  if (conclusionMarker.test(normalizedCompleted)) {
    const markerIndex = normalizedAccumulated.lastIndexOf(normalizedCompleted);
    if (markerIndex > 0) {
      return normalizedAccumulated.slice(0, markerIndex).trim();
    }
    if (normalizedAccumulated.endsWith(normalizedCompleted)) {
      return normalizedAccumulated.slice(0, normalizedAccumulated.length - normalizedCompleted.length).trim();
    }
  }
  return "";
}

function mergeProcessText(current, incoming) {
  const left = String(current || "").trim();
  const right = String(incoming || "").trim();
  if (!right) {
    return left;
  }
  if (!left) {
    return right;
  }
  if (left.includes(right)) {
    return left;
  }
  if (right.includes(left)) {
    return right;
  }
  return `${left}\n\n${right}`.trim();
}

async function scheduleReplyCardFlush(runtime, runKey, { immediate = false } = {}) {
  const entry = runtime.replyCardByRunKey.get(runKey);
  if (!entry) {
    return;
  }

  if (immediate) {
    clearReplyFlushTimer(runtime, runKey);
    return enqueueReplyCardFlush(runtime, runKey);
  }

  if (runtime.replyFlushTimersByRunKey.has(runKey)) {
    return;
  }

  const timer = setTimeout(() => {
    if (runtime.replyFlushTimersByRunKey.get(runKey) !== timer) return;
    runtime.replyFlushTimersByRunKey.delete(runKey);
    if (runtime.replyCardByRunKey.get(runKey) !== entry) return;
    enqueueReplyCardFlush(runtime, runKey).catch((error) => {
      console.error(`[codex-im] failed to flush reply card: ${error.message}`);
    });
  }, 300);
  runtime.replyFlushTimersByRunKey.set(runKey, timer);
}

function clearReplyFlushTimer(runtime, runKey) {
  const timer = runtime.replyFlushTimersByRunKey.get(runKey);
  if (!timer) {
    return;
  }
  clearTimeout(timer);
  runtime.replyFlushTimersByRunKey.delete(runKey);
}

async function flushReplyCard(runtime, runKey) {
  const entry = runtime.replyCardByRunKey.get(runKey);
  if (!entry) {
    return;
  }

  if (shouldUseCardKitReply(runtime, entry)) {
    let finish;
    try {
      finish = await flushCardKitReplyCard(runtime, runKey, entry);
    } catch (error) {
      if (runtime.replyCardByRunKey.get(runKey) !== entry) return;
      const openUntil = openCardKitCircuit(runtime, error);
      const cooldownText = openUntil > Date.now()
        ? `; CardKit paused for ${Math.ceil((openUntil - Date.now()) / 1000)}s`
        : "";
      console.error(
        `[codex-im] CardKit reply failed, falling back to legacy card${cooldownText}: ${error.message}`
      );
      entry.fallbackUsed = true;
      // Keep the receipt: legacy rendering must PATCH an already delivered
      // message, not POST a second reply for the same turn.
      runtime.setReplyCardEntry(runKey, entry);
    }
    // A failed continuation message is not a CardKit entity failure. Keep the
    // final card and its receipt so a retry can resume at the unsent chunk.
    if (!entry.fallbackUsed) return finish?.();
  }

  return flushLegacyReplyCard(runtime, runKey, entry);
}

function shouldUseCardKitReply(runtime, entry, now = Date.now()) {
  // The circuit only selects a transport for new messages.
  if (entry?.messageId) return Boolean(entry.cardKitCardId && !entry.fallbackUsed);
  return Boolean(
    runtime.config.feishuCardKitStreaming !== false
    && entry
    && !entry.fallbackUsed
    && Number(runtime.cardKitCircuitOpenUntil || 0) <= now
  );
}

function isCardKitStreamingTimeout(error) {
  return [error?.code, error?.response?.data?.code].some((code) => String(code) === "200850")
    || /\b200850\b/.test(String(error?.message || ""));
}

function openCardKitCircuit(runtime, error, now = Date.now()) {
  if (isCardKitStreamingTimeout(error)) return 0;
  const cooldownMs = Number(runtime?.config?.cardKitFailureCooldownMs || 0);
  runtime.cardKitCircuitLastReason = String(error?.message || "unknown CardKit error").slice(0, 240);
  runtime.cardKitCircuitOpenUntil = Number.isFinite(cooldownMs) && cooldownMs > 0
    ? now + cooldownMs
    : 0;
  return runtime.cardKitCircuitOpenUntil;
}

function isTerminalReply(entry) {
  return entry.state === "completed" || entry.state === "failed";
}

// A flush owns the current (run, card, generation). A disposed/rebound run or
// a replaced card must not be changed by a late acknowledgment or error.
function guardCardKitGeneration(runtime, runKey, entry) {
  const { cardKitCardId, cardKitGeneration } = entry;
  return () => runtime.replyCardByRunKey.get(runKey) === entry
    && entry.cardKitCardId === cardKitCardId
    && entry.cardKitGeneration === cardKitGeneration;
}

async function sendCardKitReply(runtime, runKey, entry, card) {
  const adapter = runtime.requireFeishuAdapter();
  const isCurrent = guardCardKitGeneration(runtime, runKey, entry);
  const createdAt = Date.now();
  let cardId;
  let response;
  try {
    cardId = await adapter.createCardEntity({ card });
    if (!isCurrent()) return;
    response = await adapter.sendCardByCardId({
      chatId: entry.chatId,
      cardId,
      replyToMessageId: entry.replyToMessageId,
    });
  } catch (error) {
    if (!isCurrent()) return;
    throw error;
  }
  if (!isCurrent()) return;
  const messageId = codexMessageUtils.extractCreatedMessageId(response);
  if (!messageId) throw new Error("Feishu CardKit send did not return message_id");

  entry.cardKitCardId = cardId;
  entry.cardKitSequence = 0;
  entry.cardKitCreatedAt = createdAt;
  entry.messageId = messageId;
  runtime.clearPendingReactionForThread(entry.threadId).catch((error) => {
    console.error(`[codex-im] failed to clear pending reaction after CardKit card: ${error.message}`);
  });
  return guardCardKitGeneration(runtime, runKey, entry);
}

async function flushCardKitReplyCard(runtime, runKey, entry) {
  const adapter = runtime.requireFeishuAdapter();
  if (!entry.cardKitStatic && entry.cardKitCardId && (
    isTerminalReply(entry) || Date.now() - entry.cardKitCreatedAt >= CARDKIT_STREAMING_MAX_AGE_MS
  )) {
    if (!(await endCardKitStreaming(runtime, runKey, entry))?.()) return;
  }
  if (!entry.cardKitCardId && isTerminalReply(entry)) entry.cardKitStatic = true;

  const isCurrent = guardCardKitGeneration(runtime, runKey, entry);
  const terminal = isTerminalReply(entry);
  const isStreamingCard = !entry.cardKitStatic && !terminal;
  const canPartialStream = typeof adapter.streamCardContent === "function";
  const useDualStream = isStreamingCard && canPartialStream;
  const display = buildAssistantDisplayContent(entry);
  const content = display.answer;
  const statusSignature = buildCardKitStatusSignature(runtime, runKey, entry);
  const structuralSignature = isStreamingCard
    ? buildCardKitStructuralSignature(runtime, runKey, entry, display)
    : statusSignature;
  const reasoningContent = isStreamingCard
    ? resolveStreamingReasoningContent(runtime, runKey, entry, display)
    : "";
  const fullUpdate = useDualStream
    ? structuralSignature !== entry.cardKitLastStructuralSignature
    : statusSignature !== entry.cardKitLastStatusSignature;
  const reasoningChanged = isStreamingCard && reasoningContent !== (entry.cardKitLastReasoningText || "");
  const contentChanged = content !== entry.cardKitLastStreamedText;
  let lastBuiltCard = null;
  const buildCard = () => {
    lastBuiltCard = terminal
      ? buildCardKitFinalCard(runtime, entry, display, runKey)
      : buildCardKitStreamingCard(runtime, runKey, entry, { content });
    return lastBuiltCard;
  };

  if (!entry.cardKitCardId) {
    const card = buildCard();
    if (!(await sendCardKitReply(runtime, runKey, entry, card))?.()) return;
    entry.cardKitHasReasoningElement = isStreamingCard
      && cardContainsElementId(card, CARDKIT_REASONING_ELEMENT_ID);
  } else if (
    fullUpdate
    || contentChanged
    || (reasoningChanged && entry.cardKitHasReasoningElement)
  ) {
    try {
      const cardId = entry.cardKitCardId;
      if (entry.cardKitStatic || fullUpdate || !canPartialStream) {
        const sequence = ++entry.cardKitSequence;
        const card = buildCard();
        await adapter.updateCardKitCard({ cardId, card, sequence });
        if (!isCurrent()) return;
        entry.cardKitHasReasoningElement = isStreamingCard
          && cardContainsElementId(lastBuiltCard, CARDKIT_REASONING_ELEMENT_ID);
      } else {
        if (reasoningChanged && entry.cardKitHasReasoningElement) {
          await adapter.streamCardContent({
            cardId,
            elementId: CARDKIT_REASONING_ELEMENT_ID,
            content: reasoningContent,
            sequence: ++entry.cardKitSequence,
          });
          if (!isCurrent()) return;
        }
        if (contentChanged) {
          await adapter.streamCardContent({
            cardId,
            elementId: CARDKIT_STREAMING_ELEMENT_ID,
            content,
            sequence: ++entry.cardKitSequence,
          });
          if (!isCurrent()) return;
        }
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (isCardKitStreamingTimeout(error) && !entry.cardKitStatic) {
        if (!(await endCardKitStreaming(runtime, runKey, entry))?.()) return;
        return flushCardKitReplyCard(runtime, runKey, entry);
      }
      if (!terminal || isCardKitStreamingTimeout(error)) throw error;
      // Retry the final snapshot once without optional layout components.
      // If this also fails, the outer fallback still owns the original message.
      await adapter.updateCardKitCard({
        cardId: entry.cardKitCardId,
        sequence: ++entry.cardKitSequence,
        card: {
          schema: "2.0",
          config: { streaming_mode: false, update_multi: true },
          body: { elements: [{ tag: "markdown", content }] },
        },
      });
      if (!isCurrent()) return;
    }
  }

  entry.cardKitLastStreamedText = content;
  entry.cardKitLastStatusSignature = statusSignature;
  entry.cardKitLastStructuralSignature = structuralSignature;
  entry.cardKitLastReasoningText = reasoningContent;
  if (!terminal) return;

  const ownsFinalCard = guardCardKitGeneration(runtime, runKey, entry);
  return () => finishReplyCard(runtime, runKey, entry, display, statusSignature, ownsFinalCard);
}

async function sendTextFallback(runtime, { chatId, text, replyToMessageId = "" }) {
  if (!chatId || !text) {
    return;
  }
  if (typeof runtime?.sendTextMessage === "function") {
    await runtime.sendTextMessage({ chatId, text, replyToMessageId });
    return;
  }
  if (typeof runtime?.requireFeishuAdapter !== "function") {
    throw new Error("no text fallback sender available");
  }
  const adapter = runtime.requireFeishuAdapter();
  if (typeof adapter?.sendTextMessage === "function") {
    await adapter.sendTextMessage({ chatId, text, replyToMessageId });
    return;
  }
  if (typeof adapter?.sendResourceMessage === "function") {
    await adapter.sendResourceMessage({
      chatId,
      replyToMessageId,
      msgType: "text",
      content: JSON.stringify({ text }),
    });
    return;
  }
  throw new Error("no text fallback sender available");
}

function hasTextFallbackSender(runtime) {
  if (typeof runtime?.sendTextMessage === "function") {
    return true;
  }
  if (typeof runtime?.requireFeishuAdapter !== "function") {
    return false;
  }
  try {
    const adapter = runtime.requireFeishuAdapter();
    return typeof adapter?.sendTextMessage === "function"
      || typeof adapter?.sendResourceMessage === "function";
  } catch {
    return false;
  }
}

async function sendLongAnswerFallback(runtime, entry, chunks, reasonLabel, fullAnswer = "") {
  if (!hasTextFallbackSender(runtime)) {
    console.warn(`[codex-im] long answer text fallback unavailable (${reasonLabel}): chat=${entry.chatId}`);
    return;
  }
  const replyToMessageId = entry.messageId || entry.replyToMessageId || "";
  if (!chunks.length) {
    try {
      await sendTextFallback(runtime, {
        chatId: entry.chatId,
        text: `（${reasonLabel}，完整内容已展示在上方卡片中。）`,
        replyToMessageId,
      });
    } catch (fallbackError) {
      console.warn(`[codex-im] long answer fallback notice failed: ${fallbackError.message}`);
    }
    return;
  }
  const joinedChunks = chunks.join("\n\n");
  // formatCardKitAssistantMarkdown 在 24KB 处会截断并附带提示，此时必须回退发送 fullAnswer，避免丢失 24KB 之后的尾部内容。
  const chunksClipped = Boolean(fullAnswer) && joinedChunks.includes("_内容过长，已截断显示。_");
  const fallbackSource = chunksClipped ? fullAnswer : joinedChunks;
  const fallbackLabel = chunksClipped ? "完整正文" : "续篇";
  const fallbackParts = splitLongText(fallbackSource, 12 * 1024);
  for (let i = 0; i < fallbackParts.length; i += 1) {
    const header = fallbackParts.length > 1
      ? `（${reasonLabel}，以下为${fallbackLabel} ${i + 1}/${fallbackParts.length}）\n\n`
      : `（${reasonLabel}，以下为${chunksClipped ? "完整正文" : "剩余内容"}）\n\n`;
    try {
      await sendTextFallback(runtime, {
        chatId: entry.chatId,
        text: `${header}${fallbackParts[i]}`,
        replyToMessageId,
      });
    } catch (fallbackError) {
      console.warn(
        `[codex-im] long answer text fallback failed (${i + 1}/${fallbackParts.length}): ${fallbackError.message}`
      );
    }
  }
}

async function finishReplyCard(runtime, runKey, entry, display, statusSignature, ownsFinalCard) {
  const chunks = display.chunks || [];
  const finalSnapshot = JSON.stringify(display);
  const canFinalize = () => {
    if (!ownsFinalCard()) return false;
    if (JSON.stringify(buildAssistantDisplayContent(entry)) === finalSnapshot
      && buildCardKitStatusSignature(runtime, runKey, entry) === statusSignature) return true;
    runtime.replyFlushQueuedByRunKey.add(runKey);
    return false;
  };
  if (!canFinalize()) return;
  // Zero continuation cards: whenever the answer is truncated (chunks.length > 0)
  // or exceeds the configured threshold, send one native .md file attachment.
  const fullAnswer = display.fullAnswer || [display.answer, ...chunks].filter(Boolean).join("\n\n");
  const threshold = Number(runtime?.config?.finalAnswerFileThresholdBytes) || CARDKIT_BODY_MAX_BYTES;
  const shouldSendAttachment = chunks.length > 0
    || (Boolean(fullAnswer) && Buffer.byteLength(fullAnswer, "utf8") > threshold);
  if (shouldSendAttachment && !entry.finalAnswerAttachmentSent) {
    if (typeof runtime.sendFileMessage === "function") {
      try {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        await runtime.sendFileMessage({
          chatId: entry.chatId,
          fileName: `reply-${stamp}.md`,
          fileBuffer: Buffer.from(fullAnswer, "utf8"),
          fileType: "stream",
          msgType: "file",
          replyToMessageId: entry.messageId || entry.replyToMessageId || "",
        });
        entry.finalAnswerAttachmentSent = true;
      } catch (error) {
        console.warn(`[codex-im] long answer .md attachment failed: ${error.message}`);
        await sendLongAnswerFallback(runtime, entry, chunks, ".md 附件发送失败", fullAnswer);
      }
    } else {
      console.warn(`[codex-im] long answer .md attachment skipped (sendFileMessage unavailable): chat=${entry.chatId}`);
      await sendLongAnswerFallback(runtime, entry, chunks, "未配置 .md 附件发送", fullAnswer);
    }
  }
  runtime.disposeReplyRunState(runKey, entry.threadId);
  return { providerReceipt: entry.messageId };
}

async function endCardKitStreaming(runtime, runKey, entry) {
  entry.cardKitGeneration += 1;
  entry.cardKitStatic = true;
  entry.cardKitLastStatusSignature = "";
  entry.cardKitLastStructuralSignature = "";
  entry.cardKitLastReasoningText = "";
  entry.cardKitHasReasoningElement = false;
  const isCurrent = guardCardKitGeneration(runtime, runKey, entry);
  try {
    await runtime.requireFeishuAdapter().setCardStreamingMode({
      cardId: entry.cardKitCardId,
      streamingMode: false,
      sequence: ++entry.cardKitSequence,
    });
  } catch (error) {
    if (!isCurrent()) return;
    // Some expired cards can still accept a full static update.
    if (!isCardKitStreamingTimeout(error)) throw error;
  }
  return isCurrent;
}

function buildCardKitStreamingCard(runtime, runKey, entry, options = {}) {
  const content = typeof options.content === "string" ? options.content : buildCardKitStreamingContent(entry);
  const elements = [
    ...buildCardKitStatusPanels(runtime, runKey, entry),
    buildCardKitBodyContainer(content, { elementId: entry.cardKitStatic ? "" : CARDKIT_STREAMING_ELEMENT_ID }),
  ];
  if (entry.state === "streaming") {
    elements.push(buildCardKitStopButton(entry));
  }
  elements.push(...buildCardKitFooter(runtime, entry));

  return {
    schema: "2.0",
    config: {
      streaming_mode: !entry.cardKitStatic,
      ...(!entry.cardKitStatic ? { streaming_config: STREAMING_CONFIG } : {}),
      wide_screen_mode: true,
      width_mode: "fill",
      update_multi: true,
      style: {
        color: CARDKIT_CUSTOM_COLORS,
      },
      summary: {
        content: buildCardKitSummary(content, entry.state),
      },
    },
    header: buildCardKitHeader({
      title: buildCardKitHeaderTitle(entry, runtime),
      subtitle: buildCardKitHeaderSubtitle(runtime, entry),
      template: buildCardKitHeaderTemplate(entry, runtime),
      tags: buildCardKitHeaderTags(runtime, entry),
    }),
    body: {
      elements,
    },
  };
}

function buildCardKitBodyContainer(content, options = {}) {
  const markdownElement = {
    tag: "markdown",
    content,
    text_align: "left",
    text_size: options.textSize || "normal_v2",
    margin: "0px 0px 0px 0px",
  };
  if (options.elementId) {
    markdownElement.element_id = options.elementId;
  }
  return {
    tag: "column_set",
    flex_mode: "none",
    background_style: "cus-body-bg",
    horizontal_spacing: "12px",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        elements: [markdownElement],
      },
    ],
  };
}

function buildCardKitFooterDivider(pct) {
  const safePct = Math.max(0, Math.min(100, Number(pct) || 0));
  const color = safePct >= 90
    ? "cus-line-red"
    : safePct >= 70
      ? "cus-line-yellow"
      : "cus-line-green";
  return {
    tag: "column_set",
    flex_mode: "none",
    background_style: color,
    horizontal_spacing: "0px",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        padding: "0px 0px 0px 0px",
        elements: [{ tag: "markdown", content: "", margin: "0px 0px 0px 0px" }],
      },
    ],
  };
}

function buildCardKitStopButton(entry) {
  return {
    tag: "column_set",
    flex_mode: "none",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        elements: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "🛑 停止" },
            type: "danger",
            value: {
              kind: "panel",
              action: "stop",
              threadId: entry.threadId || "",
              requestId: entry.turnId || "",
            },
          },
        ],
      },
    ],
  };
}

function buildCardKitFinalCard(runtime, entry, displayOverride, runKey = codexMessageUtils.buildRunKey(entry.threadId, entry.turnId)) {
  const display = displayOverride || buildAssistantDisplayContent(entry);
  const content = display.answer;
  const footerElements = buildCardKitFooter(runtime, entry);
  const elements = [
    ...buildCardKitStatusPanels(runtime, runKey, entry),
    ...buildCardKitOutputElements(runtime, content),
  ];

  let ctx = null;
  if (footerElements.length) {
    const contextText = formatContextText(runtime.latestTokenUsageByThreadId.get(entry.threadId));
    ctx = contextText ? parseContextPercent(contextText) : null;
    elements.push(buildCardKitFooterDivider(ctx?.pct));
    elements.push(...footerElements);
  }


  return {
    schema: "2.0",
    config: {
      streaming_mode: false,
      wide_screen_mode: true,
      width_mode: "fill",
      update_multi: true,
      style: {
        color: CARDKIT_CUSTOM_COLORS,
      },
      summary: {
        content: buildCardKitSummary(content, entry.state),
      },
    },
    header: buildCardKitHeader({
      title: buildCardKitHeaderTitle(entry, runtime),
      subtitle: buildCardKitHeaderSubtitle(runtime, entry),
      template: buildCardKitHeaderTemplate(entry, runtime),
      tags: buildCardKitHeaderTags(runtime, entry),
    }),
    body: { elements },
  };
}

function buildOutputSegmentElements(markdownText) {
  const segments = splitMarkdownWithNativeTables(markdownText);
  const hasTable = segments.some((seg) => seg?.type === "table");
  if (!hasTable) {
    return [buildCardKitBodyContainer(markdownText)];
  }
  const elements = [];
  for (const seg of segments) {
    if (seg.type === "table" && seg.element) {
      elements.push(seg.element);
    } else if (seg.type === "markdown" && String(seg.content || "").trim()) {
      elements.push(buildCardKitBodyContainer(seg.content));
    }
  }
  return elements.length ? elements : [buildCardKitBodyContainer(markdownText)];
}

function buildCardKitOutputElements(runtime, content) {
  const visibleTailPercent = Number(runtime?.config?.outputVisibleTailPercent || 10);
  const split = splitOutputForCollapsedDisplay(content, {
    visibleTailRatio: visibleTailPercent / 100,
  });
  if (!split.collapsedContent) {
    return buildOutputSegmentElements(split.visibleContent);
  }
  return [
    buildCardKitCollapsiblePanel({
      title: "📄 输出结果 · 展开全文",
      // CardKit rejects native tables inside a collapsible_panel (10002).
      content: buildCardKitBodyContainer(split.collapsedContent),
      titleColor: "cus-panel-purple",
      borderColor: "cus-panel-purple",
      expanded: false,
    }),
    ...buildOutputSegmentElements(split.visibleContent),
  ];
}

function buildExportTitle(entry, display) {
  const source = String(display?.fullAnswer || display?.answer || "");
  const headingMatch = source.match(/^#{1,3}\s+(.+)$/m);
  const rawTitle = headingMatch
    ? headingMatch[1]
    : source.split("\n").find((line) => line.trim()) || "";
  const clean = rawTitle
    .replace(/[*_`#>[\]()~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean) {
    return clean.slice(0, 60);
  }
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  return `回复归档 ${stamp}`;
}

function cacheCompletedAnswerForExport(runtime, entry, display) {
  if (!runtime || entry?.state !== "completed") {
    return "";
  }
  const markdown = String(display?.fullAnswer || display?.answer || "");
  if (!markdown.trim()) {
    return "";
  }
  if (!(runtime.completedAnswersByExportKey instanceof Map)) {
    runtime.completedAnswersByExportKey = new Map();
  }
  const cache = runtime.completedAnswersByExportKey;
  if (!entry.exportKey) {
    entry.exportKey = `exp_${crypto.randomBytes(6).toString("hex")}`;
  }
  if (cache.has(entry.exportKey)) {
    cache.delete(entry.exportKey);
  }
  cache.set(entry.exportKey, {
    markdown,
    title: buildExportTitle(entry, display),
    chatId: entry.chatId || "",
    threadId: entry.threadId || "",
    createdAt: Date.now(),
  });
  while (cache.size > EXPORT_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
  return entry.exportKey;
}

function buildCardKitStatusPanels(runtime, runKey, entry) {
  const toolTrace = runtime.toolTraceByRunKey.get(runKey);
  const reasoningTrace = runtime.reasoningTraceByRunKey?.get(runKey);
  const elapsed = formatReplyElapsed(entry.startedAt);
  const tokenUsage = runtime.latestTokenUsageByThreadId.get(entry.threadId);
  const display = buildAssistantDisplayContent(entry);
  const chatType = resolveEntryChatType(runtime, entry);
  const reasoningMode = chatType === "group"
    ? resolveGroupCardReasoningMode(runtime?.config)
    : "full";
  const processDisplay = privateProcessDisplay(runtime, runKey, entry, display);
  const privatePageCount = processDisplay?.pages?.length
    ? processDisplay.pages.length + 1
    : 0;
  const compact = compactPrivateCard(runtime, entry);
  const progress = progressView(runtime, runKey, entry);
  const hideEmpty = compact && !processDisplay?.preview;
  return [
    progress !== undefined ? progress && buildCardKitCollapsiblePanel({
      ...progress, titleColor: "cus-panel-green", borderColor: "cus-panel-green",
    }) : (!compact || toolTrace?.length) && buildCardKitCollapsiblePanel({
      title: buildToolPanelTitle(runtime.toolItemIdsByRunKey.get(runKey), entry.state, compact),
      content: formatToolTraceText(toolTrace, entry.state, compact),
      titleColor: "cus-panel-green",
      borderColor: "cus-panel-green",
    }),
    !hideEmpty && buildGroupReasoningPanel(runtime, entry, {
      privatePreview: processDisplay?.preview,
      privatePageCount,
      reasoningTrace,
      elapsed,
      tokenUsage,
      assistantNotes: display.notes,
      toolTrace,
      reasoningMode,
    }),
  ].filter(Boolean);
}

/**
 * 推理面板：私聊显示完整推理（full）；群聊按配置收敛——
 * none（默认，方案 B）：不显示推理内容，只显示“正在推理…/推理完成”状态，且不展开。
 * brief（方案 A）：只显示推理摘要前 2 行，且不展开。
 */
function buildGroupReasoningPanel(runtime, entry, {
  privatePreview,
  privatePageCount = 0,
  reasoningTrace,
  elapsed,
  tokenUsage,
  assistantNotes,
  toolTrace,
  reasoningMode,
}) {
  const isStreaming = entry.state === "streaming";
  if (reasoningMode === "none") {
    return buildCardKitCollapsiblePanel({
      title: isStreaming ? "💭 正在推理…" : "💭 推理完成",
      content: isStreaming
        ? (elapsed ? `正在处理，已运行约 ${elapsed}。` : "正在处理。")
        : (elapsed ? `已完成，耗时约 ${elapsed}；最终结论见下方正文。` : "已完成；最终结论见下方正文。"),
      titleColor: "cus-panel-blue",
      borderColor: "cus-panel-blue",
      expanded: false,
    });
  }

  const fullText = privatePreview || formatThinkingText({
    state: entry.state,
    elapsed,
    reasoningTrace,
    tokenUsage,
    assistantNotes,
    toolTrace,
  });
  if (reasoningMode === "brief") {
    const briefText = fullText.split("\n").slice(0, 2).join("\n");
    return buildCardKitCollapsiblePanel({
      title: isStreaming ? "💭 推理过程（实时）" : "💭 推理过程（完成）",
      content: briefText,
      titleColor: "cus-panel-blue",
      borderColor: "cus-panel-blue",
      expanded: false,
    });
  }

  return buildCardKitCollapsiblePanel({
    title: isStreaming
      ? "💭 推理过程（实时）"
      : entry.state === "failed" && compactPrivateCard(runtime, entry) ? "💭 推理过程（已中断）"
        : (privatePageCount > 1 ? `💭 推理过程（1/${privatePageCount}）` : "💭 推理过程（完成）"),
    content: fullText,
    titleColor: "cus-panel-blue",
    borderColor: "cus-panel-blue",
    expanded: isStreaming,
    elementId: isStreaming && !entry.cardKitStatic && reasoningMode === "full"
      ? CARDKIT_REASONING_ELEMENT_ID
      : "",
  });
}

function resolveGroupCardReasoningMode(config) {
  const mode = String(config?.groupCardReasoningMode || "none").toLowerCase();
  return ["none", "brief", "full"].includes(mode) ? mode : "none";
}

function buildCardKitCollapsiblePanel({
  title,
  content,
  expanded = false,
  titleColor,
  borderColor,
  textSize = "notation",
  elementId = "",
}) {
  const elements = Array.isArray(content)
    ? content
    : (typeof content === "object" && content
      ? [content]
      : [{
        tag: "markdown",
        content,
        text_size: textSize,
        ...(elementId ? { element_id: elementId } : {}),
      }]);
  return {
    tag: "collapsible_panel",
    expanded: Boolean(expanded),
    vertical_spacing: "4px",
    header: {
      width: "auto_when_fold",
      title: {
        tag: titleColor ? "markdown" : "plain_text",
        content: titleColor ? `<font color='${titleColor}'>${title}</font>` : title,
      },
      icon: {
        tag: "standard_icon",
        token: "down-small-ccm_outlined",
        size: "16px 16px",
      },
      icon_position: "follow_text",
      icon_expanded_angle: -180,
    },
    border: { color: borderColor || "grey", corner_radius: "5px" },
    padding: "8px 8px 8px 8px",
    elements,
  };
}

function buildToolPanelTitle(toolItems, state, compact) {
  const count = toolItems instanceof Set ? toolItems.size : 0;
  if (compact) return count ? `🛠️ 工具调用 ${count} 次 · 最近记录` : "🛠️ 最近工具记录";
  if (count > 0) {
    return `🛠️ 执行耗时 · 查看 ${count} 个步骤`;
  }
  if (state === "streaming") {
    return "🛠️ 工具执行";
  }
  return "🛠️ 工具执行 · 无额外步骤";
}

function buildCardKitStreamingContent(entry) {
  return buildAssistantDisplayContent(entry).answer;
}

function buildCardKitStatusSignature(runtime, runKey, entry) {
  const toolItems = runtime.toolItemIdsByRunKey.get(runKey);
  const toolTrace = runtime.toolTraceByRunKey.get(runKey);
  const reasoningTrace = runtime.reasoningTraceByRunKey?.get(runKey);
  const tokenUsage = runtime.latestTokenUsageByThreadId.get(entry.threadId);
  const display = buildAssistantDisplayContent(entry);
  return JSON.stringify({
    state: entry.state,
    progress: progressView(runtime, runKey, entry),
    progressHeartbeatAt: entry.progressHeartbeatAt || 0,
    header: entry.compactCard ? buildCardKitHeaderTitle(entry, runtime) : undefined,
    toolCount: toolItems instanceof Set ? toolItems.size : 0,
    toolTrace: Array.isArray(toolTrace) ? toolTrace.filter(Boolean) : [],
    reasoningTrace: Array.isArray(reasoningTrace)
      ? reasoningTrace.map((entry) => ({
        itemId: String(entry?.itemId || ""),
        summary: String(entry?.summary || ""),
      }))
      : [],
    contextUsed: Number(tokenUsage?.last?.totalTokens || 0),
    contextWindow: Number(tokenUsage?.modelContextWindow || 0),
    cache: formatCacheText(tokenUsage, entry.turnId),
    reasoning: Number(tokenUsage?.last?.reasoningOutputTokens || 0),
    notes: display.notes,
    processPanelBudget: processPanelBudget(display.answer),
  });
}

function cardContainsElementId(node, elementId) {
  if (!node || typeof node !== "object" || !elementId) return false;
  if (node.element_id === elementId) return true;
  if (Array.isArray(node)) {
    return node.some((item) => cardContainsElementId(item, elementId));
  }
  return Object.values(node).some((value) => cardContainsElementId(value, elementId));
}

function hasStreamingReasoningPanel(runtime, runKey, entry, display) {
  if (entry?.state !== "streaming" || entry?.cardKitStatic) return false;
  const chatType = resolveEntryChatType(runtime, entry);
  const reasoningMode = chatType === "group"
    ? resolveGroupCardReasoningMode(runtime?.config)
    : "full";
  if (reasoningMode !== "full") return false;
  if (!compactPrivateCard(runtime, entry)) return true;
  const resolvedDisplay = display || buildAssistantDisplayContent(entry);
  const processDisplay = privateProcessDisplay(runtime, runKey, entry, resolvedDisplay);
  return Boolean(processDisplay?.preview);
}

function resolveStreamingReasoningContent(runtime, runKey, entry, display) {
  if (entry?.state !== "streaming" || entry?.cardKitStatic) return "";
  const chatType = resolveEntryChatType(runtime, entry);
  const reasoningMode = chatType === "group"
    ? resolveGroupCardReasoningMode(runtime?.config)
    : "full";
  if (reasoningMode !== "full") return "";
  const resolvedDisplay = display || buildAssistantDisplayContent(entry);
  const processDisplay = privateProcessDisplay(runtime, runKey, entry, resolvedDisplay);
  if (compactPrivateCard(runtime, entry) && !processDisplay?.preview) return "";
  return processDisplay?.preview || formatThinkingText({
    state: entry.state,
    elapsed: formatReplyElapsed(entry.startedAt),
    reasoningTrace: runtime.reasoningTraceByRunKey?.get(runKey),
    tokenUsage: runtime.latestTokenUsageByThreadId.get(entry.threadId),
    assistantNotes: resolvedDisplay.notes,
    toolTrace: runtime.toolTraceByRunKey.get(runKey),
  });
}

function buildCardKitStructuralSignature(runtime, runKey, entry, display) {
  const toolItems = runtime.toolItemIdsByRunKey.get(runKey);
  const toolTrace = runtime.toolTraceByRunKey.get(runKey);
  const tokenUsage = runtime.latestTokenUsageByThreadId.get(entry.threadId);
  const resolvedDisplay = display || buildAssistantDisplayContent(entry);
  return JSON.stringify({
    state: entry.state,
    progress: progressView(runtime, runKey, entry),
    progressHeartbeatAt: entry.progressHeartbeatAt || 0,
    header: entry.compactCard ? buildCardKitHeaderTitle(entry, runtime) : undefined,
    toolCount: toolItems instanceof Set ? toolItems.size : 0,
    toolTrace: Array.isArray(toolTrace) ? toolTrace.filter(Boolean) : [],
    hasReasoningPanel: hasStreamingReasoningPanel(runtime, runKey, entry, resolvedDisplay),
    contextUsed: Number(tokenUsage?.last?.totalTokens || 0),
    contextWindow: Number(tokenUsage?.modelContextWindow || 0),
    cache: formatCacheText(tokenUsage, entry.turnId),
    reasoning: Number(tokenUsage?.last?.reasoningOutputTokens || 0),
    notes: resolvedDisplay.notes,
    processPanelBudget: processPanelBudget(resolvedDisplay.answer),
  });
}

function resolveAssistantReplyContent(entry) {
  if (entry.codexDraft?.preview && entry.state !== "failed") return entry.codexDraft.preview;
  const answerText = typeof entry.answerText === "string" ? entry.answerText.trim() : "";
  if (answerText) {
    return answerText;
  }
  const text = typeof entry.text === "string" ? entry.text.trim() : "";
  if (text) {
    return text;
  }
  if (entry.state === "failed") {
    return "这次没有顺利完成。";
  }
  if (entry.state === "completed") {
    return "我已经处理好了。";
  }
  return "已收到，正在分析和执行。";
}

function buildAssistantDisplayContent(entry) {
  const raw = resolveAssistantReplyContent(entry);
  const explicitProcessText = typeof entry.processText === "string" ? entry.processText.trim() : "";
  if (entry.state !== "completed") {
    const answer = formatCardKitAssistantMarkdown(raw);
    const streamingOverflow = entry.state === "streaming" && Buffer.byteLength(answer) > CARDKIT_BODY_MAX_BYTES;
    return {
      answer: streamingOverflow
        ? (entry.compactCard
          ? "_（正在显示最新正文，完成后完整展示）_\n\n" + utf8Tail(answer, 1536)
          : splitUtf8(answer, CARDKIT_BODY_MAX_BYTES)[0] + "\n\n_（长回复完成后将附带 .md 文件）_")
        : answer,
      notes: explicitProcessText ? formatCardKitThinkingMarkdown(explicitProcessText) : "",
    };
  }
  const split = explicitProcessText || entry.hasFinalAnswer
    ? { answerText: raw, preAnswerText: explicitProcessText }
    : splitAssistantReplyForDisplay(raw);
  const formattedAnswer = formatCardKitAssistantMarkdown(split.answerText);
  const fullAnswer = String(entry.rawFinalText || raw || "").replace(/<\/?think>/gi, "").trim();
  if (Buffer.byteLength(formattedAnswer, "utf8") > CARDKIT_BODY_MAX_BYTES) {
    const chunks = splitLongText(formattedAnswer, CARDKIT_BODY_MAX_BYTES);
    const first = chunks[0] || formattedAnswer;
    return {
      answer: `${first}\n\n_（回复较长，完整内容见下方 .md 附件）_`,
      fullAnswer,
      notes: formatCardKitThinkingMarkdown(split.preAnswerText),
      chunks: chunks.slice(1),
    };
  }
  return {
    answer: formattedAnswer,
    fullAnswer,
    notes: formatCardKitThinkingMarkdown(split.preAnswerText),
  };
}

function resolveConfiguredReplyModel(runtime, threadId) {
  const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalizedThreadId) {
    return "";
  }

  const bindingKey = runtime?.bindingKeyByThreadId?.get?.(normalizedThreadId) || "";
  const workspaceRoot = typeof runtime?.resolveWorkspaceRootForThread === "function"
    ? runtime.resolveWorkspaceRootForThread(normalizedThreadId)
    : runtime?.workspaceRootByThreadId?.get?.(normalizedThreadId) || "";
  if (!bindingKey || !workspaceRoot || typeof runtime?.getCodexParamsForWorkspace !== "function") {
    return "";
  }

  const params = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
  return typeof params?.model === "string" ? params.model.trim() : "";
}

function resolveConfiguredReplyEffort(runtime, threadId) {
  const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalizedThreadId) {
    return "";
  }

  const bindingKey = runtime?.bindingKeyByThreadId?.get?.(normalizedThreadId) || "";
  const workspaceRoot = typeof runtime?.resolveWorkspaceRootForThread === "function"
    ? runtime.resolveWorkspaceRootForThread(normalizedThreadId)
    : runtime?.workspaceRootByThreadId?.get?.(normalizedThreadId) || "";
  if (!bindingKey || !workspaceRoot || typeof runtime?.getCodexParamsForWorkspace !== "function") {
    return "";
  }

  const params = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
  return typeof params?.effort === "string" ? params.effort.trim() : "";
}

function resolveReplyCardModel(runtime, entry) {
  const capturedModel = typeof entry?.model === "string" ? entry.model.trim() : "";
  if (capturedModel) {
    return capturedModel;
  }

  return resolveConfiguredReplyModel(runtime, entry?.threadId)
    || String(runtime?.config?.defaultCodexModel || "").trim()
    || resolveAgentMeta(runtime?.backend || process.env.AGENT_BRIDGE_BACKEND || "").name;
}

function resolveReplyCardEffort(runtime, entry) {
  const capturedEffort = typeof entry?.effort === "string" ? entry.effort.trim() : "";
  if (capturedEffort) {
    return capturedEffort;
  }

  // The bind-time default is not evidence of the effort sent for this turn.
  return resolveConfiguredReplyEffort(runtime, entry?.threadId);
}

function buildCardKitFooter(runtime, entry) {
  const elements = [];
  const headline = [];
  const model = resolveReplyCardModel(runtime, entry);
  if (model) {
    headline.push(`🧠 ${model}`);
  }
  const effort = resolveReplyCardEffort(runtime, entry);
  if (effort) {
    headline.push(`💪 强度 ${effort}`);
  }
  const elapsed = formatReplyElapsed(entry.startedAt);
  if (elapsed) {
    headline.push(`⏳ 耗时 ${elapsed}`);
  }
  const tokenUsage = runtime.latestTokenUsageByThreadId.get(entry.threadId);
  const cacheText = formatCacheText(tokenUsage, entry.turnId);
  if (cacheText) headline.push(cacheText);
  elements.push({
    tag: "markdown",
    content: `<font color='cus-foot-grey'>${headline.join(" · ")}</font>`,
    text_size: "notation",
    margin: "4px 0px 0px 0px",
  });

  const contextText = formatContextText(tokenUsage);
  if (contextText) {
    const ctx = parseContextPercent(contextText);
    if (ctx) {
      elements.push({
        tag: "markdown",
        content: `📝 上下文 ${ctx.usedText}/${ctx.windowText} · ${buildNativeProgressBarText(ctx.pct)} (${ctx.pct}%)`,
        text_size: "notation",
        margin: "2px 0px 0px 0px",
      });
    } else {
      elements.push({
        tag: "markdown",
        content: contextText,
        text_size: "notation",
        margin: "2px 0px 0px 0px",
      });
    }
  }

  return elements;
}

function parseContextPercent(contextText) {
  const text = String(contextText || "").trim();
  const m = text.match(/^上下文\s+([0-9][0-9.,]*[kKmM]?)\/([0-9][0-9.,]*[kKmM]?)\s+\((\d+)%\)(?:\s*·\s*(.*))?$/);
  if (!m) {
    return null;
  }
  return {
    usedText: m[1],
    windowText: m[2],
    pct: Math.max(0, Math.min(100, Number(m[3]) || 0)),
    advisory: m[4] || "",
  };
}

function buildNativeProgressBarText(pct, cells = 7) {
  const safePct = Math.max(0, Math.min(100, Number(pct) || 0));
  const filled = safePct > 0 ? Math.max(1, Math.round((safePct / 100) * cells)) : 0;
  const color = safePct >= 90 ? "cus-progress-red" : safePct >= 70 ? "cus-progress-yellow" : "cus-progress-green";
  const parts = [];
  for (let i = 0; i < cells; i += 1) {
    parts.push(`<font color='${i < filled ? color : "grey-200"}'>▊</font>`);
  }
  return parts.join(" ");
}

function resolveEntryWorkspaceRoot(runtime, entry) {
  const threadId = typeof entry?.threadId === "string" ? entry.threadId.trim() : "";
  if (!threadId) return "";
  return typeof runtime?.resolveWorkspaceRootForThread === "function"
    ? (runtime.resolveWorkspaceRootForThread(threadId) || "")
    : (runtime?.workspaceRootByThreadId?.get?.(threadId) || "");
}

function buildCardKitHeaderSubtitle(runtime, entry) {
  const parts = [];
  const workspaceRoot = resolveEntryWorkspaceRoot(runtime, entry);
  const baseName = workspaceRoot ? path.basename(String(workspaceRoot).replace(/[\\/]+$/, "")) : "";
  if (baseName) {
    parts.push(baseName);
  }
  const elapsed = formatReplyElapsed(entry?.startedAt);
  if (elapsed) {
    parts.push(elapsed);
  }
  if (!parts.length) {
    return "";
  }
  let subtitle = parts.join(" · ");
  if (subtitle.length > 40) {
    if (elapsed && baseName) {
      const maxBaseLen = Math.max(1, 40 - elapsed.length - 3 - 1);
      subtitle = `${baseName.slice(0, maxBaseLen)}… · ${elapsed}`;
    } else {
      subtitle = `${subtitle.slice(0, 39)}…`;
    }
  }
  return subtitle;
}

function parseCachePct(tokenUsage, turnId) {
  const cacheText = formatCacheText(tokenUsage, turnId);
  if (!cacheText) return null;
  const match = cacheText.match(/(\d+(?:\.\d+)?)%/);
  if (!match) return null;
  const pct = Number(match[1]);
  return Number.isFinite(pct) ? pct : null;
}

function buildCardKitHeaderTags(runtime, entry) {
  const tokenUsage = runtime?.latestTokenUsageByThreadId?.get?.(entry?.threadId);
  const cachePct = parseCachePct(tokenUsage, entry?.turnId);
  const accessMode = entry?.accessMode
    || runtime?.pendingChatContextByThreadId?.get?.(entry?.threadId)?.accessMode
    || "";
  return buildHeaderTags({
    model: resolveReplyCardModel(runtime, entry),
    effort: resolveReplyCardEffort(runtime, entry),
    cachePct,
    accessMode,
  });
}

function buildCardKitHeaderTitle(entry, runtime) {
  const chatType = typeof runtime?.resolveChatType === "function"
    ? runtime.resolveChatType(entry?.chatId)
    : "";
  const isTeam = chatType === "group" && Array.isArray(runtime?.config?.teamGroupChats)
    && runtime.config.teamGroupChats.includes(entry?.chatId);
  const botPrefix = isTeam
    ? `[${resolveAgentMeta(runtime?.backend || process.env.AGENT_BRIDGE_BACKEND || "").name}] `
    : "";
  if (entry?.state === "failed") {
    return `${botPrefix}🔴 未完成`;
  }
  if (entry?.state === "completed") {
    return `${botPrefix}✅ 已完成`;
  }
  if (runtime?.interactions?.hasWaiting?.(entry?.threadId, entry?.turnId)
    || runtime?.pendingApprovalByThreadId?.has?.(entry?.threadId)) {
    return `${botPrefix}🟠 等待确认`;
  }
  if (entry?.compactCard && runtime) {
    if (entry.showingProgress && /重试|重连/.test(entry.text)) return `${botPrefix}🟡 正在重试`;
    const progress = runtime.backend === "opencode" && runtime.codex?.getTurnProgress?.(entry.threadId, entry.turnId);
    if (progress?.waitingSince) {
      const duration = formatReplyElapsed(progress.waitingSince, entry.progressHeartbeatAt);
      const elapsed = entry.progressHeartbeatAt > progress.waitingSince ? ` ${duration}` : "";
      const queued = progress.queued ? ` · ${progress.queued} 条引导待确认` : "";
      return `🟡 等待${progress.command ? "命令" : "工具"}返回${elapsed}${queued}`;
    }
    const last = runtime?.activeTurnLastActivityAtByThreadId?.get(entry.threadId);
    const quiet = Math.floor(((entry.progressHeartbeatAt || Date.now()) - last) / 1000);
    if (quiet >= 60) return `${botPrefix}🟡 已有 ${quiet} 秒未收到新进展`;
  }
  return `${botPrefix}🟡 正在回复`;
}

function buildCardKitHeaderTemplate(entry, runtime) {
  if (entry?.state === "failed") {
    return "red";
  }
  if (entry?.state === "completed") {
    return "green";
  }
  if (runtime?.interactions?.hasWaiting?.(entry?.threadId, entry?.turnId)
    || runtime?.pendingApprovalByThreadId?.has?.(entry?.threadId)) {
    return "orange";
  }
  return "indigo";
}

function buildCardKitSummary(content, state) {
  const plain = String(content || "")
    .replace(/[*_`#>[\]()~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain) {
    return plain.slice(0, 120);
  }
  if (state === "failed") {
    return "这次没有顺利完成。";
  }
  if (state === "completed") {
    return "我已经处理好了。";
  }
  return "正在回复。";
}

function buildLegacyReplyCard(runtime, runKey, entry) {
  const tokenUsage = runtime.latestTokenUsageByThreadId.get(entry.threadId);
  const compact = compactPrivateCard(runtime, entry);
  const progress = progressView(runtime, runKey, entry);
  const legacyDisplay = entry.state === "completed" && !entry.hasFinalAnswer
    ? splitAssistantReplyForDisplay(resolveAssistantReplyContent(entry))
    : { answerText: entry.codexDraft?.preview || entry.text };
  const chatType = resolveEntryChatType(runtime, entry);
  const reasoningMode = chatType === "group"
    ? resolveGroupCardReasoningMode(runtime?.config)
    : "full";
  const display = buildAssistantDisplayContent(entry);
  let thinkingText = privateProcessDisplay(runtime, runKey, entry, display)?.preview ?? formatThinkingText({
    state: entry.state,
    elapsed: formatReplyElapsed(entry.startedAt),
    reasoningTrace: runtime.reasoningTraceByRunKey?.get(runKey),
    tokenUsage,
    assistantNotes: display.notes,
    toolTrace: runtime.toolTraceByRunKey.get(runKey),
  });
  if (reasoningMode === "none") {
    thinkingText = entry.state === "streaming"
      ? "💭 正在推理…"
      : "💭 推理完成";
  } else if (reasoningMode === "brief") {
    thinkingText = thinkingText.split("\n").slice(0, 2).join("\n");
  }
  return buildAssistantReplyCard({
    text: compact && (display.chunks?.length || entry.state === "streaming") ? display.answer : legacyDisplay.answerText,
    state: entry.state,
    elapsed: formatReplyElapsed(entry.startedAt),
    model: resolveReplyCardModel(runtime, entry),
    effort: resolveReplyCardEffort(runtime, entry),
    toolTitle: progress?.title,
    toolText: progress !== undefined ? progress?.content || null : compact && !runtime.toolTraceByRunKey.get(runKey)?.length ? null
      : formatToolTraceText(runtime.toolTraceByRunKey.get(runKey), entry.state, compact),
    thinkingText: compact && !thinkingText ? null : thinkingText,
    cacheText: formatCacheText(tokenUsage, entry.turnId),
    usageText: formatUsageText(tokenUsage),
    contextText: formatContextText(tokenUsage),
    toolCountText: formatToolCountText(runtime.toolItemIdsByRunKey.get(runKey)),
    outputVisibleTailPercent: runtime?.config?.outputVisibleTailPercent,
    thinkingPanelExpanded: entry.state === "streaming",
    backend: runtime?.backend || process.env.AGENT_BRIDGE_BACKEND || "",
  });
}

async function flushLegacyReplyCard(runtime, runKey, entry) {
  const terminal = isTerminalReply(entry);
  const card = buildLegacyReplyCard(runtime, runKey, entry);

  if (!entry.messageId) {
    const response = await sendInteractiveCard(runtime, {
      chatId: entry.chatId,
      card,
      replyToMessageId: entry.replyToMessageId,
    });
    entry.messageId = codexMessageUtils.extractCreatedMessageId(response);
    if (!entry.messageId) {
      throw new Error("Feishu legacy card send did not return message_id");
    }
    runtime.setReplyCardEntry(runKey, entry);
    runtime.clearPendingReactionForThread(entry.threadId).catch((error) => {
      console.error(`[codex-im] failed to clear pending reaction after first reply card: ${error.message}`);
    });
  } else {
    try {
      await patchInteractiveCard(runtime, { messageId: entry.messageId, card });
    } catch (error) {
      // An expired CardKit message may also reject IM edits. Deliver only the
      // final answer as text, never another progress card.
      const isCurrent = () => runtime.replyCardByRunKey.get(runKey) === entry;
      if (!isCurrent()) return;
      if (!terminal || !entry.cardKitCardId) throw error;
      const display = buildAssistantDisplayContent(entry);
      const signature = buildCardKitStatusSignature(runtime, runKey, entry);
      const response = await runtime.requireFeishuAdapter().sendTextMessage({
        chatId: entry.chatId, text: display.answer, replyToMessageId: entry.messageId,
      });
      const providerReceipt = codexMessageUtils.extractCreatedMessageId(response);
      if (!providerReceipt) throw new Error("Feishu text fallback did not return message_id");
      const result = await finishReplyCard(runtime, runKey, entry, display, signature, isCurrent);
      return result && { providerReceipt };
    }
  }
  if (terminal) {
    const isCurrent = () => runtime.replyCardByRunKey.get(runKey) === entry;
    if (compactPrivateCard(runtime, entry)) {
      return finishReplyCard(runtime, runKey, entry, buildAssistantDisplayContent(entry),
        buildCardKitStatusSignature(runtime, runKey, entry), isCurrent);
    }
    runtime.disposeReplyRunState(runKey, entry.threadId);
  }
  return { providerReceipt: entry.messageId };
}

async function enqueueReplyCardFlush(runtime, runKey) {
  if (runtime.replyFlushInFlightByRunKey.has(runKey)) {
    runtime.replyFlushQueuedByRunKey.add(runKey);
    return runtime.replyFlushInFlightByRunKey.get(runKey);
  }

  const entry = runtime.replyCardByRunKey.get(runKey);
  const flushPromise = (async () => {
    let result;
    try {
      do {
        runtime.replyFlushQueuedByRunKey.delete(runKey);
        result = await flushReplyCard(runtime, runKey);
      } while (runtime.replyCardByRunKey.get(runKey) === entry && runtime.replyFlushQueuedByRunKey.has(runKey));
      return result;
    } finally {
      if (runtime.replyFlushInFlightByRunKey.get(runKey) === flushPromise) {
        runtime.replyFlushInFlightByRunKey.delete(runKey);
        runtime.replyFlushQueuedByRunKey.delete(runKey);
      }
    }
  })();

  runtime.replyFlushInFlightByRunKey.set(runKey, flushPromise);
  return flushPromise;
}

// Render liveness of the bridge, not invented model progress. This does not
// update activeTurnLastActivityAt: a UI timer is NOT backend activity.
async function refreshStreamingStatus(runtime, now = Date.now()) {
  const updates = [];
  for (const [runKey, entry] of runtime.replyCardByRunKey) {
    if (entry.state !== "streaming" || !entry.messageId
      || runtime.activeTurnIdByThreadId.get(entry.threadId) !== entry.turnId
      || runtime.replyFlushInFlightByRunKey.has(runKey)) continue;
    const lastActivity = Number(runtime.activeTurnLastActivityAtByThreadId?.get(entry.threadId) || entry.startedAt || now);
    const waiting = Boolean(
      runtime.interactions?.hasWaiting?.(entry.threadId, entry.turnId)
      || runtime.pendingApprovalByThreadId?.has?.(entry.threadId)
    );
    // Only heartbeat when actually waiting or silent >= 60s (avoids 15s full-card spam).
    const toolStarted = runtime.backend === "opencode" && entry.compactCard
      && runtime.codex?.getTurnProgress?.(entry.threadId, entry.turnId)?.waitingSince;
    if (!waiting && now - lastActivity < 60000 && !(toolStarted && now - toolStarted >= 60000)) continue;
    if (now - (entry.progressHeartbeatAt || 0) < 30000) continue;
    entry.progressHeartbeatAt = now;
    updates.push(scheduleReplyCardFlush(runtime, runKey, { immediate: true }));
  }
  await Promise.all(updates);
}

async function addPendingReaction(runtime, bindingKey, messageId) {
  if (!bindingKey || !messageId) {
    return;
  }

  await clearPendingReactionForBinding(runtime, bindingKey);

  const reaction = await createReaction(runtime, {
    messageId,
    emojiType: "Typing",
  });
  runtime.pendingReactionByBindingKey.set(bindingKey, {
    messageId,
    reactionId: reaction.reactionId,
  });
}

function movePendingReactionToThread(runtime, bindingKey, threadId) {
  if (!bindingKey || !threadId) {
    return;
  }

  const pending = runtime.pendingReactionByBindingKey.get(bindingKey);
  if (!pending) {
    return;
  }
  runtime.pendingReactionByBindingKey.delete(bindingKey);
  runtime.pendingReactionByThreadId.set(threadId, pending);
}

async function clearPendingReactionForBinding(runtime, bindingKey) {
  const pending = runtime.pendingReactionByBindingKey.get(bindingKey);
  if (!pending) {
    return;
  }
  runtime.pendingReactionByBindingKey.delete(bindingKey);
  await deleteReaction(runtime, pending);
}

async function clearPendingReactionForThread(runtime, threadId) {
  if (!threadId) {
    return;
  }
  const pending = runtime.pendingReactionByThreadId.get(threadId);
  if (!pending) {
    return;
  }
  runtime.pendingReactionByThreadId.delete(threadId);
  await deleteReaction(runtime, pending);
}

async function createReaction(runtime, { messageId, emojiType }) {
  return reactionRepo.createReaction(runtime.requireFeishuAdapter(), { messageId, emojiType });
}

async function deleteReaction(runtime, { messageId, reactionId }) {
  await reactionRepo.deleteReaction(runtime.requireFeishuAdapter(), { messageId, reactionId });
}

function disposeReplyRunState(runtime, runKey, threadId) {
  if (runKey) {
    clearReplyFlushTimer(runtime, runKey);
    runtime.replyFlushQueuedByRunKey.delete(runKey);
    runtime.replyFlushInFlightByRunKey.delete(runKey);
    runtime.replyCardByRunKey.delete(runKey);
    runtime.toolItemIdsByRunKey.delete(runKey);
    runtime.toolTraceByRunKey.delete(runKey);
    if (runtime.reasoningTraceByRunKey instanceof Map) {
      runtime.reasoningTraceByRunKey.delete(runKey);
    }
    runtime.assistantDeltaSeenByRunKey.delete(runKey);
  }
  if (threadId && runtime.currentRunKeyByThreadId.get(threadId) === runKey) {
    runtime.currentRunKeyByThreadId.delete(threadId);
  }
}

async function flushAssistantReplyCardNow(runtime, { threadId, turnId = "" } = {}) {
  if (!threadId) {
    return;
  }
  const preferredRunKey = codexMessageUtils.buildRunKey(threadId, turnId);
  const runKey = runtime.replyCardByRunKey.has(preferredRunKey)
    ? preferredRunKey
    : runtime.currentRunKeyByThreadId.get(threadId) || preferredRunKey;
  if (!runtime.replyCardByRunKey.has(runKey)) {
    return;
  }
  clearReplyFlushTimer(runtime, runKey);
  return enqueueReplyCardFlush(runtime, runKey);
}

function formatReplyElapsed(startedAt, now = Date.now()) {
  if (!startedAt || !Number.isFinite(startedAt)) {
    return "";
  }
  const elapsedSeconds = Math.max(0, (now - startedAt) / 1000);
  if (elapsedSeconds < 10) {
    return `${elapsedSeconds.toFixed(1)}s`;
  }
  const total = Math.round(elapsedSeconds);
  if (total < 60) {
    return `${total}s`;
  }
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) {
    return `${minutes}分${String(seconds).padStart(2, "0")}秒`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours}小时${String(minutes % 60).padStart(2, "0")}分`;
}

function formatCacheText(tokenUsage, turnId) {
  const cache = tokenUsage?.turnCache;
  if (!turnId || cache?.turnId !== turnId) return "";
  const pct = Math.round(1000 * cache.cachedInputTokens / cache.inputTokens) / 10;
  return `⚡ 缓存命中 ${pct}%`;
}

function formatUsageText(tokenUsage) {
  const last = tokenUsage?.last;
  if (!last || typeof last !== "object") {
    return "";
  }
  const input = Number(last.inputTokens || 0);
  const output = Number(last.outputTokens || 0);
  if (!input && !output) {
    return "";
  }
  return `↑ ${formatCompactTokens(input)} · ↓ ${formatCompactTokens(output)}`;
}

function formatContextText(tokenUsage) {
  const last = tokenUsage?.last;
  const used = Number(last?.totalTokens || 0);
  const window = Number(tokenUsage?.modelContextWindow || 0);
  if (!used || !window) {
    return "";
  }
  const pct = Math.max(0, Math.min(100, Math.round((used / window) * 100)));
  const advisory = used >= 90000
    ? " · 建议开新线程"
    : used >= 60000
      ? " · 上下文偏重"
      : "";
  return `上下文 ${formatCompactTokens(used)}/${formatCompactTokens(window)} (${pct}%)${advisory}`;
}

function formatToolCountText(toolItems) {
  const count = toolItems instanceof Set ? toolItems.size : 0;
  return `API ${count} 次`;
}

function formatToolTraceText(toolTrace, state, compact) {
  const steps = Array.isArray(toolTrace) ? toolTrace.filter(Boolean) : [];
  if (!steps.length) {
    if (state === "failed") {
      return "这轮在正式收口前断掉了，工具步骤没完整留住。";
    }
    if (state === "completed") {
      return "这轮没有额外工具调用，主要是直接整理回复。";
    }
    return "这轮还没走到明确的工具步骤。";
  }
  if (compact) return steps.slice(-4).map((step) => `● ${Array.from(step).slice(0, 100).join("")}`).join("\n");
  return clipLines(steps.map((step) => `● ${step}`).join("\n"), 2);
}

function formatThinkingText({ reasoningTrace, assistantNotes = "", state }) {
  const sections = normalizeReasoningTrace(reasoningTrace)
    .map((s) => s.replace(/([^\s*])\*\*\*\*([^\s*])/g, "$1**\n\n**$2"));
  if (reasoningTrace?.[0]?.omittedEarlier) sections.unshift("_（已省略较早的过程说明）_");
  const notes = typeof assistantNotes === "string" ? assistantNotes.trim() : "";
  if (notes && !sections.includes(notes)) sections.push(notes);
  return sections.join("\n\n") || (state === "streaming" ? "等待公开过程说明…" : "本轮未收到公开过程说明。");
}

function clipLines(text, maxLines) {
  const lines = String(text || "").split("\n");
  if (lines.length <= maxLines) {
    return text;
  }
  return `${lines.slice(0, maxLines).join("\n")}\n…`;
}

function normalizeReasoningTrace(trace) {
  if (!Array.isArray(trace)) {
    return [];
  }
  return trace
    .map((entry) => String(entry?.summary || "").trim())
    .filter(Boolean);
}

function formatCardKitThinkingMarkdown(text) {
  return formatCardKitAssistantMarkdown(text);
}

function formatCompactTokens(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n <= 0) {
    return "0";
  }
  if (n >= 1000000) {
    return `${(n / 1000000).toFixed(1)}m`;
  }
  if (n >= 1000) {
    return `${(n / 1000).toFixed(1)}k`;
  }
  return `${Math.round(n)}`;
}


module.exports = {
  addPendingReaction,
  buildCardKitFooter,
  buildCardKitFinalCard,
  buildLegacyReplyCard,
  clearPendingReactionForBinding,
  clearPendingReactionForThread,
  disposeReplyRunState,
  flushAssistantReplyCardNow,
  handleCardAction,
  isAllowedCardOperator,
  isDuplicateCardAction,
  movePendingReactionToThread,
  openCardKitCircuit,
  patchInteractiveCard,
  queueCardActionWithFeedback,
  refreshStreamingStatus,
  resolveReplyCardModel,
  resolveReplyCardEffort,
  runCardActionTask,
  sendCardActionFeedback,
  sendCardActionFeedbackByContext,
  sendInfoCardMessage,
  sendInteractiveApprovalCard,
  sendInteractiveCard,
  shouldUseCardKitReply,
  sliceFixedVisualTail,
  updateInteractiveCard,
  upsertAssistantReplyCard,
};
