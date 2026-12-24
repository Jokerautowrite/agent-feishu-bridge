const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { execPath } = process;
const { createRequire } = require("node:module");
const fs = require("node:fs");
const vm = require("node:vm");
const { CodexRpcClient } = require("../src/infra/codex/rpc-client");
const { CodexProviderRouter } = require("../src/infra/codex/provider-router");
const { CodexRpcClient: ChuangRpcClient } = require("../src/infra/chuang/rpc-client");
const { OpencodeRpcClient } = require("../src/infra/opencode/rpc-client");
const { onFeishuTextEvent, onCodexMessage } = require("../src/app/dispatcher");
const { readConfig } = require("../src/infra/config/config");

async function main() {
  if (!process.env.AGENT_BRIDGE_ACTIVE_TURN_FOLLOW_UP_MODE && !process.env.CODEX_IM_ACTIVE_TURN_FOLLOW_UP_MODE) {
    assert.equal(readConfig().activeTurnFollowUpMode, "steer");
  }
  await testRpcClientBuildsTurnSteerRequest();
  const provider = await CodexProviderRouter.prototype.steerTurn.call({
    threadProvider: new Map([["thread", "running"]]),
    providerForThread: () => ({ provider: "fallback" }),
    ensureClient: async name => ({ steerTurn: () => name }),
  }, { threadId: "thread", expectedTurnId: "turn" });
  assert.equal(provider, "running");
  await testRunningTurnMessagesAreSerializedAsSteering();
  await testOpenCodeProgress();
  await testRejectModeKeepsLegacyBusyMessage();
  await testNeverQueuesDuringSettlement();
  await testClaudeTerminalWaitsForProcessClose();
  await testNativeSteerRaces();
  await testUnknownSteerResultIsNotReplayed();
  await testChuangGuidanceAttachments();
  await testTurnChangedDuringPreparation();
  await testUnconsumedGuidance();
  console.log("active turn steer fixtures ok");
}

async function testOpenCodeProgress() {
  const cards = [];
  let steers = 0;
  const runtime = createRuntime({
    steerTurn: async () => ({ delivery: ++steers === 1 ? "queued" : "delivered" }),
    sendInfoCardMessage: async payload => cards.push(payload.text),
  });
  runtime.backend = "opencode";
  runtime.deliveryReceipts = { markTurnStarted: () => assert.fail("steers and status are not new runs") };
  runtime.setChatType = () => {};
  runtime.getCurrentThreadContext = () => ({ threadId: "thread-1" });
  runtime.codex.getTurnProgress = () => ({
    waitingSince: Date.now() - 65000, command: true, delivered: 0, queued: 1,
  });
  const send = text => {
    const event = buildTextEvent(`msg-${cards.length}`, text);
    event.message.chat_type = "p2p";
    return onFeishuTextEvent(runtime, event);
  };
  await send("follow up");
  assert.match(cards[0], /等待命令返回已 1 分.*\n.*已提交本轮引导/);
  assert.doesNotMatch(cards[0], /实时注入/);
  await send("/progress");
  assert.match(cards[1], /1 条待确认/);
  assert.equal(steers, 1);
  await send("next");
  assert.match(cards[2], /已进入会话/);
  runtime.activeTurnIdByThreadId.clear();
  await send("/progress");
  assert.match(cards[3], /没有.*任务/);
  assert.equal(steers, 2);
}

async function testRpcClientBuildsTurnSteerRequest() {
  const client = new CodexRpcClient({});
  let captured = null;
  client.sendRequest = async (method, params) => {
    captured = { method, params };
    return { turnId: "turn-1" };
  };

  await client.steerTurn({
    threadId: "thread-1",
    expectedTurnId: "turn-1",
    text: "只查日志，不要改文件",
    attachments: [{ kind: "image", filePath: "/workspace/screenshot.png" }],
    clientUserMessageId: "message-1",
  });

  assert.deepEqual(captured, {
    method: "turn/steer",
    params: {
      threadId: "thread-1",
      expectedTurnId: "turn-1",
      clientUserMessageId: "message-1",
      input: [
        { type: "text", text: "只查日志，不要改文件" },
        { type: "localImage", path: "/workspace/screenshot.png" },
      ],
    },
  });
}

async function testRunningTurnMessagesAreSerializedAsSteering() {
  const firstGate = deferred();
  const calls = [];
  const cards = [];
  const runtime = createRuntime({
    steerTurn: async (params) => {
      calls.push(`start:${params.clientUserMessageId}`);
      if (params.clientUserMessageId === "message-1") {
        await firstGate.promise;
      }
      calls.push(`done:${params.clientUserMessageId}`);
      return { turnId: "turn-1" };
    },
    sendInfoCardMessage: async (payload) => cards.push(payload),
  });

  const first = onFeishuTextEvent(runtime, buildTextEvent("message-1", "只看错误日志"));
  await nextTick();
  assert.deepEqual(calls, ["start:message-1"]);

  const second = onFeishuTextEvent(runtime, buildTextEvent("message-2", "不要重启服务"));
  await nextTick();
  assert.deepEqual(calls, ["start:message-1"]);

  firstGate.resolve();
  await Promise.all([first, second]);

  assert.deepEqual(calls, [
    "start:message-1",
    "done:message-1",
    "start:message-2",
    "done:message-2",
  ]);
  assert.equal(cards.length, 2);
  assert.ok(cards.every((card) => card.kind === "progress"));
  assert.ok(cards.every((card) => card.text.includes("作为“引导”")));
  assert.ok(cards.every((card) => card.text.includes("当前任务已运行")));
  assert.equal(runtime.threadMessageOperations.size, 0);
}

async function testRejectModeKeepsLegacyBusyMessage() {
  const cards = [];
  const runtime = createRuntime({
    activeTurnFollowUpMode: "reject",
    steerTurn: async () => {
      throw new Error("turn/steer should not run in reject mode");
    },
    sendInfoCardMessage: async (payload) => cards.push(payload),
  });

  await onFeishuTextEvent(runtime, buildTextEvent("message-3", "改成只读"));

  assert.equal(cards.length, 1);
  assert.match(cards[0].text, /当前线程还有任务在运行/);
}

async function testNeverQueuesDuringSettlement() {
  const { runtime, starts, cards, terminal, settleDelivery } = createTurnFixture();
  delete runtime.codex.steerTurn;
  await onFeishuTextEvent(runtime, buildTextEvent("one", "first follow-up"));
  terminal("turn-1");
  await onFeishuTextEvent(runtime, buildTextEvent("two", "second follow-up"));
  assert.deepEqual(starts, [], "terminal delivery still owns the old turn context");
  assert.ok(cards.every(card => card.text.includes("不会在下一轮自动执行")));
  settleDelivery();
  await nextTick();
  assert.deepEqual(starts, []);
  assert.equal(runtime.threadFollowUps, undefined);
}

async function testClaudeTerminalWaitsForProcessClose() {
  const calls = [];
  const children = [];
  const filename = require.resolve("../src/infra/claude/rpc-client");
  const module = { exports: {} };
  const load = createRequire(filename);
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module, process, Buffer, console, setTimeout, clearTimeout,
    require(id) {
      if (id !== "child_process") return load(id);
      return { spawn(_command, args) {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = (signal) => { child.signal = signal; };
        children.push(child);
        calls.push(args);
        return child;
      } };
    },
  }, { filename });
  const { runtime, settleDelivery } = createTurnFixture();
  const backend = new module.exports.ClaudeRpcClient({ command: execPath, ccSwitchModels: [] });
  backend.loadCcSwitchModels = async () => [];
  backend.contextWindowForModel = async () => 0;
  runtime.activeTurnIdByThreadId.clear();
  runtime.currentRunKeyByThreadId.clear();
  runtime.codex = backend;
  backend.onMessage((message) => onCodexMessage(runtime, message));
  runtime.ensureThreadAndSendMessage = async ({ threadId, normalized }) => {
    await backend.sendUserMessage({ threadId, text: normalized.text });
    return threadId;
  };
  settleDelivery();

  await onFeishuTextEvent(runtime, buildTextEvent("claude-first", "first"));
  await onFeishuTextEvent(runtime, buildTextEvent("claude-next", "next"));
  children[0].stdout.emit("data", Buffer.from(`{"type":"system","subtype":"init","session_id":"fixture-session"}\n{"type":"result","is_error":true,"result":"fixture error"}\n`));
  await nextTick();
  assert.equal(calls.length, 1, "a result event is not a process exit");
  children[0].emit("close", 1);
  await nextTick();
  assert.equal(calls.length, 1, "no replay on close");
  await onFeishuTextEvent(runtime, buildTextEvent("new", "fresh"));
  assert.equal(calls.length, 2);
  assert.equal(calls[1][calls[1].indexOf("--resume") + 1], "fixture-session");

  await onFeishuTextEvent(runtime, buildTextEvent("claude-after-stop", "after stop"));
  const interrupt = backend.interrupt("thread-1");
  await nextTick();
  assert.equal(children[1].signal, "SIGTERM");
  assert.equal(calls.length, 2, "a stop signal must not release the resume slot");
  children[1].emit("close", null);
  await interrupt;
  await nextTick();
  assert.equal(calls.length, 2, "no replay after interrupt");
  await onFeishuTextEvent(runtime, buildTextEvent("fresh", "fresh"));
  assert.equal(calls.length, 3);
  children[2].emit("close", 0);
  await nextTick();
}

async function testNativeSteerRaces() {
  for (const name of ["opencode", "chuang"]) {
    const { runtime, starts, cards, terminal, settleDelivery } = createTurnFixture();
    const backend = name === "opencode" ? new OpencodeRpcClient({}) : new ChuangRpcClient({});
    if (name === "opencode") backend.running.set("thread-1", { turnId: "already-next" });
    else backend.sendRequestProtected = async () => { throw new Error("turn has already ended"); };
    runtime.codex.steerTurn = async (params) => {
      terminal("turn-1");
      return backend.steerTurn(params);
    };
    await onFeishuTextEvent(runtime, buildTextEvent(name, "follow-up"));
    assert.deepEqual(starts, []);
    assert.match(cards[0].text, /不会在下一轮自动执行/);
    settleDelivery();
    await nextTick();
    assert.deepEqual(starts, []);
    assert.equal(cards.length, 1);
  }
  const { runtime, starts, terminal, settleDelivery } = createTurnFixture();
  runtime.codex.steerTurn = async () => {
    terminal("turn-1");
    settleDelivery();
    await nextTick();
    throw new Error("no active turn");
  };
  await onFeishuTextEvent(runtime, buildTextEvent("idle", "start immediately"));
  assert.deepEqual(starts, []);
}

async function testUnknownSteerResultIsNotReplayed() {
  const { runtime, starts, cards, terminal, settleDelivery } = createTurnFixture();
  let calls = 0;
  runtime.codex.steerTurn = async () => {
    calls++;
    terminal("turn-1");
    throw new Error("socket closed");
  };
  await onFeishuTextEvent(runtime, buildTextEvent("unknown", "follow-up"));
  settleDelivery();
  await nextTick();
  assert.equal(calls, 1);
  assert.deepEqual(starts, []);
  assert.match(cards[0].text, /未能确认.*没有自动重试/);
}

async function testChuangGuidanceAttachments() {
  const backend = new ChuangRpcClient({});
  backend.sendRequestProtected = async (method, params) => {
    assert.equal(method, "turn/guidance");
    return params;
  };
  const params = { threadId: "thread-1", expectedTurnId: "turn-1", text: "review", clientUserMessageId: "message-1" };
  const withFile = await backend.steerTurn({ ...params, attachments: [{ filePath: "/workspace/test file.txt" }] });
  assert.deepEqual(withFile, {
    threadId: "thread-1", turnId: "turn-1", clientUserMessageId: "message-1",
    text: 'review\n\n[附件]\n"/workspace/test file.txt"',
  });
  for (const attachments of [null, undefined]) {
    assert.equal((await backend.steerTurn({ ...params, attachments })).text, "review");
    await assert.rejects(backend.steerTurn({ ...params, text: "", attachments }), /requires non-empty text/);
  }
  const fileOnly = await backend.steerTurn({
    ...params,
    text: "",
    attachments: [null, { filePath: " " }, { path: "/workspace/test file.txt" }],
  });
  assert.equal(fileOnly.text, '[附件]\n"/workspace/test file.txt"');
}

async function testTurnChangedDuringPreparation() {
  const { runtime, starts, cards } = createTurnFixture();
  runtime.resolveThreadIdForBinding = () => "thread-1";
  runtime.resolveWorkspaceThreadState = async () => {
    runtime.activeTurnIdByThreadId.clear();
    return { threadId: "thread-1" };
  };
  await onFeishuTextEvent(runtime, buildTextEvent("slow", "guidance"));
  assert.deepEqual(starts, []);
  assert.match(cards[0].text, /不会在下一轮自动执行/);
}

async function testUnconsumedGuidance() {
  const { runtime, cards } = createTurnFixture();
  runtime.pendingChatContextByThreadId.set("thread-1", { chatId: "chat", messageId: "root" });
  for (const turnId of ["stale", "turn-1"]) {
    onCodexMessage(runtime, { method: "turn/guidanceUnconsumed",
      params: { threadId: "thread-1", turnId, items: ["private-note"] } });
  }
  assert.equal(cards.length, 1);
  assert.match(cards[0].text, /1 条引导/);
  assert.doesNotMatch(cards[0].text, /private-note/);
}

function createTurnFixture() {
  const threadId = "thread-1";
  const starts = [];
  const cards = [];
  const gate = deferred();
  const runtime = createRuntime({ sendInfoCardMessage: async (card) => cards.push(card) });
  const emit = (method, turnId) => onCodexMessage(runtime, { method, params: { threadId, turnId } });
  Object.assign(runtime, {
    pendingChatContextByThreadId: new Map(),
    currentRunKeyByThreadId: new Map([[threadId, `${threadId}:turn-1`]]),
    assistantDeltaSeenByRunKey: new Map(),
    pruneRuntimeMapSizes() {},
    clearPendingReactionForThread: async () => {},
    setPendingBindingContext() {},
    setPendingThreadContext(id, normalized) { this.pendingChatContextByThreadId.set(id, normalized); },
    addPendingReaction: async () => {},
    movePendingReactionToThread() {},
    cleanupThreadRuntimeState(id) {
      this.activeTurnIdByThreadId.delete(id);
      this.pendingChatContextByThreadId.delete(id);
    },
    deliverToFeishu: async ({ payload }) => payload.turnId === "turn-1" && gate.promise,
    ensureThreadAndSendMessage: async ({ normalized }) => {
      assert.ok(!runtime.activeTurnIdByThreadId.has(threadId), "no parallel start");
      starts.push(normalized.messageId);
      emit("turn/started", `turn-${normalized.messageId}`);
      return threadId;
    },
  });
  return { runtime, starts, cards, terminal: (id, method = "turn/completed") => emit(method, id), settleDelivery: gate.resolve };
}

function createRuntime({
  activeTurnFollowUpMode = "steer",
  steerTurn = async () => ({ turnId: "turn-1" }),
  sendInfoCardMessage = async () => null,
} = {}) {
  const threadId = "thread-1";
  return {
    config: {
      defaultWorkspaceId: "default",
      activeTurnFollowUpMode,
    },
    activeTurnIdByThreadId: new Map([[threadId, "turn-1"]]),
    activeTurnStartedAtByThreadId: new Map([[threadId, Date.now() - 72000]]),
    pendingApprovalByThreadId: new Map(),
    codex: { steerTurn },
    dispatchTextCommand: async () => false,
    resolveWorkspaceContext: async () => ({
      bindingKey: "binding-1",
      workspaceRoot: "/workspace",
    }),
    resolveWorkspaceThreadState: async () => ({ threadId }),
    sendInfoCardMessage,
  };
}

function buildTextEvent(messageId, text) {
  return {
    message: {
      message_type: "text",
      message_id: messageId,
      chat_id: "chat-1",
      content: JSON.stringify({ text }),
    },
    sender: {
      sender_id: {
        open_id: "user-1",
      },
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function nextTick() {
  return new Promise((resolve) => setImmediate(resolve));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
