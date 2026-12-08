#!/usr/bin/env node

const assert = require("node:assert/strict");
const { handleCodexMessage } = require("../src/app/codex-event-service");
const {
  buildCardKitFinalCard,
  upsertAssistantReplyCard,
} = require("../src/presentation/card/card-service");

function createRuntime({ chatType = "p2p", reasoningMode = "none" } = {}) {
  const runtime = {
    config: {
      logLevel: "quiet",
      feishuStreamingOutput: true,
      feishuCardKitStreaming: true,
      cardKitFailureCooldownMs: 300000,
      groupCardReasoningMode: reasoningMode,
    },
    assistantDeltaSeenByRunKey: new Map(),
    activeTurnIdByThreadId: new Map(),
    activeTurnStartedAtByThreadId: new Map(),
    activeTurnLastActivityAtByThreadId: new Map(),
    turnFailureTextByRunKey: new Map(),
    pendingApprovalByThreadId: new Map(),
    pendingChatContextByThreadId: new Map(),
    progressRunKeyByThreadId: new Map(),
    currentRunKeyByThreadId: new Map(),
    latestTokenUsageByThreadId: new Map(),
    toolItemIdsByRunKey: new Map(),
    toolTraceByRunKey: new Map(),
    reasoningTraceByRunKey: new Map(),
    replyCardByRunKey: new Map(),
    replyFlushTimersByRunKey: new Map(),
    replyFlushInFlightByRunKey: new Map(),
    replyFlushQueuedByRunKey: new Set(),
    chatTypeByChatId: new Map([["chat-chuang", chatType]]),
    resolveChatType(chatId) {
      return this.chatTypeByChatId.get(chatId) || "";
    },
    pruneRuntimeMapSizes() {},
    async deliverToFeishu() {},
  };
  runtime.setReplyCardEntry = (runKey, entry) => runtime.replyCardByRunKey.set(runKey, entry);
  runtime.setCurrentRunKeyForThread = (threadId, runKey) => {
    runtime.currentRunKeyByThreadId.set(threadId, runKey);
  };
  runtime.upsertAssistantReplyCard = (payload) => upsertAssistantReplyCard(runtime, payload);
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
  if (value.title) parts.push(collectCardText(value.title));
  if (value.header) parts.push(collectCardText(value.header));
  if (value.body) parts.push(collectCardText(value.body));
  return parts.filter(Boolean).join("\n");
}

function progressMessage(kind, event = {}) {
  return {
    method: "turn/progress",
    params: {
      threadId: "thread-chuang",
      turnId: "turn-chuang",
      event: { kind, ...event },
    },
  };
}

function testPrivateChuangProgressAppearsInReasoningPanel() {
  const runtime = createRuntime();
  const threadId = "thread-chuang";
  const turnId = "turn-chuang";
  runtime.activeTurnIdByThreadId.set(threadId, turnId);
  runtime.currentRunKeyByThreadId.set(threadId, `${threadId}:${turnId}`);
  runtime.pendingChatContextByThreadId.set(threadId, { chatId: "chat-chuang" });

  handleCodexMessage(runtime, progressMessage("step_started", {
    title: "准备上下文",
  }));
  handleCodexMessage(runtime, progressMessage("tool_started", {
    round: 1,
    tool: "shell_exec",
    activity_title: "检查运行状态",
    activity_detail: "读取 chuang-bridge 服务状态",
  }));

  const trace = runtime.reasoningTraceByRunKey.get(`${threadId}:${turnId}`);
  assert.ok(Array.isArray(trace) && trace.length === 2);
  assert.match(trace[0].summary, /准备阶段：准备上下文/);
  assert.match(trace[1].summary, /执行：检查运行状态，读取 chuang-bridge 服务状态/);

  const entry = {
    threadId,
    turnId,
    chatId: "chat-chuang",
    state: "completed",
    answerText: "服务状态正常。",
  };
  const cardText = collectCardText(buildCardKitFinalCard(runtime, entry));
  assert.match(cardText, /模型公开推理摘要/);
  assert.match(cardText, /准备阶段：准备上下文/);
  assert.match(cardText, /执行：检查运行状态/);
}

function testGroupChuangReasoningFollowsConfiguredMode() {
  const configuredTrace = [{
    itemId: "chuang-progress-tool_started",
    summary: "执行：检查运行状态，读取 chuang-bridge 服务状态",
  }];
  for (const [reasoningMode, expected] of [
    ["none", "正在推理…"],
    ["brief", "模型公开推理摘要"],
    ["full", "执行：检查运行状态"],
  ]) {
    const runtime = createRuntime({ chatType: "group", reasoningMode });
    const runKey = "thread-chuang:turn-chuang";
    runtime.reasoningTraceByRunKey.set(runKey, configuredTrace);
    const entry = {
      threadId: "thread-chuang",
      turnId: "turn-chuang",
      chatId: "chat-chuang",
      state: "streaming",
      answerText: "正在处理。",
    };
    const cardText = collectCardText(buildCardKitFinalCard(runtime, entry));
    assert.match(cardText, new RegExp(expected), reasoningMode);
      if (reasoningMode === "none") {
      assert.doesNotMatch(cardText, /读取 chuang-bridge 服务状态/);
    }
  }
}

testPrivateChuangProgressAppearsInReasoningPanel();
testGroupChuangReasoningFollowsConfiguredMode();
console.log("Chuang progress reasoning fixtures ok");
