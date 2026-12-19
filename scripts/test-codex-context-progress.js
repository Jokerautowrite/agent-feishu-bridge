#!/usr/bin/env node

const assert = require("node:assert/strict");
const { handleCodexMessage } = require("../src/app/codex-event-service");
const { buildAssistantReplyFooterElements } = require("../src/presentation/card/builders");
const { upsertAssistantReplyCard, flushAssistantReplyCardNow, buildCardKitFinalCard, buildCardKitFooter, buildLegacyReplyCard } = require("../src/presentation/card/card-service");

const { CodexRpcClient } = require("../src/infra/codex/rpc-client");

async function checkCodexPhases() {
  const client = new CodexRpcClient({ env: { AGENT_BRIDGE_CODEX_REASONING_SUMMARY: "detailed" } });
  client.sendRequest = async (method, params) => ({ method, params });
  const input = { threadId: "thread", text: "test", model: "test-model", effort: "max" };
  const started = await client.startThread({ cwd: process.cwd(), model: input.model });
  const resumed = await client.resumeThread(input);
  for (const request of [started, resumed]) assert.equal(request.params.config.model_supports_reasoning_summaries, true);
  const ordinary = new CodexRpcClient({ env: {} });
  ordinary.sendRequest = client.sendRequest;
  assert.equal((await ordinary.sendUserMessage(input)).params.summary, undefined);
  const turn = await client.sendUserMessage(input);
  assert.equal(turn.params.summary, "detailed");
  assert.equal(turn.params.effort, "max");
  const group = await client.sendUserMessage({ ...input, accessMode: "group-readonly" });
  assert.notEqual(group.params.summary, "detailed");
  const runtime = {
    backend: "codex", config: { logLevel: "quiet", feishuStreamingOutput: true },
    pendingChatContextByThreadId: new Map([["thread", { chatId: "chat" }]]),
    activeTurnIdByThreadId: new Map([["thread", "turn"]]),
    currentRunKeyByThreadId: new Map([["thread", "thread:turn"]]),
    pendingApprovalByThreadId: new Map(), activeTurnStartedAtByThreadId: new Map(),
    assistantDeltaSeenByRunKey: new Map(), reasoningTraceByRunKey: new Map(),
    toolTraceByRunKey: new Map(), toolItemIdsByRunKey: new Map(), latestTokenUsageByThreadId: new Map(),
    replyCardByRunKey: new Map(), progressRunKeyByThreadId: new Map(),
    pruneRuntimeMapSizes() {}, resolveChatType: () => "p2p", async clearPendingReactionForThread() {},
  };
  const key = "thread:turn";
  const entry = { threadId: "thread", turnId: "turn", chatId: "chat", state: "streaming", startedAt: Date.now() };
  runtime.replyCardByRunKey.set(key, entry);
  const replies = [];
  let refreshes = 0;
  runtime.upsertAssistantReplyCard = async () => { refreshes++; };
  runtime.deliverToFeishu = async event => replies.push(event.payload.text);
  const emit = (method, fields) => handleCodexMessage(runtime, { method,
    params: { threadId: "thread", turnId: "turn", ...fields } });
  const render = () => [buildCardKitFinalCard(runtime, entry), buildLegacyReplyCard(runtime, key, entry)];
  for (const card of render()) assert.doesNotMatch(JSON.stringify(card), /等待公开|未收到公开|正在想|推理过程/);
  emit("item/started", { item: { type: "agentMessage", id: "c", phase: null, text: "" } });
  for (const delta of ["Check", " ", "A", "A"]) emit("item/agentMessage/delta", { itemId: "c", delta });
  emit("item/completed", { item: { type: "agentMessage", id: "c", phase: "commentary", text: "Check AA" } });
  assert.deepEqual(replies, []);
  assert.ok(refreshes > 0);
  const summary = (delta, summaryIndex) => emit("item/reasoning/summaryTextDelta", { itemId: "r", delta, summaryIndex });
  summary("Step ", 0);
  summary("1", 0);
  summary("Step 2", 1);
  const sections = () => runtime.reasoningTraceByRunKey.get(key).map(row => row.summary).join("\n\n");
  assert.equal(sections(), "Check AA\n\nStep 1\n\nStep 2");
  emit("item/completed", { item: { type: "reasoning", id: "r", summary: ["Step 1", "Step 2"], content: ["excluded"] } });
  emit("item/reasoning/textDelta", { itemId: "r", delta: "excluded" });
  emit("item/reasoning/summaryTextDelta", { itemId: "late", turnId: "old", delta: "excluded" });
  assert.equal(sections(), "Check AA\n\nStep 1\n\nStep 2");
  assert.equal(runtime.reasoningTraceByRunKey.size, 1);
  emit("item/started", { item: { type: "agentMessage", id: "p", phase: "commentary", text: "" } });
  emit("item/agentMessage/delta", { itemId: "p", delta: "Live" });
  assert.match(sections(), /Step 2\n\nLive$/);
  emit("item/completed", { item: { type: "agentMessage", id: "p", phase: "commentary", text: "Live note" } });
  assert.match(sections(), /Step 2\n\nLive note$/);
  emit("item/completed", { item: { type: "agentMessage", id: "f", phase: "final_answer", text: "Answer" } });
  assert.deepEqual(replies, ["Answer"]);
  Object.assign(entry, { state: "completed", answerText: replies[0], text: replies[0] });
  for (const card of render()) {
    const panel = card.body.elements.find(el => el.header?.title?.content?.match(/推理过程|思考完成/));
    assert.equal(panel?.expanded, false);
    assert.equal(panel.elements[0].content, sections());
    const body = JSON.stringify(card.body.elements.filter(el => el !== panel));
    assert.match(body, /Answer/);
    assert.doesNotMatch(body, /Check AA|Step 1|excluded/);
  }
  runtime.resolveChatType = () => "group";
  for (const card of render()) assert.doesNotMatch(JSON.stringify(card), /Check AA|Step 1|excluded/);
}

async function main() {
  await checkCodexPhases();
  const threadId = "thread-context-progress";
  const turnId = "turn-context-progress";
  const runKey = `${threadId}:${turnId}`;
  const refreshed = [];
  const runtime = {
    config: { logLevel: "quiet" },
    assistantDeltaSeenByRunKey: new Map(),
    activeTurnIdByThreadId: new Map([[threadId, turnId]]),
    activeTurnStartedAtByThreadId: new Map(),
    turnFailureTextByRunKey: new Map(),
    pendingApprovalByThreadId: new Map(),
    pendingChatContextByThreadId: new Map([[threadId, { chatId: "chat-context" }]]),
    currentRunKeyByThreadId: new Map([[threadId, runKey]]),
    latestTokenUsageByThreadId: new Map(),
    toolItemIdsByRunKey: new Map(),
    toolTraceByRunKey: new Map(),
    reasoningTraceByRunKey: new Map(),
    replyCardByRunKey: new Map([[runKey, { threadId, turnId, state: "streaming" }]]),
    pruneRuntimeMapSizes() {},
    async upsertAssistantReplyCard(payload) {
      refreshed.push(payload);
    },
    async deliverToFeishu() {},
  };
  const usage = {
    modelContextWindow: 200000,
    last: { totalTokens: 140000, inputTokens: 139000, outputTokens: 1000 },
  };

  handleCodexMessage(runtime, {
    method: "thread/tokenUsage/updated",
    params: { threadId, turnId, tokenUsage: usage },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshed.length, 1, "usage-only events must refresh the active card");
  assert.deepEqual(runtime.latestTokenUsageByThreadId.get(threadId), usage);

  handleCodexMessage(runtime, {
    method: "thread/tokenUsage/updated",
    params: { threadId, turnId, tokenUsage: usage },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshed.length, 1, "unchanged usage must not enqueue duplicate refreshes");

  // Public summary deltas are not agentMessage deltas: dropping them freezes
  // progress while the backend is working.
  for (const delta of ["Checking ", "the files"]) {
    handleCodexMessage(runtime, {
      method: "item/reasoning/summaryTextDelta",
      params: { threadId, turnId, itemId: "public-summary", delta },
    });
  }
  assert.equal(refreshed.length, 3, "public summary chunks must refresh progress");
  assert.equal(runtime.reasoningTraceByRunKey.get(runKey)?.[0]?.summary, "Checking the files");

  const footer = buildAssistantReplyFooterElements({
    statusEmoji: "!", status: "failed", contextText: "上下文 140.0k/200.0k (70%)",
  });
  assert.ok(!footer.some((element) => element.tag === "progress"), "Feishu rejects progress tags");
  assert.match(JSON.stringify(footer), /70%/);
  assert.match(JSON.stringify(footer), /140\.0k\/200\.0k/);

  const createdCards = [];
  const updatedCards = [];
  Object.assign(runtime, {
    config: { ...runtime.config, feishuCardKitStreaming: true },
    replyCardByRunKey: new Map(),
    latestTokenUsageByThreadId: new Map(),
    replyFlushTimersByRunKey: new Map(),
    replyFlushInFlightByRunKey: new Map(),
    replyFlushQueuedByRunKey: new Set(),
    setReplyCardEntry(key, entry) { this.replyCardByRunKey.set(key, entry); },
    setCurrentRunKeyForThread(id, key) { this.currentRunKeyByThreadId.set(id, key); },
    async clearPendingReactionForThread() {},
    requireFeishuAdapter: () => ({
      async createCardEntity({ card }) { createdCards.push(card); return "card-context"; },
      async sendCardByCardId() { return { data: { message_id: "message-context" } }; },
      async updateCardKitCard({ card }) { updatedCards.push(card); },
      async streamCardContent() { assert.fail("usage-only changes must update the card footer"); },
    }),
  });
  runtime.upsertAssistantReplyCard = (payload) => upsertAssistantReplyCard(runtime, payload);
  await runtime.upsertAssistantReplyCard({ threadId, turnId, chatId: "chat-context", state: "streaming", deferFlush: true });
  await flushAssistantReplyCardNow(runtime, { threadId, turnId });
  assert.equal(createdCards.length, 1);
  handleCodexMessage(runtime, { method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: usage } });
  await flushAssistantReplyCardNow(runtime, { threadId, turnId });
  assert.equal(updatedCards.length, 1, "usage change must update the existing CardKit card");
  assert.match(JSON.stringify(updatedCards[0]), /140\.0k\/200\.0k/);
  assert.match(JSON.stringify(updatedCards[0]), /\(70%\)/);
  const { refreshStreamingStatus } = require("../src/presentation/card/card-service");
  runtime.activeTurnLastActivityAtByThreadId = new Map([[threadId, Date.now() - 60000]]);
  const activityBefore = runtime.activeTurnLastActivityAtByThreadId.get(threadId);
  await refreshStreamingStatus(runtime, Date.now());
  assert.equal(updatedCards.length, 2, "quiet but active turns must refresh the existing card");
  const heartbeatCard = JSON.stringify(updatedCards.at(-1));
  assert.doesNotMatch(heartbeatCard, /模型仍在执行|启动判断|收口判断|思考量/);
  assert.match(heartbeatCard, /推理过程（实时）|等待公开过程说明/);
  assert.doesNotMatch(heartbeatCard, /正在拆解任务/);
  assert.match(heartbeatCard, /停止/);
  await refreshStreamingStatus(runtime, Date.now() + 1000);
  assert.equal(updatedCards.length, 2, "heartbeat refresh must be throttled");
  await refreshStreamingStatus(runtime, Date.now() + 16000);
  assert.equal(updatedCards.length, 2, "heartbeat must stay throttled within 30 seconds");
  await refreshStreamingStatus(runtime, Date.now() + 31000);
  assert.equal(updatedCards.length, 3, "heartbeat should refresh again after 30 seconds");
  assert.equal(runtime.activeTurnLastActivityAtByThreadId.get(threadId), activityBefore,
    "UI heartbeat must never keep a dead backend alive in the watchdog");
  runtime.activeTurnIdByThreadId.delete(threadId);
  await refreshStreamingStatus(runtime, Date.now() + 70000);
  assert.equal(updatedCards.length, 3, "heartbeat must not resurrect a finished task");
  const entry = runtime.replyCardByRunKey.get(runKey);
  const failedCard = buildCardKitFinalCard(runtime, { ...entry, state: "failed" });
  assert.match(JSON.stringify(failedCard), /140\.0k\/200\.0k/);
  assert.doesNotMatch(JSON.stringify(failedCard), /缓存命中/);

  runtime.activeTurnIdByThreadId.set(threadId, turnId);
  const report = (tokenUsage, id = turnId) => handleCodexMessage(runtime, {
    method: "thread/tokenUsage/updated", params: { threadId, turnId: id, tokenUsage },
  });
  const step = (inputTokens, cachedInputTokens, totalInput, totalCached) => ({
    ...usage, last: { ...usage.last, inputTokens, cachedInputTokens },
    total: { inputTokens: totalInput, cachedInputTokens: totalCached },
  });
  report(step(100, 10, 10100, 9010));
  await flushAssistantReplyCardNow(runtime, { threadId, turnId });
  assert.match(JSON.stringify(updatedCards.at(-1)), /耗时 [^·]+ · ⚡ 缓存命中 10%/);
  report(step(100, 10, 10100, 9010)); // duplicate
  report(step(0, 0, 10100, 9010)); // compaction changes context, not the turn totals
  report(step(900, 845, 11000, 9855));
  report(step(99, 0, 11099, 9855), "older-turn"); // stale
  await flushAssistantReplyCardNow(runtime, { threadId, turnId });
  const finalEntry = { ...entry, state: "completed" };
  for (const card of [updatedCards.at(-1), buildCardKitFinalCard(runtime, finalEntry), buildLegacyReplyCard(runtime, runKey, finalEntry)]) {
    const rows = card.body.elements.map((el) => el.content || el.text?.content || "");
    const matches = rows.filter((text) => text.includes("缓存命中"));
    assert.equal(matches.length, 1);
    assert.match(matches[0].replaceAll("\\", ""), /耗时 [^·]+ · ⚡ 缓存命中 85\.5%/);
    assert.doesNotMatch(matches[0], /上下文|费用/);
    assert.ok(rows.findIndex((text) => text.includes("上下文")) > rows.indexOf(matches[0]));
  }
  const next = { ...entry, turnId: "next-turn" };
  const headline = () => buildCardKitFooter(runtime, next)[0].content;
  assert.doesNotMatch(headline(), /缓存命中/);
  runtime.activeTurnIdByThreadId.set(threadId, next.turnId);
  report(step(900, 845, 11000, 9855), next.turnId);
  assert.doesNotMatch(headline(), /缓存命中/);
  report(step(100, 0, 11100, 9855), next.turnId);
  assert.match(headline(), /缓存命中 0%/);
  // Chuang's last update is already the whole turn; do not add it to earlier snapshots.
  report({ last: { inputTokens: 100, cachedInputTokens: 80 } }, next.turnId);
  report({ last: { inputTokens: 200, cachedInputTokens: 190 } }, next.turnId);
  assert.match(headline(), /缓存命中 95%/);
  for (const [inputTokens, cachedInputTokens] of [[0, 0], [50, null], [50, 51], [50, -1]]) {
    report({ last: { inputTokens, cachedInputTokens } }, next.turnId);
    assert.doesNotMatch(headline(), /缓存命中/);
  }
  console.log("Codex context progress fixtures ok");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
