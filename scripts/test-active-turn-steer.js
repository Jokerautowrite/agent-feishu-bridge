const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { execPath } = process;
const { createRequire } = require("node:module");
const fs = require("node:fs");
const vm = require("node:vm");
const { CodexRpcClient } = require("../src/infra/codex/rpc-client");
const { CodexRpcClient: ChuangRpcClient } = require("../src/infra/chuang/rpc-client");
const { OpencodeRpcClient } = require("../src/infra/opencode/rpc-client");
const { onFeishuTextEvent, onCodexMessage } = require("../src/app/dispatcher");
const { handleStopCommand } = require("../src/app/codex-event-service");

async function main() {
  await testRpcClientBuildsTurnSteerRequest();
  await testRunningTurnMessagesAreSerializedAsSteering();
  await testRejectModeKeepsLegacyBusyMessage();
  await testClaudeFollowUpsWaitForTerminalDelivery();
  await testClaudeTerminalWaitsForProcessClose();
  await testNativeSteerRaces();
  await testUnknownSteerResultIsNotReplayed();
  await testChuangGuidanceAttachments();
  await testStopCancelsFollowUpsWithoutTerminal();
  await testFailedFollowUpDoesNotStrandQueue();
  console.log("active turn steer fixtures ok");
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

async function testClaudeFollowUpsWaitForTerminalDelivery() {
  const { runtime, starts, cards, terminal, settleDelivery } = createQueueFixture();
  delete runtime.codex.steerTurn;
  await onFeishuTextEvent(runtime, buildTextEvent("one", "first follow-up"));
  terminal("turn-1");
  await onFeishuTextEvent(runtime, buildTextEvent("two", "second follow-up"));
  assert.deepEqual(starts, [], "terminal delivery still owns the old turn context");
  assert.ok(cards.every((card) => card.text.includes("已排入下一轮队列")));

  settleDelivery();
  await nextTick();
  assert.deepEqual(starts, ["one"]);
  terminal("turn-1"); // late duplicate must not release the new turn
  await nextTick();
  assert.deepEqual(starts, ["one"]);
  terminal("turn-one", "turn/failed");
  await nextTick();
  assert.deepEqual(starts, ["one", "two"]);
  assert.equal(runtime.threadFollowUps.size, 0);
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
  const { runtime, settleDelivery } = createQueueFixture();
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
  assert.equal(calls.length, 3);
  children[2].emit("close", 0);
  await nextTick();
}

async function testNativeSteerRaces() {
  for (const name of ["opencode", "chuang"]) {
    const { runtime, starts, cards, terminal, settleDelivery } = createQueueFixture();
    const backend = name === "opencode" ? new OpencodeRpcClient({}) : new ChuangRpcClient({});
    if (name === "opencode") backend.running.set("thread-1", { turnId: "already-next" });
    else backend.sendRequestProtected = async () => { throw new Error("turn has already ended"); };
    runtime.codex.steerTurn = async (params) => {
      terminal("turn-1");
      return backend.steerTurn(params);
    };
    await onFeishuTextEvent(runtime, buildTextEvent(name, "follow-up"));
    assert.deepEqual(starts, []);
    assert.match(cards[0].text, /已排入下一轮队列/);
    settleDelivery();
    await nextTick();
    assert.deepEqual(starts, [name]);
    assert.ok(cards.every((card) => card.kind !== "error"));
  }
  const { runtime, starts, terminal, settleDelivery } = createQueueFixture();
  runtime.codex.steerTurn = async () => {
    terminal("turn-1");
    settleDelivery();
    await nextTick();
    throw new Error("no active turn");
  };
  await onFeishuTextEvent(runtime, buildTextEvent("idle", "start immediately"));
  assert.deepEqual(starts, ["idle"]);
}

async function testUnknownSteerResultIsNotReplayed() {
  const { runtime, starts, cards, terminal, settleDelivery } = createQueueFixture();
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

async function testStopCancelsFollowUpsWithoutTerminal() {
  for (const interruptFails of [false, true]) {
    const { runtime, starts, cards } = createQueueFixture();
    delete runtime.codex.steerTurn;
    runtime.getBindingContext = () => ({ bindingKey: "binding-1", workspaceRoot: "/workspace" });
    runtime.resolveThreadIdForBinding = () => "thread-1";
    let interrupt;
    runtime.codex.sendRequest = async (method, params) => {
      interrupt = { method, params, queued: runtime.threadFollowUps.has("thread-1") };
      if (interruptFails) throw new Error("fixture interrupt failed");
    };
    await onFeishuTextEvent(runtime, buildTextEvent("queued-one", "first follow-up"));
    await onFeishuTextEvent(runtime, buildTextEvent("queued-two", "second follow-up"));
    await handleStopCommand(runtime, { chatId: "chat-1", messageId: "stop" });
    assert.deepEqual(interrupt, {
      method: "turn/interrupt", params: { threadId: "thread-1", turnId: "turn-1" }, queued: false,
    });
    assert.equal(runtime.activeTurnIdByThreadId.has("thread-1"), false);
    assert.equal(runtime.threadFollowUps.has("thread-1"), false);
    assert.match(cards.at(-1).text, /已同时取消 2 条排队消息/);
    assert.match(cards.at(-1).text, interruptFails ? /停止请求未确认/ : /已发送停止请求/);
    await onFeishuTextEvent(runtime, buildTextEvent("recovered", "start after stop"));
    assert.deepEqual(starts, ["recovered"]);
  }
}

async function testFailedFollowUpDoesNotStrandQueue() {
  const { runtime, starts, cards, terminal, settleDelivery } = createQueueFixture();
  delete runtime.codex.steerTurn;
  const send = runtime.ensureThreadAndSendMessage;
  const attempted = [];
  runtime.ensureThreadAndSendMessage = async (message) => {
    attempted.push(message.normalized.messageId);
    if (message.normalized.messageId === "failed") throw new Error("fixture send failed");
    return send(message);
  };
  runtime.clearPendingReactionForBinding = async () => {};
  await onFeishuTextEvent(runtime, buildTextEvent("failed", "first follow-up"));
  await onFeishuTextEvent(runtime, buildTextEvent("next", "second follow-up"));
  terminal("turn-1");
  settleDelivery();
  await nextTick();
  assert.deepEqual(attempted, ["failed", "next"]);
  assert.deepEqual(starts, ["next"]);
  assert.equal(runtime.threadFollowUps.size, 0);
  assert.ok(cards.some((card) => card.replyToMessageId === "failed" && /处理失败/.test(card.text)));
}

function createQueueFixture() {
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
