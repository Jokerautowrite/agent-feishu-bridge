#!/usr/bin/env node

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { handleCodexMessage } = require("../src/app/codex-event-service");
const {
  buildCardKitFinalCard,
  flushAssistantReplyCardNow,
  upsertAssistantReplyCard,
} = require("../src/presentation/card/card-service");
const { CodexRpcClient: ChuangRpcClient } = require("../src/infra/chuang/rpc-client");

function createRuntime({ chatType = "p2p", reasoningMode } = {}) {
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

async function testReasoningTextDeltasAndChuangTextRefreshActualCards() {
  const context = { threadId: "thread-chuang", turnId: "turn-chuang", chatId: "chat-chuang" };
  const { threadId, turnId, chatId } = context;
  for (const chatType of ["p2p", "group"]) {
    const runtime = createRuntime({ chatType });
    const updates = [];
    runtime.activeTurnIdByThreadId.set(threadId, turnId);
    runtime.pendingChatContextByThreadId.set(threadId, { chatId });
    runtime.clearPendingReactionForThread = async () => {};
    runtime.requireFeishuAdapter = () => ({
      async createCardEntity() { return "card-reasoning-text"; },
      async sendCardByCardId() { return { data: { message_id: "message-reasoning-text" } }; },
      async updateCardKitCard({ card }) { updates.push(card); },
    });
    await runtime.upsertAssistantReplyCard({ ...context, deferFlush: true });
    await flushAssistantReplyCardNow(runtime, context);
    for (const delta of ["Check", "ing", " ", "files", "。", "再验证"]) {
      handleCodexMessage(runtime, {
        method: "item/reasoning/textDelta",
        params: { threadId, turnId, itemId: "reasoning-1", delta },
      });
    }
    const nested = progressMessage("thinking", { text: "准备读取测试样本" });
    nested.params.event = { event: nested.params.event };
    handleCodexMessage(runtime, nested);
    handleCodexMessage(runtime, progressMessage("reasoning_summary", { summary: "对比预期结果" }));
    handleCodexMessage(runtime, progressMessage("model_progress", { thought: "确认输出格式" }));
    const runKey = `${threadId}:${turnId}`;
    assert.ok(runtime.replyFlushTimersByRunKey.has(runKey), "reasoning events must enqueue a live refresh");
    await flushAssistantReplyCardNow(runtime, context);
    assert.equal(updates.length, 1);
    const streamingPanel = updates[0].body.elements[1];
    const finalPanel = buildCardKitFinalCard(runtime, {
      ...runtime.replyCardByRunKey.get(runKey), state: "completed", answerText: "已验证。",
    }).body.elements[1];
    const expected = /Checking files。再验证|准备读取测试样本|对比预期结果|确认输出格式/g;
    if (chatType === "group") {
      assert.equal(streamingPanel.expanded, false);
      assert.equal(finalPanel.expanded, false);
      assert.match(streamingPanel.header.title.content, /正在推理…/);
      assert.match(finalPanel.header.title.content, /推理完成/);
      assert.equal(collectCardText(updates[0]).match(expected), null);
      assert.equal(collectCardText(finalPanel).match(expected), null);
    } else {
      assert.equal(streamingPanel.expanded, true);
      assert.equal(collectCardText(streamingPanel).match(expected)?.length, 4);
      assert.equal(collectCardText(finalPanel).match(expected)?.length, 4);
    }
  }
}

async function testChuangModelListUsesConfiguredModelList() {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-chuang-models-"));
  const configPath = path.join(fixture, "config.toml");
  fs.writeFileSync(configPath, [
    "model = \"group/role-coder\"",
    "",
    "[metadata]",
    "model_list = \"deepseek-flash,deepseek-v4-pro,gpt-6.2-sol\"",
    "",
  ].join("\n"));
  const providersPath = path.join(fixture, "providers.json");
  fs.writeFileSync(providersPath, JSON.stringify({
    upstreams: [{ name: "magpie" }, { name: "5yuan" }, { name: "deepseek" }],
  }));
  const client = Object.create(ChuangRpcClient.prototype);
  client.env = {
    CHUANG_AGENT_CONFIG: configPath,
    CHUANG_PROVIDERS_FILE: providersPath,
  };
  client.sendRequestProtected = async () => ({
    result: {
      data: [
        { id: "5yuan/gpt-image-2.6", model: "5yuan/gpt-image-2.6", isDefault: false },
        { id: "deepseek/deepseek-v4-pro", model: "deepseek/deepseek-v4-pro", isDefault: false },
        { id: "deepseek/deepseek-flash", model: "deepseek/deepseek-flash", isDefault: false },
        { id: "magpie/deepseek/deepseek-flash", model: "magpie/deepseek/deepseek-flash", isDefault: false },
        { id: "magpie/deepseek/deepseek-v4-pro", model: "magpie/deepseek/deepseek-v4-pro", isDefault: false },
        { id: "magpie/5yuan/deepseek-flash", model: "magpie/5yuan/deepseek-flash", isDefault: false },
        { id: "magpie/5yuan/deepseek-v4-pro", model: "magpie/5yuan/deepseek-v4-pro", isDefault: false },
        { id: "5yuan/deepseek-v4-pro", model: "5yuan/deepseek-v4-pro", isDefault: false },
        { id: "5yuan/deepseek-flash", model: "5yuan/deepseek-flash", isDefault: false },
        { id: "5yuan/gpt-6.2-sol", model: "5yuan/gpt-6.2-sol", isDefault: false },
        { id: "magpie/group/role-coder", model: "magpie/group/role-coder", isDefault: true },
        { id: "magpie/group/codex", model: "magpie/group/codex", isDefault: false },
      ],
    },
  });
  const result = await client.listModels();
  assert.deepStrictEqual(
    result.result.data.map((item) => item.id),
    [
      "magpie/group/role-coder",
      "5yuan/deepseek-flash",
      "5yuan/deepseek-v4-pro",
      "5yuan/gpt-6.2-sol",
    ],
    "Chuang bridge must keep its live default and expose only configured model_list entries"
  );
  assert.equal(
    result.result.data.some((item) => item.id.endsWith("/deepseek/deepseek-v4-pro")
      || item.id.endsWith("/deepseek/deepseek-flash")),
    false,
    "ambiguous bare names must resolve by providers.json order"
  );
  assert.equal(result.result.data.some((item) => item.id === "5yuan/gpt-image-2.6"), false);
  assert.deepStrictEqual(
    result.result.data.filter((item) => item.isDefault).map((item) => item.id),
    ["magpie/group/role-coder"],
    "the backend's live default must remain the single selected entry"
  );
}

(async () => {
  testPrivateChuangProgressAppearsInReasoningPanel();
  testGroupChuangReasoningFollowsConfiguredMode();
  await testReasoningTextDeltasAndChuangTextRefreshActualCards();
  await testChuangModelListUsesConfiguredModelList();
  console.log("Chuang progress reasoning fixtures ok");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
