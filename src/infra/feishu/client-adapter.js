const fs = require("fs");
const path = require("path");

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 300;
const DEFAULT_MAX_DELAY_MS = 5000;
const FEISHU_RATE_LIMIT_CODE = 99991400;
const TRANSIENT_NETWORK_CODES = new Set(["ECONNRESET", "ETIMEDOUT"]);

// Feishu SDK adapter and compatibility helpers
class FeishuClientAdapter {
  constructor(client, options = {}) {
    this.client = client;
    const retry = options.retry || {};
    this.retry = {
      maxRetries: Number.isFinite(retry.maxRetries) ? retry.maxRetries : DEFAULT_MAX_RETRIES,
      baseDelayMs: Number.isFinite(retry.baseDelayMs) ? retry.baseDelayMs : DEFAULT_BASE_DELAY_MS,
      maxDelayMs: Number.isFinite(retry.maxDelayMs) ? retry.maxDelayMs : DEFAULT_MAX_DELAY_MS,
    };
    this.sleep = typeof options.sleep === "function" ? options.sleep : defaultSleep;
    this.onRetry = typeof options.onRetry === "function" ? options.onRetry : null;
  }

  /**
   * Central safe-retry loop. Retries explicit 429 rate limits for any HTTP
   * method (the request was rejected, not processed), but only retries
   * transient network errors and 5xx for idempotent GET requests. Write
   * methods are never blindly retried after a timeout/disconnect because the
   * server may already have sent the card/message.
   */
  async invokeWithRetry(httpMethod, label, invoke) {
    const method = String(httpMethod || "GET").toUpperCase();
    const maxRetries = Math.max(0, this.retry.maxRetries);
    let attempt = 0;
    for (;;) {
      try {
        return await invoke();
      } catch (error) {
        const reason = isRetryableRequestError(error, method);
        if (!reason || attempt >= maxRetries) {
          throw error;
        }
        const retryAfterMs = extractRetryAfterMs(error);
        const delayMs = computeRetryDelayMs(retryAfterMs, attempt, this.retry);
        if (this.onRetry) {
          this.onRetry({ label, httpMethod: method, attempt, delayMs, reason, error });
        }
        attempt += 1;
        await this.sleep(delayMs);
      }
    }
  }

  /**
   * Execute an SDK call and convert a resolved business-level rate-limit
   * response (code 99991400) into a retryable error before classifying.
   */
  async executeGuarded(httpMethod, label, invoke) {
    return this.invokeWithRetry(httpMethod, label, async () => {
      const response = await invoke();
      if (Number(response?.code) === FEISHU_RATE_LIMIT_CODE) {
        throw createRateLimitResponseError(response, label);
      }
      return response;
    });
  }

  /**
   * Retrying wrapper for raw low-level `client.request` calls.
   */
  async request(options = {}) {
    const method = String(options.method || "GET").toUpperCase();
    const label = options.url || "request";
    return this.executeGuarded(method, label, () => this.client.request(options));
  }

  /**
   * Retrying wrapper for SDK resource methods; asserts Feishu business success
   * after the retry loop settles.
   */
  async callSdk(httpMethod, apiName, invoke) {
    const response = await this.executeGuarded(httpMethod, apiName, invoke);
    assertFeishuBusinessOk(response, apiName);
    return response;
  }

  /**
   * 查询机器人自身信息（open_id 等），用于群聊 @过滤时识别“是不是在 @ 我”。
   * GET /open-apis/bot/v3/info → { code, msg, bot: { open_id, app_name, ... } }
   */
  async getBotInfo() {
    const response = await this.request({
      url: "/open-apis/bot/v3/info",
      method: "GET",
    });
    assertFeishuBusinessOk(response, "bot.v3.info");
    const bot = response?.bot || {};
    return {
      openId: normalizeIdentifier(bot.open_id),
      name: normalizeIdentifier(bot.app_name),
    };
  }

  /**
   * 拉取群成员列表（open_id + 名字），用于群聊发送者身份识别。
   * GET /open-apis/im/v1/chats/{chat_id}/members
   */
  async listChatMembers(chatId) {
    const normalizedChatId = normalizeIdentifier(chatId);
    if (!normalizedChatId) {
      throw new Error("Feishu chat members list requires chatId");
    }
    let pageToken = "";
    const members = [];
    do {
      const response = await this.request({
        url: `/open-apis/im/v1/chats/${encodeURIComponent(normalizedChatId)}/members`,
        method: "GET",
        params: {
          page_size: 100,
          member_id_type: "open_id",
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      assertFeishuBusinessOk(response, "chat.members.list");
      const items = response?.data?.items || [];
      for (const item of items) {
        const openId = normalizeIdentifier(item.member_id || item.open_id);
        if (!openId) {
          continue;
        }
        members.push({
          openId,
          name: normalizeIdentifier(item.name || item.display_name || item.nickname),
          memberType: normalizeIdentifier(item.member_type || ""),
        });
      }
      pageToken = response?.data?.has_more && response?.data?.page_token
        ? response.data.page_token
        : "";
    } while (pageToken);
    return members;
  }

  /**
   * 机器人退出指定群聊（或移除成员）。
   * DELETE /open-apis/im/v1/chats/{chat_id}/members?member_id_type=open_id
   * Body: { id_list: [memberOpenId] }
   * 传机器人自身 open_id 即实现“自动退群”。
   */
  async leaveGroup(chatId, memberOpenId) {
    const normalizedChatId = normalizeIdentifier(chatId);
    const normalizedMemberId = normalizeIdentifier(memberOpenId);
    if (!normalizedChatId || !normalizedMemberId) {
      throw new Error("Feishu leave group requires chatId and member open id");
    }
    const response = await this.request({
      url: `/open-apis/im/v1/chats/${encodeURIComponent(normalizedChatId)}/members`,
      method: "DELETE",
      params: {
        member_id_type: "open_id",
      },
      data: {
        id_list: [normalizedMemberId],
      },
    });
    assertFeishuBusinessOk(response, "chat.member.delete");
    return response;
  }

  /**
   * 按 open_id 给用户发送纯文本私聊消息（用于超级管理员安全告警）。
   * POST /open-apis/im/v1/messages?receive_id_type=open_id
   */
  async sendTextMessageToOpenId(openId, text) {
    const normalizedOpenId = normalizeIdentifier(openId);
    const normalizedText = typeof text === "string" ? text.trim() : "";
    if (!normalizedOpenId || !normalizedText) {
      throw new Error("Feishu send text to open_id requires openId and text");
    }
    const createMessage = resolveCreateMessageMethod(this.client);
    return this.callSdk(
      "POST",
      "message.create(open_id)",
      () => createMessage.call(
        this.client.im?.v1?.message || this.client.im?.message || this.client,
        {
          params: {
            receive_id_type: "open_id",
          },
          data: {
            receive_id: normalizedOpenId,
            msg_type: "text",
            content: JSON.stringify({ text: normalizedText }),
          },
        }
      )
    );
  }

  async sendFileMessage({
    chatId,
    fileName,
    fileBuffer,
    fileType = "stream",
    msgType = "file",
    imageKey,
    duration = null,
    replyToMessageId = "",
    replyInThread = false,
  }) {
    const fileKey = await this.uploadFile({
      fileName,
      fileBuffer,
      fileType,
      duration,
    });
    if (!fileKey) {
      throw new Error("Feishu file upload did not return a file_key");
    }

    const normalizedDuration = Number(duration || 0);
    const content =
      msgType === "audio"
        ? JSON.stringify({
            file_key: fileKey,
            ...(Number.isFinite(normalizedDuration) && normalizedDuration > 0
              ? { duration: normalizedDuration }
              : {}),
          })
        : JSON.stringify({ file_key: fileKey, ...(msgType === "media" && imageKey ? { image_key: imageKey } : {}) });
    return this.sendResourceMessage({
      chatId,
      replyToMessageId,
      replyInThread,
      msgType,
      content,
    });
  }

  async sendImageMessage({ chatId, imageBuffer, replyToMessageId = "", replyInThread = false }) {
    const imageKey = await this.uploadImage({ imageBuffer });
    if (!imageKey) {
      throw new Error("Feishu image upload did not return an image_key");
    }

    return this.sendResourceMessage({
      chatId,
      replyToMessageId,
      replyInThread,
      msgType: "image",
      content: JSON.stringify({ image_key: imageKey }),
    });
  }

  async sendTextMessage({ chatId, text, replyToMessageId = "", replyInThread = false }) {
    const normalizedText = typeof text === "string" ? text.trim() : "";
    if (!normalizedText) {
      throw new Error("Feishu sendTextMessage requires non-empty text");
    }
    return this.sendResourceMessage({
      chatId,
      replyToMessageId,
      replyInThread,
      msgType: "text",
      content: JSON.stringify({ text: normalizedText }),
    });
  }

  async sendResourceMessage({ chatId, replyToMessageId = "", replyInThread = false, msgType, content }) {
    if (replyToMessageId) {
      const replyMessage = resolveReplyMessageMethod(this.client);
      return callFeishuMessageApi(this, "POST", replyMessage, this.client.im?.v1?.message || this.client.im?.message || this.client, {
        path: {
          message_id: normalizeMessageId(replyToMessageId),
        },
        data: {
          msg_type: msgType,
          content,
          reply_in_thread: replyInThread,
        },
      }, "message.reply");
    }

    const createMessage = resolveCreateMessageMethod(this.client);
    return callFeishuMessageApi(this, "POST", createMessage, this.client.im?.v1?.message || this.client.im?.message || this.client, {
      params: {
        receive_id_type: "chat_id",
      },
      data: {
        receive_id: chatId,
        msg_type: msgType,
        content,
      },
    }, "message.create");
  }

  async sendInteractiveCard({ chatId, card, replyToMessageId = "", replyInThread = false }) {
    if (replyToMessageId) {
      const replyMessage = resolveReplyMessageMethod(this.client);
      return callFeishuMessageApi(this, "POST", replyMessage, this.client.im?.v1?.message || this.client.im?.message || this.client, {
        path: {
          message_id: normalizeMessageId(replyToMessageId),
        },
        data: {
          msg_type: "interactive",
          content: JSON.stringify(card),
          reply_in_thread: replyInThread,
        },
      }, "message.reply");
    }

    const createMessage = resolveCreateMessageMethod(this.client);
    return callFeishuMessageApi(this, "POST", createMessage, this.client.im?.v1?.message || this.client.im?.message || this.client, {
      params: {
        receive_id_type: "chat_id",
      },
      data: {
        receive_id: chatId,
        msg_type: "interactive",
        content: JSON.stringify(card),
      },
    }, "message.create");
  }

  async patchInteractiveCard({ messageId, card }) {
    const patchMessage = resolvePatchMessageMethod(this.client);
    return callFeishuMessageApi(this, "PATCH", patchMessage, this.client.im?.v1?.message || this.client.im?.message || this.client, {
      path: {
        message_id: messageId,
      },
      data: {
        content: JSON.stringify(card),
      },
    }, "message.patch");
  }

  async createCardEntity({ card }) {
    const createCard = resolveCreateCardMethod(this.client);
    const response = await this.callSdk("POST", "card.create", () => (
      createCard.call(this.client.cardkit?.v1?.card || this.client.cardkit?.card || this.client, {
        data: {
          type: "card_json",
          data: JSON.stringify(card),
        },
      })
    ));
    const cardId = normalizeIdentifier(response?.data?.card_id || response?.card_id);
    if (!cardId) {
      throw new Error("Feishu CardKit card.create did not return card_id");
    }
    return cardId;
  }

  async sendCardByCardId({ chatId, cardId, replyToMessageId = "", replyInThread = false }) {
    const content = JSON.stringify({
      type: "card",
      data: { card_id: cardId },
    });
    if (replyToMessageId) {
      const replyMessage = resolveReplyMessageMethod(this.client);
      return callFeishuMessageApi(this, "POST", replyMessage, this.client.im?.v1?.message || this.client.im?.message || this.client, {
        path: {
          message_id: normalizeMessageId(replyToMessageId),
        },
        data: {
          msg_type: "interactive",
          content,
          reply_in_thread: replyInThread,
        },
      }, "message.reply");
    }

    const createMessage = resolveCreateMessageMethod(this.client);
    return callFeishuMessageApi(this, "POST", createMessage, this.client.im?.v1?.message || this.client.im?.message || this.client, {
      params: {
        receive_id_type: "chat_id",
      },
      data: {
        receive_id: chatId,
        msg_type: "interactive",
        content,
      },
    }, "message.create");
  }

  async streamCardContent({ cardId, elementId, content, sequence }) {
    const updateContent = resolveCardElementContentMethod(this.client);
    return this.callSdk("PUT", "cardElement.content", () => (
      updateContent.call(
        this.client.cardkit?.v1?.cardElement || this.client.cardkit?.cardElement || this.client,
        {
          path: {
            card_id: cardId,
            element_id: elementId,
          },
          data: {
            content,
            sequence,
          },
        }
      )
    ));
  }

  async updateCardKitCard({ cardId, card, sequence }) {
    const updateCard = resolveUpdateCardMethod(this.client);
    return this.callSdk("PUT", "card.update", () => (
      updateCard.call(this.client.cardkit?.v1?.card || this.client.cardkit?.card || this.client, {
        path: {
          card_id: cardId,
        },
        data: {
          card: {
            type: "card_json",
            data: JSON.stringify(card),
          },
          sequence,
        },
      })
    ));
  }

  async setCardStreamingMode({ cardId, streamingMode, sequence }) {
    const updateSettings = resolveCardSettingsMethod(this.client);
    return this.callSdk("PATCH", "card.settings", () => (
      updateSettings.call(this.client.cardkit?.v1?.card || this.client.cardkit?.card || this.client, {
        path: {
          card_id: cardId,
        },
        data: {
          settings: JSON.stringify({ streaming_mode: Boolean(streamingMode) }),
          sequence,
        },
      })
    ));
  }

  async createReaction({ messageId, emojiType }) {
    const createReaction = resolveCreateReactionMethod(this.client);
    return this.executeGuarded("POST", "messageReaction.create", () => (
      createReaction.call(
        this.client.im?.v1?.messageReaction || this.client.im?.messageReaction || this.client,
        {
          path: {
            message_id: messageId,
          },
          data: {
            reaction_type: {
              emoji_type: emojiType,
            },
          },
        }
      )
    ));
  }

  async deleteReaction({ messageId, reactionId }) {
    const deleteReaction = resolveDeleteReactionMethod(this.client);
    const response = await this.executeGuarded("DELETE", "messageReaction.delete", () => (
      deleteReaction.call(
        this.client.im?.v1?.messageReaction || this.client.im?.messageReaction || this.client,
        {
          path: {
            message_id: messageId,
            reaction_id: reactionId,
          },
        }
      )
    ));
    assertFeishuBusinessOk(response, "messageReaction.delete");
    return response;
  }

  async uploadFile({ fileName, fileBuffer, fileType = "stream", duration = null }) {
    const createFile = resolveCreateFileMethod(this.client);
    const data = {
      file_type: normalizeFeishuFileType(fileType),
      file_name: normalizeFileName(fileName),
      file: fileBuffer,
    };
    const normalizedDuration = Number(duration || 0);
    if (Number.isFinite(normalizedDuration) && normalizedDuration > 0) {
      data.duration = normalizedDuration;
    }
    const response = await this.executeGuarded("POST", "file.create", () => (
      createFile.call(this.client.im?.v1?.file || this.client.im?.file || this.client, {
        data,
      })
    ));
    assertFeishuBusinessOk(response, "file.create");
    return normalizeIdentifier(response?.file_key || response?.data?.file_key);
  }

  async uploadImage({ imageBuffer }) {
    const createImage = resolveCreateImageMethod(this.client);
    const response = await this.executeGuarded("POST", "image.create", () => (
      createImage.call(this.client.im?.v1?.image || this.client.im?.image || this.client, {
        data: {
          image_type: "message",
          image: imageBuffer,
        },
      })
    ));
    assertFeishuBusinessOk(response, "image.create");
    return normalizeIdentifier(response?.image_key || response?.data?.image_key);
  }

  async downloadMessageResource({ messageId, fileKey, type, filePath = "" }) {
    const normalizedMessageId = normalizeMessageId(messageId);
    const normalizedFileKey = normalizeIdentifier(fileKey);
    const normalizedType = normalizeIdentifier(type);
    if (!normalizedMessageId || !normalizedFileKey || !normalizedType) {
      throw new Error("Feishu messageResource.get requires messageId, fileKey, and type");
    }

    const getResource = resolveGetMessageResourceMethod(this.client);
    const response = await this.executeGuarded("GET", "messageResource.get", () => (
      getResource.call(
        this.client.im?.v1?.messageResource || this.client.im?.messageResource || this.client,
        {
          params: {
            type: normalizedType,
          },
          path: {
            message_id: normalizedMessageId,
            file_key: normalizedFileKey,
          },
        }
      )
    ));

    if (filePath) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      await response.writeFile(filePath);
    }

    return {
      filePath,
      headers: response.headers || {},
      getReadableStream: response.getReadableStream,
    };
  }
}

function resolveCreateMessageMethod(client) {
  const fn = client?.im?.v1?.message?.create || client?.im?.message?.create;
  if (typeof fn !== "function") {
    throw new Error("Unsupported Feishu SDK shape: missing message.create");
  }
  return fn;
}

async function callFeishuMessageApi(adapter, httpMethod, method, target, payload, apiName) {
  return adapter.callSdk(httpMethod, apiName, () => method.call(target, payload));
}

function resolveReplyMessageMethod(client) {
  const fn = client?.im?.v1?.message?.reply || client?.im?.message?.reply;
  if (typeof fn !== "function") {
    throw new Error("Unsupported Feishu SDK shape: missing message.reply");
  }
  return fn;
}

function resolvePatchMessageMethod(client) {
  const fn = client?.im?.v1?.message?.patch || client?.im?.message?.patch;
  if (typeof fn !== "function") {
    throw new Error("Unsupported Feishu SDK shape: missing message.patch");
  }
  return fn;
}

function resolveCreateCardMethod(client) {
  const fn = client?.cardkit?.v1?.card?.create || client?.cardkit?.card?.create;
  if (typeof fn !== "function") {
    throw new Error("Unsupported Feishu SDK shape: missing cardkit.card.create");
  }
  return fn;
}

function resolveUpdateCardMethod(client) {
  const fn = client?.cardkit?.v1?.card?.update || client?.cardkit?.card?.update;
  if (typeof fn !== "function") {
    throw new Error("Unsupported Feishu SDK shape: missing cardkit.card.update");
  }
  return fn;
}

function resolveCardSettingsMethod(client) {
  const fn = client?.cardkit?.v1?.card?.settings || client?.cardkit?.card?.settings;
  if (typeof fn !== "function") {
    throw new Error("Unsupported Feishu SDK shape: missing cardkit.card.settings");
  }
  return fn;
}

function resolveCardElementContentMethod(client) {
  const fn = client?.cardkit?.v1?.cardElement?.content || client?.cardkit?.cardElement?.content;
  if (typeof fn !== "function") {
    throw new Error("Unsupported Feishu SDK shape: missing cardkit.cardElement.content");
  }
  return fn;
}

function resolveCreateFileMethod(client) {
  const fn = client?.im?.v1?.file?.create || client?.im?.file?.create;
  if (typeof fn !== "function") {
    throw new Error("Unsupported Feishu SDK shape: missing file.create");
  }
  return fn;
}

function resolveCreateImageMethod(client) {
  const fn = client?.im?.v1?.image?.create || client?.im?.image?.create;
  if (typeof fn !== "function") {
    throw new Error("Unsupported Feishu SDK shape: missing image.create");
  }
  return fn;
}

function resolveGetMessageResourceMethod(client) {
  const fn = client?.im?.v1?.messageResource?.get || client?.im?.messageResource?.get;
  if (typeof fn !== "function") {
    throw new Error("Unsupported Feishu SDK shape: missing messageResource.get");
  }
  return fn;
}

function normalizeMessageId(messageId) {
  const normalized = typeof messageId === "string" ? messageId.trim() : "";
  if (!normalized) {
    return "";
  }
  return normalized.split(":")[0];
}

function resolveCreateReactionMethod(client) {
  const fn = client?.im?.v1?.messageReaction?.create || client?.im?.messageReaction?.create;
  if (typeof fn !== "function") {
    throw new Error("Unsupported Feishu SDK shape: missing messageReaction.create");
  }
  return fn;
}

function resolveDeleteReactionMethod(client) {
  const fn = client?.im?.v1?.messageReaction?.delete || client?.im?.messageReaction?.delete;
  if (typeof fn !== "function") {
    throw new Error("Unsupported Feishu SDK shape: missing messageReaction.delete");
  }
  return fn;
}

function extractCardChatId(data) {
  return normalizeIdentifier(data?.context?.open_chat_id);
}

function patchWsClientForCardCallbacks(wsClient) {
  if (!wsClient || typeof wsClient.handleEventData !== "function") {
    return;
  }

  const originalHandleEventData = wsClient.handleEventData.bind(wsClient);
  wsClient.handleEventData = (data) => {
    const headers = Array.isArray(data?.headers) ? data.headers : [];
    const messageType = headers.find((header) => header?.key === "type")?.value;
    if (messageType === "card") {
      const patchedData = {
        ...data,
        headers: headers.map((header) => (
          header?.key === "type" ? { ...header, value: "event" } : header
        )),
      };
      return originalHandleEventData(patchedData);
    }
    return originalHandleEventData(data);
  };
}

function normalizeIdentifier(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function assertFeishuBusinessOk(response, apiName) {
  const code = Number(response?.code || 0);
  if (Number.isFinite(code) && code !== 0) {
    const message = normalizeIdentifier(response?.msg) || normalizeIdentifier(response?.message) || "unknown error";
    const error = new Error(`Feishu ${apiName} failed: ${code} ${message}`);
    error.feishuRejected = true;
    throw error;
  }
}

function defaultSleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function extractHttpStatus(error) {
  const candidates = [
    error?.httpStatus,
    error?.response?.status,
    error?.status,
    error?.statusCode,
    error?.response?.statusCode,
  ];
  for (const candidate of candidates) {
    const status = Number(candidate);
    if (Number.isFinite(status) && status > 0) {
      return status;
    }
  }
  return 0;
}

function extractFeishuCode(error) {
  const candidates = [
    error?.feishuCode,
    error?.response?.data?.code,
    error?.data?.code,
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === "") {
      continue;
    }
    const code = Number(candidate);
    if (Number.isFinite(code)) {
      return code;
    }
  }
  return 0;
}

function extractErrorCode(error) {
  return normalizeIdentifier(error?.code) || normalizeIdentifier(error?.cause?.code);
}

function extractRetryAfterMs(error) {
  const headers = error?.response?.headers || error?.headers || {};
  const raw = headers["retry-after"] ?? headers["Retry-After"];
  if (raw === undefined || raw === null || raw === "") {
    return 0;
  }
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const timestamp = Date.parse(raw);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return 0;
}

function isRateLimitError(error) {
  return extractHttpStatus(error) === 429
    || extractFeishuCode(error) === FEISHU_RATE_LIMIT_CODE;
}

function isTransientNetworkError(error) {
  return TRANSIENT_NETWORK_CODES.has(extractErrorCode(error));
}

function isServerError(error) {
  const status = extractHttpStatus(error);
  return status >= 500 && status < 600;
}

/**
 * Return a retry reason when `error` is safe to retry for the given method,
 * otherwise null. Explicit 429 is retryable for every method; transient
 * network failures and 5xx are only retried for idempotent GET.
 */
function isRetryableRequestError(error, httpMethod) {
  if (isRateLimitError(error)) {
    return "rate-limit";
  }
  if (String(httpMethod || "").toUpperCase() !== "GET") {
    return null;
  }
  if (isTransientNetworkError(error)) {
    return "network";
  }
  if (isServerError(error)) {
    return "server";
  }
  return null;
}

function computeRetryDelayMs(retryAfterMs, attempt, options = {}) {
  const baseDelayMs = Number.isFinite(options.baseDelayMs) ? options.baseDelayMs : DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = Number.isFinite(options.maxDelayMs) ? options.maxDelayMs : DEFAULT_MAX_DELAY_MS;
  const exponential = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.max(0, attempt)));
  const retryAfter = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 0;
  return Math.max(exponential, Math.min(maxDelayMs, retryAfter));
}

function createRateLimitResponseError(response, label) {
  const error = new Error(`Feishu ${label} rate limited`);
  error.feishuCode = FEISHU_RATE_LIMIT_CODE;
  error.headers = response?.headers || {};
  return error;
}

function normalizeFileName(fileName) {
  return typeof fileName === "string" && fileName.trim() ? fileName.trim() : "file";
}

function normalizeFeishuFileType(fileType) {
  const normalized = typeof fileType === "string" && fileType.trim() ? fileType.trim() : "stream";
  return normalized.replace(/[^a-zA-Z0-9_-]/g, "") || "stream";
}

module.exports = {
  FeishuClientAdapter,
  extractCardChatId,
  patchWsClientForCardCallbacks,
  isRetryableRequestError,
  computeRetryDelayMs,
  extractRetryAfterMs,
};
