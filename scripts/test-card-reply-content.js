#!/usr/bin/env node

const assert = require("node:assert/strict");
const {
  buildCardKitFooter,
  buildCardKitFinalCard,
  buildLegacyReplyCard,
  disposeReplyRunState,
  flushAssistantReplyCardNow,
  refreshStreamingStatus,
  openCardKitCircuit,
  resolveReplyCardEffort,
  resolveReplyCardModel,
  shouldUseCardKitReply,
  sliceFixedVisualTail,
  upsertAssistantReplyCard,
} = require("../src/presentation/card/card-service");
const { deliverToFeishu, handleCodexMessage } = require("../src/app/codex-event-service");
const { classifyLocalAttachment, inferFeishuFileType } = require("../src/shared/media-types");

function createRuntime() {
  const runtime = {
    activeTurnIdByThreadId: new Map(),
    activeTurnStartedAtByThreadId: new Map(),
    activeTurnLastActivityAtByThreadId: new Map(),
    currentRunKeyByThreadId: new Map(),
    replyCardByRunKey: new Map(),
    pendingChatContextByThreadId: new Map(),
    replyFlushTimersByRunKey: new Map(),
    replyFlushInFlightByRunKey: new Map(),
    replyFlushQueuedByRunKey: new Set(),
    cardKitCircuitOpenUntil: 0,
    cardKitCircuitLastReason: "",
    latestTokenUsageByThreadId: new Map(),
    toolItemIdsByRunKey: new Map(),
    toolTraceByRunKey: new Map(),
    reasoningTraceByRunKey: new Map(),
    bindingKeyByThreadId: new Map(),
    workspaceRootByThreadId: new Map(),
    config: {
      feishuStreamingOutput: true,
      feishuCardKitStreaming: true,
      cardKitFailureCooldownMs: 300000,
      defaultCodexModel: "gpt-5.5",
      defaultCodexEffort: "medium",
    },
  };
  runtime.setReplyCardEntry = (runKey, entry) => {
    runtime.replyCardByRunKey.set(runKey, entry);
  };
  runtime.setCurrentRunKeyForThread = (threadId, runKey) => {
    runtime.currentRunKeyByThreadId.set(threadId, runKey);
  };
  runtime.upsertAssistantReplyCard = (payload) => upsertAssistantReplyCard(runtime, payload);
  runtime.resolveWorkspaceRootForThread = (threadId) => runtime.workspaceRootByThreadId.get(threadId) || "";
  runtime.getCodexParamsForWorkspace = () => ({ model: "", effort: "" });
  runtime.pruneRuntimeMapSizes = () => {};
  return runtime;
}

function collectCardText(value) {
  if (!value || typeof value !== "object") return "";
  const parts = [];
  if (typeof value.content === "string") parts.push(value.content);
  if (typeof value.text?.content === "string") parts.push(value.text.content);
  for (const key of ["elements", "columns"]) {
    for (const child of Array.isArray(value[key]) ? value[key] : []) {
      parts.push(collectCardText(child));
    }
  }
  return parts.filter(Boolean).join("\n");
}

async function testCompletedSnapshotPromotesPreviousTextToProcessPanel() {
  const runtime = createRuntime();
  const base = {
    threadId: "thread-1",
    turnId: "turn-1",
    chatId: "chat-1",
    state: "streaming",
    deferFlush: true,
  };

  const processText = "I am checking files before preparing the final answer.";
  const answerText = "结论是：\n\n- Body keeps the final answer\n- Process moves to the panel";

  await upsertAssistantReplyCard(runtime, {
    ...base,
    text: processText,
    mode: "delta",
  });
  await upsertAssistantReplyCard(runtime, {
    ...base,
    text: answerText,
    mode: "delta",
  });
  await upsertAssistantReplyCard(runtime, {
    ...base,
    text: answerText,
    mode: "completed_snapshot",
  });

  const entry = runtime.replyCardByRunKey.get("thread-1:turn-1");
  assert.ok(entry, "reply entry should exist");
  assert.strictEqual(entry.answerText, answerText);
  assert.match(entry.processText, /checking files/);
  assert.doesNotMatch(entry.answerText, /checking files/);
}

async function testReplyCardsUseCapturedRequestModel() {
  const runtime = createRuntime();
  assert.equal(resolveReplyCardEffort(runtime, { threadId: "unbound" }), "",
    "do not report the bind-time default as the actual effort of an unknown turn");
  runtime.bindingKeyByThreadId.set("thread-model", "binding-model");
  runtime.workspaceRootByThreadId.set("thread-model", "/workspace/model");
  runtime.getCodexParamsForWorkspace = () => ({ model: "gpt-5.6-sol", effort: "xhigh" });

  await upsertAssistantReplyCard(runtime, {
    threadId: "thread-model",
    turnId: "turn-model",
    chatId: "chat-model",
    text: "模型显示测试",
    state: "streaming",
    deferFlush: true,
  });

  const entry = runtime.replyCardByRunKey.get("thread-model:turn-model");
  assert.ok(entry, "reply entry should exist");
  assert.strictEqual(entry.model, "gpt-5.6-sol");
  assert.strictEqual(entry.effort, "xhigh");

  runtime.getCodexParamsForWorkspace = () => ({ model: "gpt-5.6-terra", effort: "high" });
  assert.strictEqual(
    resolveReplyCardModel(runtime, entry),
    "gpt-5.6-sol",
    "reply card should keep the model used when this turn started"
  );
  assert.strictEqual(
    resolveReplyCardEffort(runtime, entry),
    "xhigh",
    "reply card should keep the effort used when this turn started"
  );

  const cardKitFooter = buildCardKitFooter(runtime, entry);
  const footerText = cardKitFooter.map((el) => el.content || "").join("\n");
  assert.match(footerText, /gpt-5\.6-sol/);
  assert.match(footerText, /强度 xhigh/);
  assert.doesNotMatch(footerText, /gpt-5\.5/);
  assert.doesNotMatch(footerText, /强度 high/);

  const legacyCard = buildLegacyReplyCard(runtime, "thread-model:turn-model", entry);
  const legacyFooter = legacyCard.body.elements
    .map((element) => element?.content || element?.text?.content || "")
    .join("\n");
  assert.ok(legacyFooter.includes("gpt-5\\.6-sol"));
  assert.ok(legacyFooter.includes("强度 xhigh"));
  assert.ok(!legacyFooter.includes("gpt-5\\.5"));
}

async function testTerminalStateClosesCurrentStreamingCardAfterTurnIdMismatch() {
  const runtime = createRuntime();
  const sentCards = [];
  runtime.config.feishuCardKitStreaming = false;
  runtime.requireFeishuAdapter = () => ({
    async sendInteractiveCard({ card }) {
      sentCards.push(card);
      return { data: { message_id: "message-terminal" } };
    },
    async patchInteractiveCard({ card }) {
      sentCards.push(card);
      return {};
    },
  });
  runtime.clearPendingReactionForThread = async () => {};
  runtime.disposeReplyRunState = () => {};
  await upsertAssistantReplyCard(runtime, {
    threadId: "thread-terminal",
    turnId: "turn-streaming",
    chatId: "chat-terminal",
    text: "等待完成状态",
    state: "streaming",
    deferFlush: true,
  });
  await upsertAssistantReplyCard(runtime, {
    threadId: "thread-terminal",
    turnId: "turn-completed",
    chatId: "chat-terminal",
    state: "completed",
    deferFlush: true,
  });

  assert.strictEqual(sentCards.length, 1);
  const completedFooter = (sentCards.at(-1)?.body?.elements || [])
    .map((element) => element?.content || element?.text?.content || "")
    .join("\n");
  assert.ok(completedFooter.includes("已完成"));
  assert.strictEqual(runtime.replyCardByRunKey.has("thread-terminal:turn-completed"), false);
}

async function testStreamingRunStateCreatesCardKitCardBeforeAssistantText() {
  const runtime = createRuntime();
  const cards = [];
  runtime.requireFeishuAdapter = () => ({
    async createCardEntity({ card }) {
      cards.push(card);
      return "card-early";
    },
    async sendCardByCardId() {
      return { data: { message_id: "message-early" } };
    },
    async updateCardKitCard() {},
    async streamCardContent() {},
  });
  runtime.clearPendingReactionForThread = async () => {};
  runtime.disposeReplyRunState = () => {};

  await deliverToFeishu(runtime, {
    type: "im.run_state",
    payload: {
      threadId: "thread-early",
      turnId: "turn-early",
      chatId: "chat-early",
      state: "streaming",
    },
  });
  await flushAssistantReplyCardNow(runtime, {
    threadId: "thread-early",
    turnId: "turn-early",
  });

  assert.equal(cards.length, 1);
  assert.match(collectCardText(cards[0].body), /已收到，正在分析和执行/);
  assert.equal(cards[0].body.elements[1].expanded, true);
}

async function testPublicReasoningSummaryAppearsInCardKitPanel() {
  const runtime = createRuntime();
  const cards = [];
  runtime.requireFeishuAdapter = () => ({
    async createCardEntity({ card }) {
      cards.push(card);
      return "card-reasoning";
    },
    async sendCardByCardId() {
      return { data: { message_id: "message-reasoning" } };
    },
    async updateCardKitCard() {},
    async streamCardContent() {},
  });
  runtime.clearPendingReactionForThread = async () => {};
  runtime.disposeReplyRunState = () => {};

  handleCodexMessage(runtime, {
    method: "item/completed",
    params: {
      threadId: "thread-reasoning",
      turnId: "turn-reasoning",
      item: {
        id: "reasoning-1",
        type: "reasoning",
        text: "先核对当前运行状态，再根据证据决定是否需要重启。",
      },
    },
  });

  const trace = runtime.reasoningTraceByRunKey.get("thread-reasoning:turn-reasoning");
  assert.deepEqual(trace, [{
    itemId: "reasoning-1",
    summary: "先核对当前运行状态，再根据证据决定是否需要重启。",
  }]);
  runtime.toolItemIdsByRunKey.set("thread-reasoning:turn-reasoning", new Set(["command-1"]));
  runtime.toolTraceByRunKey.set("thread-reasoning:turn-reasoning", [
    "完成：命令执行：systemctl --user show codex-feishu-bot.service",
  ]);

  await upsertAssistantReplyCard(runtime, {
    threadId: "thread-reasoning",
    turnId: "turn-reasoning",
    chatId: "chat-reasoning",
    text: "已收到，正在分析和执行。",
    state: "streaming",
    deferFlush: true,
  });
  await flushAssistantReplyCardNow(runtime, {
    threadId: "thread-reasoning",
    turnId: "turn-reasoning",
  });

  assert.equal(cards.length, 1);
  const toolPanel = cards[0].body.elements[0].elements[0].content;
  const thinkingPanel = cards[0].body.elements[1].elements[0].content;
  assert.match(toolPanel, /命令执行/);
  assert.doesNotMatch(thinkingPanel, /启动判断|收口判断|思考量/);
  assert.match(thinkingPanel, /先核对当前运行状态/);
  assert.doesNotMatch(thinkingPanel, /实际执行记录/);
  assert.doesNotMatch(thinkingPanel, /命令执行/);
}

function testAttachmentClassification() {
  assert.strictEqual(classifyLocalAttachment("chart.png"), "image");
  assert.strictEqual(classifyLocalAttachment("voice.opus"), "audio");
  assert.strictEqual(classifyLocalAttachment("report.pdf"), "file");
  assert.strictEqual(inferFeishuFileType("report.pdf"), "pdf");
  assert.strictEqual(inferFeishuFileType("deck.pptx"), "ppt");
}

function testCardKitCircuitBreakerRecoversAfterCooldown() {
  const runtime = createRuntime();
  const entry = { fallbackUsed: false };
  assert.strictEqual(shouldUseCardKitReply(runtime, entry, 1000), true);

  const openUntil = openCardKitCircuit(runtime, new Error("cardid is invalid"), 1000);
  assert.strictEqual(openUntil, 301000);
  assert.strictEqual(runtime.cardKitCircuitLastReason, "cardid is invalid");
  assert.strictEqual(shouldUseCardKitReply(runtime, entry, 300999), false);
  assert.strictEqual(shouldUseCardKitReply(runtime, entry, 301000), true);
}

function createCardKitFixture(adapterOverrides = {}) {
  const runtime = createRuntime();
  const calls = [];
  const adapter = {
    async createCardEntity({ card }) {
      const cardId = `card-${calls.filter(({ op }) => op === "create").length + 1}`;
      calls.push({ op: "create", cardId, card });
      return cardId;
    },
    async sendCardByCardId({ cardId }) { return { data: { message_id: `message-${cardId}` } }; },
    async setCardStreamingMode(args) { calls.push({ op: "settings", ...args }); },
    async updateCardKitCard(args) { calls.push({ op: "update", ...args }); },
    async streamCardContent(args) { calls.push({ op: "stream", ...args }); },
    ...adapterOverrides,
  };
  runtime.assistantDeltaSeenByRunKey = new Map();
  runtime.requireFeishuAdapter = () => adapter;
  runtime.clearPendingReactionForThread = async () => {};
  runtime.disposeReplyRunState = (key, threadId) => disposeReplyRunState(runtime, key, threadId);
  return { runtime, adapter, calls };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function createCardRun(runtime, name) {
  const context = { threadId: `thread-${name}`, turnId: `turn-${name}`, chatId: `chat-${name}` };
  const key = `${context.threadId}:${context.turnId}`;
  return {
    ...context,
    key,
    get entry() { return runtime.replyCardByRunKey.get(key); },
    write: (text, options = {}) => upsertAssistantReplyCard(runtime, {
      ...context, text, state: "streaming", deferFlush: true, ...options,
    }),
    flush: () => flushAssistantReplyCardNow(runtime, context),
  };
}

function testCollapsedTableStaysMarkdown() {
  const table = "| Key | Value |\n| --- | --- |\n| Example | 123 |";
  const entry = { state: "completed", threadId: "t", turnId: "a", startedAt: Date.now() };
  const render = (answer) => buildCardKitFinalCard(createRuntime(), entry, { answer }).body.elements;
  const elements = render(`Intro\n\n${table}\n\n${"Details. ".repeat(80)}\n\nConclusion: Done`);
  const panel = elements.find((el) => el.tag === "collapsible_panel" && /输出结果/.test(el.header.title.content));
  assert.ok(panel);
  assert.doesNotMatch(JSON.stringify(panel), /"tag":"table"/);
  assert.ok(collectCardText(panel).includes(table));
  assert.ok(render(table).some((el) => el.tag === "table"));
}

async function testCardKitRejectedUpdateKeepsOneMessage() {
  const { runtime, adapter, calls } = createCardKitFixture();
  const run = createCardRun(runtime, "unsupported");
  await run.write("开始");
  await run.flush();
  const original = run.entry.cardKitCardId;
  const update = adapter.updateCardKitCard;
  let rejected = false;
  adapter.updateCardKitCard = async (args) => {
    await update(args);
    if (!rejected) {
      rejected = true;
      throw new Error("Feishu card.update failed: 10002 type of element is not supported");
    }
  };
  const result = await run.write("，最终内容", { state: "completed" });
  assert.equal(result.providerReceipt, `message-${original}`);
  assert.deepEqual(calls.map(({ op }) => op), ["create", "settings", "update", "update"]);
  assert.ok(calls.every(({ cardId }) => cardId === original));
  assert.equal(calls.at(-1).sequence, 3);
  assert.deepEqual(calls.at(-1).card.body.elements.map(({ tag }) => tag), ["markdown"]);
  assert.match(collectCardText(calls.at(-1).card.body), /最终内容/);
  assert.equal(runtime.cardKitCircuitOpenUntil, 0);
}

async function testLegacyDeliveryStaysOnFirstMessage() {
  const { runtime, adapter } = createCardKitFixture();
  const run = createCardRun(runtime, "legacy");
  const ops = [];
  adapter.createCardEntity = async () => { ops.push("create"); throw new Error("creation rejected"); };
  adapter.sendInteractiveCard = async () => { ops.push("send"); return { data: { message_id: "legacy" } }; };
  adapter.patchInteractiveCard = async ({ messageId }) => ops.push(`patch:${messageId}`);
  await run.write("开始");
  await run.flush();
  runtime.cardKitCircuitOpenUntil = 0;
  const result = await run.write("完成", { state: "completed" });
  assert.equal(result.providerReceipt, "legacy");
  assert.deepEqual(ops, ["create", "send", "patch:legacy"]);
  assert.equal(shouldUseCardKitReply(runtime, { messageId: "legacy" }), false);
}

async function testRejectedEditsDoNotPostAnotherCard() {
  const { runtime, adapter, calls } = createCardKitFixture();
  const run = createCardRun(runtime, "edit-rejected");
  await run.write("开始");
  await run.flush();
  const messageId = run.entry.messageId;
  const edits = [];
  const texts = [];
  adapter.updateCardKitCard = async () => { throw new Error("10002 invalid layout"); };
  adapter.patchInteractiveCard = async (args) => {
    edits.push(args.messageId);
    throw new Error("edit rejected");
  };
  adapter.sendTextMessage = async (args) => {
    texts.push(args);
    return { data: { message_id: "text-receipt" } };
  };
  const result = await run.write("，收尾", { state: "completed" });
  assert.equal(calls.filter(({ op }) => op === "create").length, 1);
  assert.deepEqual(edits, [messageId]);
  assert.deepEqual(texts, [{ chatId: run.chatId, text: "开始，收尾", replyToMessageId: messageId }]);
  assert.deepEqual(result, { providerReceipt: "text-receipt" });
  assert.equal(run.entry, undefined);
}

async function testCardKitTimeoutIsLocalAndPatchesOriginalMessage() {
  const { runtime, adapter, calls } = createCardKitFixture();
  const first = createCardRun(runtime, "expired");
  const other = createCardRun(runtime, "healthy");
  for (const run of [first, other]) {
    await run.write("开始");
    await run.flush();
  }
  adapter.patchInteractiveCard = async (args) => calls.push({ op: "patch", ...args });
  const expired = first.entry.cardKitCardId;
  const healthy = other.entry.cardKitCardId;
  for (const operation of ["streamCardContent", "setCardStreamingMode", "updateCardKitCard"]) {
    const original = adapter[operation];
    adapter[operation] = async (args) => {
      await original(args);
      if (args.cardId === expired) {
        throw new Error("Feishu CardKit failed: 200850 card streaming timeout");
      }
    };
  }
  await first.write("，继续处理");
  await first.flush();
  assert.equal(first.entry.messageId, `message-${expired}`);
  assert.ok(first.entry.cardKitGeneration > 0);
  assert.deepEqual(calls.filter(({ cardId, sequence }) => cardId === expired && sequence)
    .map(({ op, sequence }) => [op, sequence]), [["stream", 1], ["settings", 2], ["update", 3]]);
  assert.equal(calls.at(-1).op, "patch");
  assert.equal(calls.at(-1).messageId, `message-${expired}`);
  assert.match(collectCardText(calls.at(-1).card.body), /开始，继续处理/);
  assert.equal(runtime.cardKitCircuitOpenUntil, 0);
  assert.equal(runtime.cardKitCircuitLastReason, "");
  await other.write("，仍在流式输出");
  await other.flush();
  assert.equal(calls.at(-1).op, "stream");
  assert.equal(calls.at(-1).cardId, healthy);
  const result = await first.write("，后续输出", { state: "completed" });
  assert.equal(result.providerReceipt, `message-${expired}`);
  assert.equal(calls.filter(({ op }) => op === "create").length, 2);
  assert.equal(calls.at(-1).op, "patch");
  assert.equal(calls.at(-1).messageId, `message-${expired}`);
  assert.match(collectCardText(calls.at(-1).card.body), /开始，继续处理，后续输出/);
}

async function testCardKitAgedCutoverAndTerminalRace() {
  const { runtime, adapter, calls } = createCardKitFixture();
  const run = createCardRun(runtime, "aged");
  await run.write("开头");
  await run.flush();
  const originalCard = run.entry.cardKitCardId;
  const stop = deferred();
  const enteredStop = deferred();
  const update = deferred();
  const enteredUpdate = deferred();
  const setMode = adapter.setCardStreamingMode;
  adapter.setCardStreamingMode = async (args) => {
    await setMode(args);
    enteredStop.resolve();
    return stop.promise;
  };
  const updateCard = adapter.updateCardKitCard;
  adapter.updateCardKitCard = async (args) => {
    await updateCard(args);
    enteredUpdate.resolve();
    return update.promise;
  };
  run.entry.cardKitCreatedAt -= 7.5 * 60 * 1000;
  const cutting = run.flush();
  await enteredStop.promise;
  assert.equal(run.entry.cardKitGeneration, 1);
  await run.write("切换期间的进度提示", { mode: "progress" });
  const completed = run.write("，收尾", { state: "completed", resetText: true });
  stop.resolve();
  await enteredUpdate.promise;
  const tail = run.write("，末尾一字");
  await run.write("迟到进度提示", { mode: "progress" });
  update.resolve();
  const receipts = await Promise.all([cutting, completed, tail]);
  const writes = calls.filter(({ sequence }) => sequence);
  assert.deepEqual(writes.map(({ op, sequence }) => [op, sequence]), [["settings", 1], ["update", 2], ["update", 3]]);
  assert.ok(writes.every(({ cardId }) => cardId === originalCard));
  assert.equal(writes[0].streamingMode, false);
  assert.equal(writes.at(-1).card.config.streaming_mode, false);
  assert.match(collectCardText(writes.at(-1).card.body), /开头，收尾，末尾一字/);
  assert.ok(receipts.every(({ providerReceipt }) => providerReceipt === `message-${originalCard}`));
  assert.equal(run.entry, undefined);
}

async function testCardKitContinuationFailurePreservesFinalCard() {
  const { runtime, adapter, calls } = createCardKitFixture();
  const run = createCardRun(runtime, "chunks");
  const text = Array.from({ length: 180 }, (_, i) => `第 ${i + 1} 段：${"这是用来验证分片续发的测试文本。".repeat(4)}`)
    .join("\n\n");
  let continuationCards = 0;
  const sentFiles = [];
  adapter.sendInteractiveCard = async () => {
    continuationCards += 1;
    return { data: { message_id: `message-chunk-${continuationCards}` } };
  };
  runtime.sendFileMessage = async (payload) => {
    sentFiles.push(payload);
    if (sentFiles.length === 1) throw new Error("synthetic attachment failure");
    return { data: { message_id: "message-md-1" } };
  };
  const result = await run.write(text, { state: "completed" });
  assert.deepEqual(result, { providerReceipt: "message-card-1" });
  assert.equal(continuationCards, 0, "must not send continuation cards for long answers");
  assert.equal(sentFiles.length, 1, "long answers (>16KB) attempt one native .md attachment");
  assert.equal(sentFiles[0].fileType, "stream");
  assert.equal(sentFiles[0].msgType, "file");
  assert.match(sentFiles[0].fileName, /^reply-.*\.md$/);
  const uploadedMd = sentFiles[0].fileBuffer.toString("utf8");
  assert.ok(!uploadedMd.includes("完整内容见下方 .md 附件"), "uploaded .md must not contain card footer notice");
  assert.ok(uploadedMd.includes("第 1 段：") && uploadedMd.includes("第 180 段："), "uploaded .md must preserve full text");
  assert.equal(runtime.cardKitCircuitOpenUntil, 0);
  assert.equal(run.entry, undefined, "attachment error must not block final card completion");
  assert.equal(calls.length, 1, "final card written once");
}

async function testLateCardKitAcknowledgmentsCannotTouchReplacementRun() {
  for (const rejectOldWrite of [false, true]) {
    const { runtime, adapter, calls } = createCardKitFixture();
    const run = createCardRun(runtime, "rebound");
    await run.write("旧内容");
    await run.flush();
    const oldEntry = run.entry;
    const oldWrite = deferred();
    adapter.streamCardContent = () => oldWrite.promise;
    await run.write("，旧尾字");
    const oldFlush = run.flush();
    runtime.disposeReplyRunState(run.key, run.threadId);
    await run.write("新内容");
    const create = adapter.createCardEntity;
    const newCreate = deferred();
    adapter.createCardEntity = async (args) => {
      await newCreate.promise;
      return create(args);
    };
    const replacement = run.entry;
    const newFlush = run.flush();
    const newInFlight = runtime.replyFlushInFlightByRunKey.get(run.key);
    if (rejectOldWrite) oldWrite.reject({ code: 200850 });
    else oldWrite.resolve();
    await oldFlush;
    assert.equal(run.entry, replacement);
    assert.equal(oldEntry.cardKitLastStreamedText, "旧内容");
    assert.equal(runtime.replyFlushInFlightByRunKey.get(run.key), newInFlight);
    assert.equal(runtime.cardKitCircuitOpenUntil, 0);
    newCreate.resolve();
    await newFlush;
    assert.notEqual(run.entry.cardKitCardId, oldEntry.cardKitCardId);
    assert.match(collectCardText(calls.at(-1).card.body), /新内容/);
  }
}

async function testContextFooterWarnings() {
  const runtime = createRuntime();
  const threadId = "thread-context";
  await upsertAssistantReplyCard(runtime, {
    threadId,
    turnId: "turn-context",
    chatId: "chat-context",
    text: "上下文提醒测试",
    state: "streaming",
    deferFlush: true,
  });
  const entry = runtime.replyCardByRunKey.get(`${threadId}:turn-context`);
  assert.ok(entry, "reply entry should exist");

  runtime.latestTokenUsageByThreadId.set(threadId, {
    modelContextWindow: 200000,
    last: {
      inputTokens: 140000,
      outputTokens: 1,
      totalTokens: 140000,
    },
  });
  const footerText1 = buildCardKitFooter(runtime, entry).map((el) => el.content || "").join("\n");
  assert.match(footerText1, /cus-progress-yellow/);
  assert.match(footerText1, /\(70%\)/);

  runtime.latestTokenUsageByThreadId.set(threadId, {
    modelContextWindow: 200000,
    last: {
      inputTokens: 180000,
      outputTokens: 1,
      totalTokens: 180000,
    },
  });
  const footerText2 = buildCardKitFooter(runtime, entry).map((el) => el.content || "").join("\n");
  assert.match(footerText2, /cus-progress-red/);
  assert.match(footerText2, /\(90%\)/);
}

function testLongCompletedOutputUsesConfiguredFallbackPercent() {
  const runtime = createRuntime();
  runtime.config.outputVisibleTailPercent = 10;
  const paragraphs = Array.from({ length: 20 }, (_, index) => (
    `第 ${index + 1} 段：这是用于验证输出折叠效果的正文内容，默认收起前面的大部分分析，只保留结尾重点。`
  ));
  const answerText = paragraphs.join("\n\n");
  const entry = {
    threadId: "thread-output-collapse",
    turnId: "turn-output-collapse",
    chatId: "chat-output-collapse",
    state: "completed",
    answerText,
    startedAt: Date.now() - 1000,
  };
  const card = buildCardKitFinalCard(runtime, entry);
  const outputPanel = card.body.elements[2];
  const visibleTail = card.body.elements[3];
  assert.strictEqual(outputPanel.tag, "collapsible_panel");
  assert.strictEqual(outputPanel.expanded, false);
  assert.match(outputPanel.header.title.content, /输出结果/);
  assert.strictEqual(outputPanel.elements[0].background_style, "cus-body-bg");
  const collapsedText = outputPanel.elements[0].columns[0].elements[0].content;
  assert.match(collapsedText, /第 1 段/);
  assert.doesNotMatch(collapsedText, /第 20 段/);
  assert.match(visibleTail.columns[0].elements[0].content, /第 20 段/);
}

function testLongCompletedOutputShowsSemanticConclusion() {
  const runtime = createRuntime();
  const answerText = [
    ...Array.from({ length: 20 }, (_, index) => `分析 ${index + 1}：这里是较长的调查和验证内容，用于占据正文的大部分篇幅，并验证当前实现是否符合预期。`),
    "最终结论：只显示这一段和后面的操作建议，不再机械地固定显示最后 20%。",
    "下一步：确认样式后启用到正式飞书桥。",
  ].join("\n\n");
  const card = buildCardKitFinalCard(runtime, {
    threadId: "thread-smart-conclusion",
    turnId: "turn-smart-conclusion",
    chatId: "chat-smart-conclusion",
    state: "completed",
    answerText,
  });
  const visibleTail = card.body.elements[3].columns[0].elements[0].content;
  assert.match(visibleTail, /^最终结论/);
  assert.match(visibleTail, /下一步/);
  assert.doesNotMatch(visibleTail, /分析 12/);
}

async function testLongAnswerBetweenBodyCapAndHighThresholdStillSendsAttachment() {
  const { runtime } = createCardKitFixture();
  runtime.config.finalAnswerFileThresholdBytes = 65536;
  const run = createCardRun(runtime, "gap-20kb");
  const text = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 段：${"二十千字节边界验证内容。".repeat(4)}`)
    .join("\n\n");
  const byteLength = Buffer.byteLength(text, "utf8");
  assert.ok(byteLength > 16384 && byteLength <= 65536, `fixture must be in (16KB, 64KB], got ${byteLength}`);

  const sentFiles = [];
  runtime.sendFileMessage = async (payload) => {
    sentFiles.push(payload);
    return { data: { message_id: "message-md-gap" } };
  };
  await run.write(text, { state: "completed" });
  assert.equal(sentFiles.length, 1, "truncated answer (20KB <= 65536 threshold) must still send .md attachment");
  assert.match(sentFiles[0].fileName, /^reply-.*\.md$/);
  assert.equal(sentFiles[0].fileType, "stream");
  assert.equal(sentFiles[0].msgType, "file");
  const uploadedMd = sentFiles[0].fileBuffer.toString("utf8");
  assert.ok(!uploadedMd.includes("完整内容见下方 .md 附件"));
  assert.ok(uploadedMd.includes("第 1 段：") && uploadedMd.includes("第 120 段："));
  assert.equal(run.entry, undefined);
}

async function testLongAnswerFallbackSendsRemainingChunksWhenAttachmentFailsOrMissing() {
  const text = Array.from({ length: 260 }, (_, i) => `第 ${i + 1} 段：${"这是用来验证附件失败文本兜底的正文。".repeat(4)}`)
    .join("\n\n");
  assert.ok(Buffer.byteLength(text, "utf8") > 32768);

  // Case 1: sendFileMessage throws -> runtime.sendTextMessage fallback (partial failure does not block later chunks)
  {
    const { runtime } = createCardKitFixture();
    const run = createCardRun(runtime, "fallback-throw");
    const fallbackTexts = [];
    runtime.sendFileMessage = async () => { throw new Error("synthetic upload error"); };
    runtime.sendTextMessage = async (payload) => {
      fallbackTexts.push(payload);
      if (fallbackTexts.length === 1) throw new Error("synthetic first chunk failure");
    };
    const result = await run.write(text, { state: "completed" });
    assert.deepEqual(result, { providerReceipt: "message-card-1" });
    assert.ok(fallbackTexts.length >= 2, `expected multi-chunk fallback, got ${fallbackTexts.length}`);
    assert.ok(fallbackTexts.some((m) => m.text.includes(".md 附件发送失败")), "fallback must explain attachment failure");
    assert.ok(fallbackTexts.some((m) => m.text.includes("第 260 段：")), "fallback must deliver tail continuation");
    assert.equal(run.entry, undefined, "partial fallback failure must not abort disposal");
  }

  // Case 2: sendFileMessage unavailable -> adapter.sendTextMessage fallback
  {
    const { runtime, adapter } = createCardKitFixture();
    const run = createCardRun(runtime, "fallback-missing");
    const fallbackTexts = [];
    adapter.sendTextMessage = async (payload) => { fallbackTexts.push(payload); };
    await run.write(text, { state: "completed" });
    assert.ok(fallbackTexts.length >= 2, "missing sendFileMessage must trigger adapter text fallback");
    assert.ok(fallbackTexts.some((m) => m.text.includes("未配置 .md 附件发送")));
    assert.ok(fallbackTexts.some((m) => m.text.includes("第 260 段：")));
    assert.equal(run.entry, undefined);
  }
}

async function testUntruncatedAnswerAboveThresholdStillSendsAttachment() {
  const { runtime } = createCardKitFixture();
  runtime.config.finalAnswerFileThresholdBytes = 4096;
  const run = createCardRun(runtime, "below-cap-above-threshold");
  const text = Array.from({ length: 40 }, (_, i) => `条目 ${i + 1}：${"未截断但超过附件阈值的文本。".repeat(3)}`)
    .join("\n\n");
  const bytes = Buffer.byteLength(text, "utf8");
  assert.ok(bytes > 4096 && bytes <= 16384, `expected (4KB, 16KB], got ${bytes}`);
  const sentFiles = [];
  runtime.sendFileMessage = async (payload) => {
    sentFiles.push(payload);
    return { data: { message_id: "message-md-untruncated" } };
  };
  await run.write(text, { state: "completed" });
  assert.equal(sentFiles.length, 1, "answer exceeding low threshold without truncation must still send .md attachment");
  assert.match(sentFiles[0].fileName, /^reply-.*\.md$/);
  const uploadedMd = sentFiles[0].fileBuffer.toString("utf8");
  assert.equal(uploadedMd, text.trim());
  assert.ok(!uploadedMd.includes("完整内容见下方 .md 附件"));
}

function testPrivateProcessDisplayGroupGuard() {
  const secretTrace = [{ itemId: "r1", summary: "敏感推理片段-XYZ" }];
  const runtimeWithGetChatType = createRuntime();
  runtimeWithGetChatType.config.groupCardReasoningMode = "none";
  runtimeWithGetChatType.getChatType = () => "group";
  runtimeWithGetChatType.reasoningTraceByRunKey.set("thread-g:turn-g", secretTrace);

  const cardByEntryChatType = buildCardKitFinalCard(runtimeWithGetChatType, {
    threadId: "thread-g",
    turnId: "turn-g",
    chatId: "chat-g",
    chatType: "group",
    state: "completed",
    answerText: "最终答复",
    processText: "内部思考内容-ABC",
  });
  assert.doesNotMatch(collectCardText(cardByEntryChatType.body), /敏感推理片段-XYZ|内部思考内容-ABC/);

  const legacyByEntryChatType = buildLegacyReplyCard(runtimeWithGetChatType, "thread-g:turn-g", {
    threadId: "thread-g",
    turnId: "turn-g",
    chatId: "chat-g",
    chatType: "group",
    state: "completed",
    answerText: "最终答复",
    processText: "内部思考内容-ABC",
  });
  assert.doesNotMatch(collectCardText(legacyByEntryChatType.body), /敏感推理片段-XYZ|内部思考内容-ABC/);

  const cardByGetChatType = buildCardKitFinalCard(runtimeWithGetChatType, {
    threadId: "thread-g",
    turnId: "turn-g",
    chatId: "chat-g",
    state: "completed",
    answerText: "最终答复",
    processText: "内部思考内容-ABC",
  });
  assert.doesNotMatch(collectCardText(cardByGetChatType.body), /敏感推理片段-XYZ|内部思考内容-ABC/);
}


function countVisualRowsForTest(text, visualCols = 64) {
  if (!text) return 0;
  return text.split("\n").reduce((sum, line) => {
    if (!line) return sum + 1;
    let cols = 0;
    for (const ch of line) {
      const cp = ch.codePointAt(0);
      if (/\p{M}|\u200D|\uFE0E|\uFE0F/u.test(ch) || cp <= 0x1f) continue;
      cols += cp >= 0x1100 && (
        cp <= 0x115f || (cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f)
        || (cp >= 0x3250 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0xa4c6)
        || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff)
        || (cp >= 0xfe30 && cp <= 0xfe6b) || (cp >= 0xff01 && cp <= 0xff60)
        || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)
      ) ? 2 : 1;
    }
    return sum + Math.max(1, Math.ceil(cols / visualCols));
  }, 0);
}

function testStreamingReasoningFixedVisualHeightZeroJitter() {
  const maxLines = 12;
  const chunks = [
    "### 第一阶段：排查配置\n",
    "先读取服务单元和环境变量，确认 5 个桥实例的配置差异。\n\n",
    "```bash\nsystemctl --user status agent-bridge-codex\n```\n",
    "- 核对 `task-progress` 面板在私聊下是否启用\n",
    "- 核对 `append_delta` 增量空白是否完整保留\n\n",
  ];
  for (let i = 1; i <= 45; i += 1) {
    chunks.push(`步骤 ${i}：检查第 ${i} 段推理流式刷新时的视觉高度，混合 ASCII token_${i} 与中文🧪说明。${i % 3 === 0 ? "\n\n" : "\n"}`);
  }
  let acc = "";
  let prevRows = 0;
  let reachedMax = false;
  for (let i = 0; i < chunks.length; i += 1) {
    acc += chunks[i];
    const frame = sliceFixedVisualTail(acc, { maxLines, maxChars: 1200 });
    assert.ok(!frame.includes("```"), "streaming reasoning must strip code fences");
    assert.ok(!/^### /m.test(frame), "streaming reasoning must neutralize headings");
    assert.ok(!frame.startsWith("\n"), "streaming reasoning must not start with blank line");
    assert.ok(Buffer.from(frame).toString("utf8") === frame, "valid UTF-8 with no broken surrogates");
    const rows = countVisualRowsForTest(frame, 64);
    assert.ok(rows <= maxLines, `frame ${i} exceeded maxLines: ${rows} > ${maxLines}`);
    if (reachedMax) {
      assert.equal(rows, maxLines, `frame ${i} jittered after reaching maxLines: ${rows} !== ${maxLines}`);
    } else {
      assert.ok(rows >= prevRows, `frame ${i} shrank while growing: ${rows} < ${prevRows}`);
      if (rows === maxLines) reachedMax = true;
    }
    prevRows = rows;
  }
  assert.equal(reachedMax, true, "stream must reach locked maxLines");
}

async function testOpenCodeCommandHeartbeat() {
  const rt = createRuntime();
  rt.backend = "opencode";
  rt.resolveChatType = () => "p2p";
  rt.clearPendingReactionForThread = async () => {};
  const updates = [];
  let sent = 0;
  rt.requireFeishuAdapter = () => ({
    async createCardEntity() { return "card"; },
    async sendCardByCardId() { sent++; return { data: { message_id: "original" } }; },
    async updateCardKitCard({ card }) { updates.push(card); },
  });
  const now = Date.now();
  rt.activeTurnIdByThreadId.set("task", "turn");
  rt.activeTurnLastActivityAtByThreadId.set("task", now);
  rt.codex = { getTurnProgress: () => ({ command: true, waitingSince: now - 65000, queued: 2 }) };
  const base = { chatId: "chat", threadId: "task", turnId: "turn", state: "streaming" };
  await rt.upsertAssistantReplyCard({ ...base, deferFlush: true });
  await flushAssistantReplyCardNow(rt, base);
  await refreshStreamingStatus(rt, now);
  await refreshStreamingStatus(rt, now + 5000);
  assert.equal(updates.length, 1);
  assert.match(JSON.stringify(updates[0].header), /等待命令返回 1分05秒.*2 条引导待确认/);
  assert.equal(rt.activeTurnLastActivityAtByThreadId.get("task"), now);
  rt.activeTurnIdByThreadId.clear();
  await refreshStreamingStatus(rt, now + 90000);
  assert.equal(updates.length, 1);
  assert.equal(sent, 1);
}

async function testUnifiedFiveBridgeCardRendering() {
  for (const backend of ["antigravity", "claude", "codex", "opencode", "chuang-os"]) {
    const runtime = createRuntime();
    runtime.backend = backend;
    runtime.assistantDeltaSeenByRunKey = new Map();
    runtime.progressRunKeyByThreadId = new Map();
    runtime.pendingApprovalByThreadId = new Map();
    runtime.config.reasoningStreamMaxLines = 12;
    runtime.resolveChatType = () => "p2p";
    runtime.deliverToFeishu = (event) => deliverToFeishu(runtime, event);
    runtime.upsertAssistantReplyCard = (params) => upsertAssistantReplyCard(runtime, params);
    runtime.clearPendingReactionForThread = async () => {};
    runtime.disposeReplyRunState = () => {};
    runtime.requireFeishuAdapter = () => ({
      async createCardEntity() { return "card-" + backend; },
      async sendCardByCardId() { return { data: { message_id: "msg-" + backend } }; },
      async setCardStreamingMode() {},
      async updateCardKitCard() {},
      async streamCardContent() {},
    });
    const threadId = "t-" + backend;
    const turnId = "u-" + backend;
    const chatId = "c-" + backend;
    runtime.pendingChatContextByThreadId.set(threadId, { chatId, chatType: "p2p" });
    handleCodexMessage(runtime, { method: "turn/started", params: { threadId, turnId } });
    handleCodexMessage(runtime, {
      method: "item/started",
      params: { threadId, turnId, item: { id: "tool-1", type: "mcpToolCall", name: "read_file", status: "started" } },
    });
    handleCodexMessage(runtime, {
      method: "item/completed",
      params: { threadId, turnId, item: { id: "tool-1", type: "mcpToolCall", name: "read_file", status: "completed" } },
    });
    handleCodexMessage(runtime, {
      method: "thread/tokenUsage/updated",
      params: {
        threadId,
        turnId,
        tokenUsage: {
          last: { inputTokens: 2000, outputTokens: 300, totalTokens: 12300 },
          modelContextWindow: 1000000,
          turnCache: { inputTokens: 12000, cachedInputTokens: 9600 },
        },
      },
    });
    handleCodexMessage(runtime, { method: "item/agentMessage/delta", params: { threadId, turnId, delta: "1. 算式：" } });
    handleCodexMessage(runtime, { method: "item/agentMessage/delta", params: { threadId, turnId, delta: " 17 × " } });
    handleCodexMessage(runtime, { method: "item/agentMessage/delta", params: { threadId, turnId, delta: "23 = 391\n2. 文件 [demo.txt](file:///tmp/demo.txt)" } });
    await new Promise((r) => setTimeout(r, 30));
    const runKey = `${threadId}:${turnId}`;
    const entry = runtime.replyCardByRunKey.get(runKey);
    assert.ok(entry, `${backend} must create reply card entry`);
    if (backend !== "codex") {
      assert.equal(entry.answerText, "1. 算式： 17 × 23 = 391\n2. 文件 [demo.txt](file:///tmp/demo.txt)");
    }
    const finalCard = buildCardKitFinalCard(runtime, { ...entry, state: "completed" }, null, runKey);
    const progressPanel = finalCard.body.elements.find((el) => el.tag === "collapsible_panel" && el.border?.color === "cus-panel-green");
    assert.ok(progressPanel && /任务进展/.test(progressPanel.header?.title?.content || ""), `${backend} must render 任务进展 green panel`);
    const allText = collectCardText(finalCard.body);
    assert.match(allText, /查看文件/, `${backend} must translate read_file label`);
    assert.match(allText, /📝 上下文/, `${backend} must render context progress bar`);
    assert.match(allText, /缓存命中 80%/, `${backend} must render cache hit rate`);
    assert.ok(allText.includes("`demo.txt`") && !allText.includes("file:///"), `${backend} must degrade file:/// link`);
  }
}

async function testGroupReplyProgressRespectsDeliveryMode() {
  for (const external of [true, false]) {
    const runtime = createRuntime();
    const sent = [];
    const receipts = [];
    const adapter = {
      async sendInteractiveCard() { sent.push("card"); return { data: { message_id: "card" } }; },
      async patchInteractiveCard() {},
      async sendTextMessage({ text }) { sent.push(text); return { data: { message_id: "text" } }; },
    };
    Object.assign(runtime, {
      backend: "codex", resolveChatType: () => "group", requireFeishuAdapter: () => adapter,
      progressRunKeyByThreadId: new Map(), pendingApprovalByThreadId: new Map(),
      assistantDeltaSeenByRunKey: new Map(), async clearPendingReactionForThread() {},
      disposeReplyRunState: (...args) => disposeReplyRunState(runtime, ...args),
      deliveryReceipts: {
        async recordOutboundCompletion({ providerReceipt }) { receipts.push(providerReceipt); },
        async recordOutboundFailure() {},
      },
    });
    Object.assign(runtime.config, { feishuCardKitStreaming: false, feishuGroupStreamingOutput: true });
    const payload = { threadId: "thread", turnId: "turn", chatId: "group" };
    runtime.pendingChatContextByThreadId.set("thread", {
      chatId: "group", chatType: "group", isExternalGroup: external, messageId: "request",
    });
    runtime.activeTurnIdByThreadId.set("thread", "turn");
    await deliverToFeishu(runtime, { type: "im.agent_reply", payload: { ...payload, text: "answer" } });
    handleCodexMessage(runtime, {
      method: "thread/tokenUsage/updated", params: { ...payload, tokenUsage: { totalTokens: 42 } },
    });
    await Promise.all(runtime.replyFlushInFlightByRunKey.values());
    await deliverToFeishu(runtime, { type: "im.run_state", payload: { ...payload, state: "completed" } });
    assert.deepEqual(sent, external ? ["answer"] : ["card"]);
    assert.deepEqual(receipts, [external ? "text" : "card"]);
    assert.equal(runtime.replyCardByRunKey.size, 0);
  }
}

(async () => {
  await testGroupReplyProgressRespectsDeliveryMode();
  await testCompletedSnapshotPromotesPreviousTextToProcessPanel();
  await testReplyCardsUseCapturedRequestModel();
  await testTerminalStateClosesCurrentStreamingCardAfterTurnIdMismatch();
  await testStreamingRunStateCreatesCardKitCardBeforeAssistantText();
  await testPublicReasoningSummaryAppearsInCardKitPanel();
  testAttachmentClassification();
  testCardKitCircuitBreakerRecoversAfterCooldown();
  testCollapsedTableStaysMarkdown();
  await testCardKitRejectedUpdateKeepsOneMessage();
  await testLegacyDeliveryStaysOnFirstMessage();
  await testRejectedEditsDoNotPostAnotherCard();
  await testCardKitTimeoutIsLocalAndPatchesOriginalMessage();
  await testCardKitAgedCutoverAndTerminalRace();
  await testCardKitContinuationFailurePreservesFinalCard();
  await testLongAnswerBetweenBodyCapAndHighThresholdStillSendsAttachment();
  await testLongAnswerFallbackSendsRemainingChunksWhenAttachmentFailsOrMissing();
  await testUntruncatedAnswerAboveThresholdStillSendsAttachment();
  testPrivateProcessDisplayGroupGuard();
  await testLateCardKitAcknowledgmentsCannotTouchReplacementRun();
  await testContextFooterWarnings();
  testLongCompletedOutputUsesConfiguredFallbackPercent();
  testLongCompletedOutputShowsSemanticConclusion();
  testStreamingReasoningFixedVisualHeightZeroJitter();
  await testOpenCodeCommandHeartbeat();
  await testUnifiedFiveBridgeCardRendering();
  console.log("card reply content fixtures ok");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
