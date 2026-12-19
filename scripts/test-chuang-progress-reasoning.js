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
const { ChuangOsRpcClient } = require("../src/infra/chuang-os/rpc-client");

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
  assert.doesNotMatch(cardText, /启动判断|收口判断|思考量/);
  const parts = Array.from({length: 7}, (_,i) => '核对第'+i+'项：'+ '公开说明'.repeat(160));
  runtime.reasoningTraceByRunKey.set(`${threadId}:${turnId}`, parts.map((summary,i)=>({itemId:String(i),summary})));
  const finalPanelEl = buildCardKitFinalCard(runtime, entry).body.elements.find((el) => el.header?.title?.content?.includes("💭"));
  assert.equal(finalPanelEl.expanded, false);
  const panel = collectCardText(finalPanelEl);
  assert.match(panel, /省略/);
  assert.ok(panel.includes(parts.at(-1)));
  assert.ok(Buffer.byteLength(panel, 'utf8') <= 6 * 1024 + 256);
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
    ["brief", "执行：检查运行状态"],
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

async function testChuangOsSummaryDeltasReachCardsWithoutLeakingToAnswer() {
  const threadId = "thread-chuang";
  const turnId = "turn-chuang";
  const chatId = "chat-chuang";
  const summaryParts = ["核对", " ", "SDK", " 版本"];
  const mergedSummary = summaryParts.join("");

  for (const chatType of ["p2p", "group"]) {
    const context = { threadId, turnId, chatId };
    const runtime = createRuntime({ chatType });
    runtime.backend = "chuang-os";
    const updates = [];
    runtime.pendingChatContextByThreadId.set(threadId, { chatId });
    runtime.clearPendingReactionForThread = async () => {};
    runtime.requireFeishuAdapter = () => ({
      async createCardEntity({ card }) { updates.push(card); return `card-summary-${chatType}`; },
      async sendCardByCardId() { return { data: { message_id: `message-summary-${chatType}` } }; },
      async updateCardKitCard({ card }) { updates.push(card); },
    });
    // 私聊摘要先于正文，不能依赖一张预先建好的回复卡。
    if (chatType === "group") {
      await runtime.upsertAssistantReplyCard({ ...context, deferFlush: true });
      await flushAssistantReplyCardNow(runtime, context);
    }

    // 通过真实 ChuangOsRpcClient.handleLine 解析两条 summaryTextDelta 并送入 handleCodexMessage。
    const client = new ChuangOsRpcClient({
      env: {},
      socketPath: "chuang-os-test.sock",
      logLevel: "quiet",
    });
    client.onMessage((message) => handleCodexMessage(runtime, message));
    client.handleLine(JSON.stringify({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "active" } } }));
    client.handleLine(JSON.stringify({
      method: "item/reasoning/summaryTextDelta",
      params: { threadId, turnId: "previous", itemId: "reasoning", delta: "迟到消息" },
    }));
    assert.equal(runtime.replyCardByRunKey.has(threadId + ":previous"), false);
    for (const delta of summaryParts) {
      client.handleLine(JSON.stringify({
        method: "item/reasoning/summaryTextDelta",
        params: { threadId, turnId, itemId: "reasoning", delta },
      }));
    }

    const runKey = `${threadId}:${turnId}`;
    const trace = runtime.reasoningTraceByRunKey.get(runKey);
    assert.equal(trace?.length, 1, "两条公开摘要必须合并到同一 reasoning 条目");
    assert.equal(trace[0].itemId, "reasoning");
    assert.equal(trace[0].summary, mergedSummary);
    assert.ok(runtime.replyFlushTimersByRunKey.has(runKey), "真实 handleLine 摘要事件必须触发流式卡片刷新");
    await flushAssistantReplyCardNow(runtime, context);

    assert.ok(updates.length >= 1, "流式卡片必须收到刷新");
    const streamingCard = updates[updates.length - 1];
    const panel = card => card.body.elements.find(el => el.header?.title?.content?.includes("💭"));
    const outsidePanel = card => card.body.elements.filter(el => el !== panel(card)).map(collectCardText).join("\n");
    const streamingReasoningPanel = panel(streamingCard);
    const streamingOutputText = outsidePanel(streamingCard);
    const finalCard = buildCardKitFinalCard(runtime, {
      ...runtime.replyCardByRunKey.get(runKey),
      state: "completed",
      answerText: "完成卡片正文。",
    });
    const finalReasoningPanel = panel(finalCard);
    const finalOutputText = outsidePanel(finalCard);
    assert.match(finalOutputText, /完成卡片正文/);
    const finalAnswerText = runtime.replyCardByRunKey.get(runKey).answerText || "";

    if (chatType === "p2p") {
      assert.equal(streamingReasoningPanel.expanded, true);
      assert.match(streamingReasoningPanel.header.title.content, /推理过程（实时）/);
      assert.ok(
        collectCardText(streamingReasoningPanel).includes(mergedSummary),
        "私聊真实流式卡片必须读到合并后的公开摘要"
      );
      assert.equal(finalReasoningPanel.expanded, false);
      assert.doesNotMatch(collectCardText(finalCard), /工具执行|等待公开过程说明/);
      assert.match(finalReasoningPanel.header.title.content, /推理过程（完成）/);
      assert.ok(
        collectCardText(finalReasoningPanel).includes(mergedSummary),
        "私聊完成卡必须读到合并后的公开摘要"
      );
    } else {
      assert.equal(streamingReasoningPanel.expanded, false);
      assert.equal(finalReasoningPanel.expanded, false);
      assert.match(streamingReasoningPanel.header.title.content, /正在推理…/);
      assert.match(finalReasoningPanel.header.title.content, /推理完成/);
      assert.equal(collectCardText(streamingCard).includes(mergedSummary), false,
        "群聊默认流式卡不得暴露公开摘要");
      assert.equal(collectCardText(finalCard).includes(mergedSummary), false,
        "群聊默认完成卡不得暴露公开摘要");
    }
    // 无论私聊还是群聊，公开摘要都严禁进入答案/正文区域。
    assert.equal(streamingOutputText.includes(mergedSummary), false);
    assert.equal(finalOutputText.includes(mergedSummary), false);
    assert.equal(finalAnswerText.includes(mergedSummary), false);
    assert.equal(String(finalCard.config.summary.content || "").includes(mergedSummary), false);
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

async function testOpenCodeSummaryRoundTrip() {
  const { OpencodeRpcClient } = require("../src/infra/opencode/rpc-client");
  const client = new OpencodeRpcClient({ logLevel: "quiet" });
  const runtime = createRuntime();
  runtime.backend = "opencode";
  const context = { threadId: "session-a", turnId: "turn-a", chatId: "chat-chuang" };
  const { threadId, turnId, chatId } = context;
  const key = threadId + ":" + turnId;
  const cards = [];
  const answers = [];
  runtime.pendingChatContextByThreadId.set(threadId, { chatId });
  runtime.clearPendingReactionForThread = async () => {};
  runtime.requireFeishuAdapter = () => ({
    async createCardEntity({ card }) { cards.push(card); return "test-card"; },
    async sendCardByCardId() { return { data: { message_id: "test-message" } }; },
    async updateCardKitCard({ card }) { cards.push(card); },
  });
  client.onMessage((event) => {
    if (event.method === "item/agentMessage/delta") answers.push(event.params.delta);
    if (event.params.threadId === threadId) handleCodexMessage(runtime, event);
  });
  const start = (sessionID) => {
    client.running.set(sessionID, { turnId, buffer: "", toolItems: new Map(), streamParts: new Map() });
    client.emit("turn/started", { threadId: sessionID, turnId });
  };
  const update = (id, text, type = "reasoning", sessionID = threadId) => client.handleSseEvent({
    type: "message.part.updated", properties: { part: { id, type, text, sessionID } },
  });
  const delta = (partID, text, sessionID = threadId) => client.handleSseEvent({
    type: "message.part.delta", properties: { sessionID, partID, field: "text", delta: text },
  });
  start(threadId);
  update("part-a", "");
  const note = "核对档位。".repeat(650) + "【尾部】";
  delta("part-a", note.slice(0, 17));
  await flushAssistantReplyCardNow(runtime, context);
  assert.ok(cards.length, "first public summary delta should create the streaming card");
  const panel = (card) => card.body.elements.find(el => el.header?.title?.content?.includes("推理过程"));
  assert.ok(collectCardText(panel(cards[0])).includes(note.slice(0, 17)));
  delta("part-a", note.slice(17));
  await flushAssistantReplyCardNow(runtime, context);
  assert.ok(panel(cards.at(-1)).elements[0].content.endsWith("【尾部】"), "long live summary lost its tail");
  update("part-a", note);
  update("part-a", note);
  update("part-b", "再次核对");
  delta("part-b", " ");
  delta("part-b", "SDK");
  update("part-b", "再次核对 SDK");
  await flushAssistantReplyCardNow(runtime, context);
  assert.deepEqual(answers, []);
  const final = buildCardKitFinalCard(runtime, {
    ...runtime.replyCardByRunKey.get(key), state: "completed", answerText: "测试完成。",
  });
  assert.equal(panel(cards.at(-1)).expanded, true);
  assert.equal(panel(final).expanded, false);
  assert.ok(panel(cards.at(-1)).elements[0].content.endsWith("【尾部】\n\n再次核对 SDK"));
  assert.match(panel(final).elements[0].content, /省略[\s\S]*【尾部】\n\n再次核对 SDK$/);
  assert.ok(Buffer.byteLength(panel(final).elements[0].content, "utf8") <= 6 * 1024 + 256);
  assert.ok(!JSON.stringify(final.body.elements.filter(el => el !== panel(final))).includes("核对档位"));
  delta("part-early", "核对路径");
  assert.deepEqual(answers, [], "a delta without a known part type is not an answer");
  update("part-early", "");
  await flushAssistantReplyCardNow(runtime, context);
  assert.ok(collectCardText(panel(cards.at(-1))).includes("核对路径"));
  update("part-early", "修正路径 ");
  delta("part-early", "OK");
  update("part-early", "修正路径 OK");
  await flushAssistantReplyCardNow(runtime, context);
  assert.ok(panel(cards.at(-1)).elements[0].content.endsWith("【尾部】\n\n再次核对 SDK\n\n修正路径 OK"));
  assert.deepEqual(answers, []);
  update("part-early", "头" + "🧪".repeat(17500) + "最新一段");
  delta("part-early", "。");
  const bounded = runtime.reasoningTraceByRunKey.get(key).at(-1).summary;
  assert.ok(bounded.startsWith("头") && bounded.includes("已省略") && bounded.endsWith("最新一段。"));
  assert.equal(Buffer.from(bounded).toString("utf8") === bounded, true);
  await flushAssistantReplyCardNow(runtime, context);
  start("session-b");
  update("part-a", "", "text", "session-b");
  delta("part-a", "另一会话正文", "session-b");
  delta("early-text", "补充", "session-b");
  update("early-text", "补充", "text", "session-b");
  update("early-text", "补充", "text", "session-b");
  assert.deepEqual(answers, ["另一会话正文", "补充"]);
}

async function testPrivateProgressWindow() {
  for (const backend of ["opencode", "codex", "chuang-os"]) {
    for (const cardKit of [true, false]) {
      const runtime = createRuntime();
      runtime.backend = backend;
      runtime.config.feishuCardKitStreaming = cardKit;
      const ctx = { chatId: "chat-chuang", threadId: "display", turnId: "one" };
      const key = "display:one";
      const main = [], extra = [];
      runtime.pendingChatContextByThreadId.set(ctx.threadId, { chatId: ctx.chatId });
      runtime.clearPendingReactionForThread = async () => {};
      runtime.disposeReplyRunState = id => runtime.replyCardByRunKey.delete(id);
      runtime.requireFeishuAdapter = () => ({
        async createCardEntity({ card }) { main.push(card); return "entity"; },
        async sendCardByCardId() { return { data: { message_id: "main" } }; },
        async setCardStreamingMode() {},
        async updateCardKitCard({ card }) { main.push(card); },
        async sendInteractiveCard({ card }) {
          (main.length ? extra : main).push(card);
          return { data: { message_id: "sent" } };
        },
        async patchInteractiveCard({ card }) { main.push(card); },
      });
      handleCodexMessage(runtime, { method: "turn/started", params: ctx });
      const panel = () => main.at(-1).body.elements.find(el => el.header?.title?.content?.includes("💭"));
      for (let i = 0; i < 10; i++) {
        handleCodexMessage(runtime, { method: "item/reasoning/summaryTextDelta", params: {
          ...ctx, itemId: "stage-" + i, delta: "前文" + "核验🧪".repeat(1000) + "末尾" + i,
        } });
        if (i !== 4 && i !== 9) continue;
        await flushAssistantReplyCardNow(runtime, ctx);
        assert.equal(panel().expanded, true);
        const text = panel().elements[0].content;
        assert.ok(text.endsWith("末尾" + i) && Array.from(text).length <= 1250);
        assert.doesNotMatch(text, /分篇|前文|\uFFFD/);
      }
      if (cardKit) {
        const { refreshStreamingStatus } = require("../src/presentation/card/card-service");
        const last = Date.now() - 65000;
        runtime.activeTurnLastActivityAtByThreadId.set(ctx.threadId, last);
        await refreshStreamingStatus(runtime);
        assert.match(main.at(-1).header.title.content, /未收到新进展/);
        assert.equal(runtime.activeTurnLastActivityAtByThreadId.get(ctx.threadId), last);
      }
      runtime.toolTraceByRunKey.set(key, ["已过期", "步骤二", "步骤三", "步骤四", "最新操作"]);
      await runtime.upsertAssistantReplyCard({ ...ctx, text: "回答完整。", state: "completed" });
      assert.equal(panel().expanded, false);
      assert.match(panel().elements[0].content, /省略[\s\S]*末尾9$/);
      assert.doesNotMatch(JSON.stringify(main.at(-1)), /已过期|分篇|续篇|\uFFFD/);
      assert.match(collectCardText(main.at(-1)), /任务进展 · 最近动态/);
      assert.match(collectCardText(main.at(-1)), /最新操作/);
      assert.match(collectCardText(main.at(-1)), /回答完整/);
      assert.equal(extra.length, 0, "a long process must never send a second card");
      assert.equal(runtime.replyCardByRunKey.has(key), false);
      main.length = 0;
      const sentFiles = [];
      runtime.sendFileMessage = async (payload) => { sentFiles.push(payload); return { data: { message_id: "md-1" } }; };
      const body = "正文开头" + "正文".repeat(3100) + "最后结论";
      await runtime.upsertAssistantReplyCard({ ...ctx, turnId: "two", text: body, state: "completed" });
      assert.equal(extra.length, 0, "no continuation cards for long answers");
      assert.equal(sentFiles.length, 1, "long answers (>16KB) send one .md attachment");
      assert.equal(sentFiles[0].fileType, "stream");
      assert.equal(sentFiles[0].msgType, "file");
      assert.match(sentFiles[0].fileBuffer.toString("utf8"), /最后结论$/);
      assert.doesNotMatch(sentFiles[0].fileBuffer.toString("utf8"), /推理过程|末尾9/);
    }
  }
}

async function testPrivateProcessPages() {
  const note = "开始。" + "核验🧪".repeat(4500) + "【末尾】";
  for (const chatType of ["p2p", "group"]) {
    const runtime = createRuntime({ chatType });
    // The legacy adapter still paginates, unlike Chuang OS.
    runtime.backend = "chuang";
    const context = { chatId: "chat-chuang", threadId: "pages", turnId: "one" };
    const key = "pages:one";
    const cards = [];
    const pages = [];
    const pageSends = [];
    let failOnce = true;
    runtime.pendingChatContextByThreadId.set(context.threadId, { chatId: context.chatId });
    runtime.clearPendingReactionForThread = async () => {};
    runtime.disposeReplyRunState = (id) => runtime.replyCardByRunKey.delete(id);
    runtime.requireFeishuAdapter = () => ({
      async createCardEntity({ card }) { cards.push(card); return "page-card"; },
      async sendCardByCardId() { return { data: { message_id: "page-message" } }; },
      async setCardStreamingMode() {},
      async updateCardKitCard({ card }) { cards.push(card); },
      async sendInteractiveCard(args) {
        const { card } = args;
        if (pages.length === 1 && failOnce) {
          failOnce = false;
          throw new Error("synthetic process page failure");
        }
        pages.push(card);
        pageSends.push(args);
        return { data: { message_id: "page-" + pages.length } };
      },
    });
    handleCodexMessage(runtime, { method: "turn/started", params: context });
    await runtime.upsertAssistantReplyCard({ ...context, deferFlush: true });
    handleCodexMessage(runtime, {
      method: "item/reasoning/summaryTextDelta", params: { ...context, itemId: "public", delta: note },
    });
    const finish = () => runtime.upsertAssistantReplyCard({ ...context, text: "回答内容。", state: "completed" });
    if (chatType === "group") {
      await finish();
      assert.equal(pages.length, 0);
      assert.doesNotMatch(JSON.stringify(cards), /核验|末尾/);
      continue;
    }
    await flushAssistantReplyCardNow(runtime, context);
    const panelText = (card, i) => card.body.elements[i].elements[0].content;
    assert.ok(panelText(cards.at(-1), 0).endsWith("【末尾】"), "show latest progress while streaming");
    await finish();
    assert.equal(pages.length, 0, "unified chuang reasoning must never send process pages");
    assert.equal(runtime.replyCardByRunKey.has(key), false);
    const final = cards.at(-1);
    assert.equal(final.body.elements[0].expanded, false, "completed reasoning panel must auto-collapse");
    const text = panelText(final, 0);
    assert.match(text, /省略[\s\S]*【末尾】$/);
    assert.ok(Buffer.byteLength(text, "utf8") <= 6 * 1024 + 256, "completed reasoning panel capped at ~6KB");
    assert.match(final.body.elements[0].header.title.content, /推理过程（完成）/);
    assert.match(collectCardText(final.body.elements[1]), /回答内容/);
    for (const card of cards) {
      assert.ok(Buffer.byteLength(JSON.stringify(card)) < 30 * 1024);
      assert.doesNotMatch(JSON.stringify(card), /\\ud[89ab][0-9a-f]{2}|\\ud[cdef][0-9a-f]{2}/i);
    }
  }
}

async function testOpenCodeDeliveryOutcomes() {
  const { OpencodeRpcClient } = require("../src/infra/opencode/rpc-client");
  const { deliverToFeishu } = require("../src/app/codex-event-service");
  const threadId = "open-session", turnId = "turn-outcome", chatId = "chat-chuang";
  const client = new OpencodeRpcClient({ logLevel: "quiet" });
  const runtime = createRuntime();
  const cards = [], receipts = [], deliveries = [];
  runtime.resolveWorkspaceRootForThread = () => "/fixture";
  runtime.backend = "opencode";
  runtime.clearPendingReactionForThread = async () => {};
  runtime.cleanupThreadRuntimeState = () => {};
  runtime.disposeReplyRunState = (key) => runtime.replyCardByRunKey.delete(key);
  runtime.pendingChatContextByThreadId.set(threadId, { chatId });
  runtime.deliveryReceipts = {
    async recordGenerationFailure() { receipts.push("failed"); },
    async recordOutboundCompletion() { receipts.push("completed"); },
  };
  runtime.requireFeishuAdapter = () => ({
    async createCardEntity({ card }) { cards.push(card); return "card"; },
    async sendCardByCardId() { return { data: { message_id: "receipt" } }; },
    async setCardStreamingMode() {},
    async updateCardKitCard({ card }) { cards.push(card); },
  });
  runtime.deliverToFeishu = (event) => {
    const task = deliverToFeishu(runtime, event);
    deliveries.push(task);
    return task;
  };
  client.onMessage((m) => handleCodexMessage(runtime, m));
  const start = () => {
    client.running.set(threadId, { turnId, toolItems: new Map(), buffer: "" });
    client.emit("turn/started", { threadId, turnId });
  };
  const send = (type, props = {}) => client.handleSseEvent({ type, properties: { sessionID: threadId, ...props } });
  const done = async () => { await Promise.all(deliveries); await new Promise(resolve => setImmediate(resolve)); };
  start();
  send("session.status", { status: { type: "retry", attempt: 5, message: "HTTP 502 synthetic-private-detail" } });
  await flushAssistantReplyCardNow(runtime, { threadId, turnId, chatId });
  assert.match(collectCardText(cards.at(-1)), /502.*5.*重试/);
  send("session.error", { error: { name: "UnknownError", data: { message: "Bad gateway (HTTP 502) synthetic-private-detail" } } });
  send("session.idle");
  await done();
  assert.deepEqual(receipts, ["failed"]);
  assert.match(collectCardText(cards.at(-1)), /502/);
  assert.doesNotMatch(JSON.stringify(cards), /synthetic-private-detail|等待公开/);
  assert.doesNotMatch(collectCardText(cards.at(-1)), /正在第/);
  start();
  for (const role of ["user", "assistant"]) {
    send("message.updated", { info: { id: role, role } });
    send("message.part.updated", { part: { id: "part-" + role, messageID: role, type: "text",
      text: role === "user" ? "不能回显提问" : "快照里的答案" } });
  }
  send("session.status", { status: { type: "idle" } });
  await done();
  assert.deepEqual(receipts, ["failed", "completed"]);
  assert.match(collectCardText(cards.at(-1)), /快照里的答案/);
  assert.doesNotMatch(JSON.stringify(cards.at(-1)), /不能回显提问/);
  start();
  send("message.part.updated", { part: { id: "text", type: "text", text: "" } });
  for (const delta of ["超过", " ", "1000", " 个，", "再", "再", "核对"]) {
    send("message.part.delta", { partID: "text", field: "text", delta });
    await new Promise(resolve => setImmediate(resolve));
  }
  send("session.idle");
  await done();
  assert.match(collectCardText(cards.at(-1)), /超过 1000 个，再再核对/);
}

async function testOpenCodePostOrdering() {
  const { OpencodeRpcClient } = require("../src/infra/opencode/rpc-client");
  const originalFetch = globalThis.fetch;
  try {
    for (const outcome of ["delayed", "failure", "empty", "non-200", "streamed"]) {
      const client = new OpencodeRpcClient({ serverUrl: "http://opencode.test" });
      const events = [];
      const sessionID = "post-ordering";
      client.onMessage(m => events.push(m));
      client.threads.set(sessionID, { sessionId: sessionID });
      client.sseReady = Promise.resolve();
      let respond;
      globalThis.fetch = () => new Promise(resolve => { respond = resolve; });
      await client.sendUserMessage({ threadId: sessionID, text: "test" });
      const send = (type, fields = {}) => client.handleSseEvent({ type, properties: { sessionID, ...fields } });
      if (outcome === "streamed") {
        send("message.part.updated", { part: { type: "text", id: "message-text", text: "" } });
        send("message.part.delta", { field: "text", partID: "message-text", delta: "正文" });
      }
      send("session.status", { status: { type: "idle" } });
      send("session.idle");
      if (outcome !== "streamed") assert.equal(events.some(e => e.method === "turn/completed"), false);
      const info = { time: { completed: 123 }, finish: "stop" };
      if (outcome === "failure") info.error = { name: "APIError", data: { statusCode: 503, message: "sensitive" } };
      const parts = outcome === "empty" ? [] : [{ type: "text", text: "正文" }];
      respond({ ok: outcome !== "non-200", status: outcome === "non-200" ? 502 : 200, json: async () => ({ info, parts }) });
      await new Promise(resolve => setImmediate(resolve));
      const success = outcome === "delayed" || outcome === "streamed";
      const terminals = events.filter(e => ["turn/completed", "turn/failed"].includes(e.method));
      assert.deepEqual(terminals.map(e => e.method), [success ? "turn/completed" : "turn/failed"], outcome);
      const answers = events.filter(e => e.method === "item/agentMessage/delta" || e.params.item?.type === "agentMessage");
      assert.equal(answers.length, success ? 1 : 0, outcome);
      assert.equal(client.running.size, 0);
      if (outcome === "failure") assert.match(terminals[0].params.error.message, /503/);
      assert.doesNotMatch(JSON.stringify(events), /sensitive/);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
}

(async () => {
  await testOpenCodePostOrdering();
  await testOpenCodeDeliveryOutcomes();
  await testPrivateProgressWindow();
  await testPrivateProcessPages();
  await testOpenCodeSummaryRoundTrip();
  testPrivateChuangProgressAppearsInReasoningPanel();
  testGroupChuangReasoningFollowsConfiguredMode();
  await testReasoningTextDeltasAndChuangTextRefreshActualCards();
  const previousBackend = process.env.AGENT_BRIDGE_BACKEND;
  try {
    process.env.AGENT_BRIDGE_BACKEND = "chuang-os";
    await testChuangOsSummaryDeltasReachCardsWithoutLeakingToAnswer();
  } finally {
    if (previousBackend === undefined) delete process.env.AGENT_BRIDGE_BACKEND;
    else process.env.AGENT_BRIDGE_BACKEND = previousBackend;
  }
  await testChuangModelListUsesConfiguredModelList();
  console.log("Chuang progress reasoning fixtures ok");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
