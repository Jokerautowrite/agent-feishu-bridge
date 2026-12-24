#!/usr/bin/env node

const assert = require("node:assert/strict");
const appDispatcher = require("../src/app/dispatcher");
const { handleInboundFeishuMessage } = require("../src/app/feishu-bot-runtime");

async function main() {
  const originalHandler = appDispatcher.onFeishuTextEvent;
  try {
    await testHandlerWaitsForDispatch();
    await testDuplicateMemoryIsSuppressed();
    await testDispatchFailureIsVisible();
    await testLedgerFailureIsVisible();
    appDispatcher.onFeishuTextEvent = originalHandler;
    await testWorkspaceFailureFeedback("message-opencode-fail");
    await testWorkspaceFailureFeedback("message-opencode-fallback", { failDetailedCard: true });
    await testWorkspaceFailureFeedback("message-socket-retry", { retrySocketFailure: true });
    console.log("inbound handler fixtures ok");
  } finally {
    appDispatcher.onFeishuTextEvent = originalHandler;
  }
}

async function testHandlerWaitsForDispatch() {
  let releaseDispatch;
  let dispatchStarted = false;
  let settled = false;
  const ledgerEvents = [];
  const dispatch = new Promise((resolve) => {
    releaseDispatch = resolve;
  });
  const runtime = createRuntime({ ledgerEvents });
  appDispatcher.onFeishuTextEvent = async () => {
    dispatchStarted = true;
    await dispatch;
    return "dispatch-result";
  };

  const handlerPromise = handleInboundFeishuMessage(runtime, buildEvent("message-wait"));
  handlerPromise.finally(() => {
    settled = true;
  });
  await nextTick();
  assert.equal(dispatchStarted, true);
  assert.equal(settled, false, "inbound handler must remain pending while dispatch is pending");

  releaseDispatch();
  assert.equal(await handlerPromise, "dispatch-result");
  assert.equal(settled, true);
  assert.deepEqual(ledgerEvents, [["suppressed", {
    inboundMessageId: "message-wait",
    reason: "no-turn",
  }]]);
}

async function testDuplicateMemoryIsSuppressed() {
  const ledgerEvents = [];
  let dispatched = false;
  const runtime = createRuntime({ ledgerEvents });
  runtime.recentInboundMessageIds.set("message-dup", Date.now() + 60_000);
  appDispatcher.onFeishuTextEvent = async () => {
    dispatched = true;
  };

  assert.equal(await handleInboundFeishuMessage(runtime, buildEvent("message-dup")), undefined);
  assert.equal(dispatched, false);
  assert.deepEqual(ledgerEvents, [["suppressed", {
    inboundMessageId: "message-dup",
    reason: "duplicate-memory",
  }]]);
}

async function testDispatchFailureIsVisible() {
  const feedback = [];
  const ledgerEvents = [];
  const runtime = createRuntime({
    ledgerEvents,
    sendInfoCardMessage: async (payload) => feedback.push(payload),
  });
  appDispatcher.onFeishuTextEvent = async () => {
    throw new Error("dispatch failed");
  };

  await handleInboundFeishuMessage(runtime, buildEvent("message-fail"));

  assert.deepEqual(feedback, [{
    chatId: "chat-1",
    replyToMessageId: "message-fail",
    text: "处理消息时发生错误，详情已记录，请稍后重试。",
    kind: "error",
  }]);
  assert.equal(runtime.recentInboundMessageIds.has("message-fail"), false);
  assert.deepEqual(ledgerEvents, [["generation-failed", {
    inboundMessageId: "message-fail",
    failureClass: "dispatch",
  }]]);
}

async function testLedgerFailureIsVisible() {
  const feedback = [];
  const ledgerEvents = [];
  const runtime = createRuntime({
    ledgerEvents,
    claimInbound: async () => {
      throw new Error("ledger unavailable");
    },
    sendInfoCardMessage: async (payload) => feedback.push(payload),
  });

  await handleInboundFeishuMessage(runtime, buildEvent("message-ledger-fail"));

  assert.deepEqual(feedback, [{
    chatId: "chat-1",
    replyToMessageId: "message-ledger-fail",
    text: "处理消息时发生错误，详情已记录，请稍后重试。",
    kind: "error",
  }]);
  assert.deepEqual(ledgerEvents, [], "a failed ledger claim must not record a terminal state");
}

async function testWorkspaceFailureFeedback(messageId, {
  failDetailedCard = false,
  retrySocketFailure = false,
} = {}) {
  const modelError = "OpenCode v2 has no enabled models";
  const cardAttempts = [];
  const deliveredCards = [];
  const ledgerEvents = [];
  let turnAttempts = 0;
  const runtime = {
    ...createRuntime({
      ledgerEvents,
      sendInfoCardMessage: async (payload) => {
        cardAttempts.push(payload);
        if (failDetailedCard && cardAttempts.length === 1) {
          throw new Error("detailed card delivery failed");
        }
        deliveredCards.push(payload);
        return { code: 0, data: { message_id: "feedback-card" } };
      },
    }),
    backend: "opencode",
    config: {},
    setChatType() {},
    dispatchTextCommand: async () => false,
    resolveWorkspaceContext: async () => ({ bindingKey: "chat-1", workspaceRoot: "/fixture/workspace" }),
    resolveWorkspaceThreadState: async () => ({ threadId: "" }),
    setPendingBindingContext() {},
    addPendingReaction: async () => {},
    clearPendingReactionForBinding: async () => {},
    ensureThreadAndSendMessage: async () => {
      turnAttempts += 1;
      if (retrySocketFailure && turnAttempts === 1) {
        throw new Error("app-server socket closed");
      }
      throw new Error(modelError);
    },
  };
  const event = buildEvent(messageId);
  event.sender = { sender_type: "user", sender_id: { open_id: "fixture-user" } };
  Object.assign(event.message, {
    chat_type: "p2p",
    message_type: "text",
    content: JSON.stringify({ text: "hello" }),
  });

  await handleInboundFeishuMessage(runtime, event);

  assert.equal(turnAttempts, retrySocketFailure ? 2 : 1);
  assert.deepEqual(ledgerEvents, [["generation-failed", {
    inboundMessageId: messageId,
    failureClass: "dispatch",
  }]]);
  assert.equal(cardAttempts.length, failDetailedCard ? 2 : 1, "only a failed detailed send needs fallback");
  assert.equal(cardAttempts[0].text, `处理失败：${modelError}`);
  assert.equal(deliveredCards.length, 1);
  const [card] = deliveredCards;
  assert.equal(card.chatId, "chat-1");
  assert.equal(card.replyToMessageId, messageId);
  if (failDetailedCard) {
    assert.equal(card.text, "处理消息时发生错误，详情已记录，请稍后重试。");
    assert.equal(card.kind, "error");
  }
}

function createRuntime({
  claimInbound = async () => ({ duplicate: false }),
  sendInfoCardMessage = async () => null,
  ledgerEvents = [],
} = {}) {
  return {
    deliveryReceipts: {
      claimInbound,
      hasTurnStarted: () => false,
      recordSuppressed: async (payload) => {
        ledgerEvents.push(["suppressed", payload]);
      },
      recordGenerationFailure: async (payload) => {
        ledgerEvents.push(["generation-failed", payload]);
      },
    },
    recentInboundMessageIds: new Map(),
    sendInfoCardMessage,
  };
}

function buildEvent(messageId) {
  return {
    message: {
      message_id: messageId,
      chat_id: "chat-1",
    },
  };
}

function nextTick() {
  return new Promise((resolve) => setImmediate(resolve));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
