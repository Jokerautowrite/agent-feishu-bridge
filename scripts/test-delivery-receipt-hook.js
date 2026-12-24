#!/usr/bin/env node

const assert = require("node:assert/strict");
const { DeliveryReceiptHook, buildReceiptIds } = require("../src/app/delivery-receipt-hook");
const { deliverToFeishu } = require("../src/app/codex-event-service");
const { mapCodexMessageToImEvent } = require("../src/infra/codex/message-utils");

async function main() {
  const calls = [];
  const hook = new DeliveryReceiptHook({
    cliPath: "/test/ledger",
    ledgerPath: "/test/ledger.sqlite3",
    namespace: "codex",
    exec: async (command, args) => {
      calls.push({ command, args });
      return { stdout: "ok" };
    },
  });

  assert.deepStrictEqual(await hook.claimInbound({
    header: { event_id: "event-raw" },
    message: { message_id: "message-raw", chat_id: "recipient-raw" },
  }), { duplicate: false });
  assert.strictEqual(await hook.recordOutboundCompletion({
    inboundMessageId: "message-raw",
    providerReceipt: "provider-raw",
  }), true);
  assert.strictEqual(await hook.recordOutboundCompletion({
    inboundMessageId: "other-message",
  }), false);

  const serialized = JSON.stringify(calls);
  assert.ok(!serialized.includes("message-raw"));
  assert.ok(!serialized.includes("recipient-raw"));
  assert.ok(!serialized.includes("event-raw"));
  assert.ok(!serialized.includes("provider-raw"));
  assert.ok(calls[0].args.includes("append"));
  assert.ok(calls[1].args.includes("transition"));
  assert.deepStrictEqual(buildReceiptIds("message-raw", "codex"), buildReceiptIds("message-raw", "codex"));
  assert.strictEqual(buildReceiptIds("message-raw", "codex").runId.startsWith("codex-run-"), true);
  assert.strictEqual(buildReceiptIds("message-raw", "claude").runId.startsWith("claude-run-"), true);
  for (const invalid of [undefined, "", "Invalid Namespace"]) {
    assert.throws(() => buildReceiptIds("message-raw", invalid), /namespace/);
    assert.throws(() => new DeliveryReceiptHook({ ledgerPath: "/test/ledger.sqlite3", namespace: invalid }), /namespace/);
  }

  const duplicateHook = new DeliveryReceiptHook({
    cliPath: "/test/ledger",
    ledgerPath: "/test/ledger.sqlite3",
    namespace: "codex",
    exec: async () => {
      const error = new Error("exit 1");
      error.stderr = "duplicate or invalid delivery metadata";
      throw error;
    },
  });
  assert.deepStrictEqual(await duplicateHook.claimInbound({
    message: { message_id: "message-raw", chat_id: "recipient-raw" },
  }), { duplicate: true });

  const nonfatalHook = new DeliveryReceiptHook({
    cliPath: "/test/ledger",
    ledgerPath: "/test/ledger.sqlite3",
    namespace: "codex",
    exec: async () => {
      throw new Error("ledger unavailable");
    },
  });
  assert.deepStrictEqual(await nonfatalHook.claimInbound({
    message: { message_id: "message-raw" },
  }), { duplicate: false });
  assert.strictEqual(await nonfatalHook.recordOutboundCompletion({
    inboundMessageId: "message-raw",
    providerReceipt: "provider-raw",
  }), false);

  const terminalCalls = [];
  const terminalHook = new DeliveryReceiptHook({
    cliPath: "/test/ledger",
    ledgerPath: "/test/ledger.sqlite3",
    namespace: "codex",
    exec: async (_command, args) => terminalCalls.push(args),
  });
  assert.strictEqual(await terminalHook.recordGenerationFailure({
    inboundMessageId: "failed-message",
    failureClass: "model error",
  }), true);
  assert.ok(terminalCalls[0].includes("generation-error-model-error"));
  assert.strictEqual(await terminalHook.recordCancelled({
    inboundMessageId: "cancelled-message",
  }), true);
  assert.ok(terminalCalls[1].includes("skipped"));
  assert.ok(terminalCalls[1].includes("suppressed"));
  assert.strictEqual(await terminalHook.recordSuppressed({
    inboundMessageId: "ignored-message",
    reason: "no-turn",
  }), true);
  assert.ok(terminalCalls[2].includes("suppressed-no-turn"));

  const claudeCalls = [];
  const claudeHook = new DeliveryReceiptHook({
    cliPath: "/test/ledger",
    ledgerPath: "/test/ledger.sqlite3",
    namespace: "claude",
    exec: async (_command, args) => claudeCalls.push(args),
  });
  assert.deepStrictEqual(await claudeHook.claimInbound({
    message: { message_id: "message-raw", chat_id: "recipient-raw" },
  }), { duplicate: false });
  assert.ok(claudeCalls[0].join(" ").includes("claude-run-"));
  assert.ok(claudeCalls[0].join(" ").includes("claude-reply-"));
  assert.equal(await claudeHook.recordOutboundCompletion({
    inboundMessageId: "message-raw",
    providerReceipt: "provider-raw",
  }), true);
  assert.ok(claudeCalls[1].join(" ").includes("claude-run-"));
  assert.deepStrictEqual(mapCodexMessageToImEvent({
    method: "turn/cancelled",
    params: { threadId: "thread-cancel", turnId: "turn-cancel" },
  }), {
    type: "im.run_state",
    payload: {
      threadId: "thread-cancel",
      turnId: "turn-cancel",
      state: "cancelled",
    },
  });

  const receiptEvents = [];
  const runtime = {
    config: {
      feishuStreamingOutput: true,
      feishuCardKitStreaming: true,
    },
    pendingChatContextByThreadId: new Map([
      ["thread-ok", { messageId: "inbound-ok" }],
      ["thread-fail", { messageId: "inbound-fail" }],
      ["thread-unknown", { messageId: "inbound-unknown" }],
      ["thread-cancel", { messageId: "inbound-cancel" }],
    ]),
    upsertAssistantReplyCard: async ({ threadId, state }) => {
      if (threadId === "thread-fail" && state === "completed") {
        throw Object.assign(new Error("provider rejected"), { status: 403 });
      }
      if (threadId === "thread-unknown" && state === "completed") {
        throw new Error("response lost");
      }
      return { providerReceipt: "om-provider-confirmed" };
    },
    deliveryReceipts: {
      recordOutboundCompletion: async (payload) => receiptEvents.push(["sent", payload]),
      recordOutboundFailure: async (payload) => receiptEvents.push(["send-failed", payload]),
      recordOutboundUnknown: async (payload) => receiptEvents.push(["send-unknown", payload]),
      recordGenerationFailure: async (payload) => receiptEvents.push(["generation-failed", payload]),
      recordCancelled: async (payload) => receiptEvents.push(["cancelled", payload]),
    },
  };
  await deliverToFeishu(runtime, {
    type: "im.run_state",
    payload: { threadId: "thread-ok", turnId: "turn-ok", chatId: "chat", state: "completed" },
  });
  assert.deepStrictEqual(receiptEvents[0], ["sent", {
    inboundMessageId: "inbound-ok",
    providerReceipt: "om-provider-confirmed",
  }]);
  await assert.rejects(deliverToFeishu(runtime, {
    type: "im.run_state",
    payload: { threadId: "thread-fail", turnId: "turn-fail", chatId: "chat", state: "completed" },
  }), /provider rejected/);
  assert.equal(receiptEvents[1][0], "send-failed");
  await deliverToFeishu(runtime, {
    type: "im.run_state",
    payload: { threadId: "thread-fail", turnId: "turn-fail", chatId: "chat", state: "failed" },
  });
  assert.equal(receiptEvents[2][0], "generation-failed");
  await deliverToFeishu(runtime, {
    type: "im.run_state",
    payload: { threadId: "thread-cancel", turnId: "turn-cancel", chatId: "chat", state: "cancelled" },
  });
  assert.equal(receiptEvents[3][0], "cancelled");
  await assert.rejects(deliverToFeishu(runtime, {
    type: "im.run_state",
    payload: { threadId: "thread-unknown", turnId: "turn-unknown", chatId: "chat", state: "completed" },
  }), /response lost/);
  assert.equal(receiptEvents[4][0], "send-unknown");

  console.log("delivery receipt hook fixtures ok");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
