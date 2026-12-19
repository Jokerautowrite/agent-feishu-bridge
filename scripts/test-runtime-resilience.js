const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { FeishuBotRuntime } = require("../src/app/feishu-bot-runtime");
const { SessionStore } = require("../src/infra/storage/session-store");

async function testStartupRetry() {
  const calls = [];
  const delays = [];
  let connectCount = 0;
  let initializeCount = 0;
  const runtime = {
    config: { feishu: { appId: "test" } },
    validateConfig() {},
    initializeFeishuSdk() {},
    codex: {
      async connect() {
        calls.push("connect");
        if (++connectCount <= 2) throw new TypeError("fetch failed");
      },
      async initialize() {
        calls.push("initialize");
        if (++initializeCount === 1) throw new Error("RPC timed out");
      },
    },
    groupAdmins: { loadFromSnapshot() {} },
    sessionStore: { getGroupAdmins() {} },
    async refreshAvailableModelCatalogAtStartup() {},
    startLongConnection() { calls.push("feishu"); },
    startProactiveOutboxPolling() {},
    startStaleTurnWatchdog() {},
    startRuntimeKeepalive() {},
  };
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (callback, delay) => { delays.push(delay); queueMicrotask(callback); };
  try {
    await FeishuBotRuntime.prototype.start.call(runtime);
    assert.deepEqual(calls, ["connect", "connect", "connect", "initialize", "initialize", "feishu"]);
    assert.deepEqual(delays, [250, 500, 250]);

    let attempts = 0;
    runtime.codex.connect = async () => { attempts++; throw new TypeError("fetch failed"); };
    await assert.rejects(FeishuBotRuntime.prototype.start.call(runtime), /fetch failed/);
    assert.equal(attempts, 4);
    assert.deepEqual(delays.slice(3), [250, 500, 1000]);
    assert.equal(calls.filter((call) => call === "feishu").length, 1, "retry exhaustion must not start Feishu");

    runtime.codex.connect = async () => { attempts++; throw new Error("HTTP 401"); };
    await assert.rejects(FeishuBotRuntime.prototype.start.call(runtime), /HTTP 401/);
    assert.equal(attempts, 5, "permanent errors fail immediately");
  } finally {
    global.setTimeout = originalSetTimeout;
  }
}

function testSilentEvents() {
  let handlers;
  class EventDispatcher {
    register(entries) { handlers = entries; return this; }
  }
  FeishuBotRuntime.prototype.startLongConnection.call({
    lark: { EventDispatcher },
    wsClient: { start({ eventDispatcher }) { assert.ok(eventDispatcher instanceof EventDispatcher); } },
  });
  for (const name of [
    "im.message.reaction.created_v1", "im.message.reaction.deleted_v1", "im.message.message_read_v1",
    "im.chat.access_event.bot_p2p_chat_entered_v1",
  ]) assert.equal(handlers[name]({}), undefined);
  for (const name of ["im.message.receive_v1", "card.action.trigger", "im.chat.member.bot.added_v1"]) {
    assert.equal(typeof handlers[name], "function");
  }
}

async function testExitFlush() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-runtime-resilience-"));
  const cli = fs.readFileSync(path.join(__dirname, "../bin/agent-bridge.js"), "utf8");
  const shim = fs.readFileSync(path.join(__dirname, "../bin/codex-im.js"), "utf8");
  const requiredModules = [];
  vm.runInNewContext(shim, { require(id) { requiredModules.push(id); } });
  assert.deepEqual(requiredModules, ["./agent-bridge"], "bin/codex-im.js must forward to ./agent-bridge");
  for (const event of ["SIGINT", "SIGTERM", "beforeExit", "exit", "uncaughtExceptionMonitor", "unhandledRejection", "startup failure"]) {
    const filePath = path.join(temp, `${event}.json`);
    const sessionStore = new SessionStore({ filePath });
    sessionStore.state.chatTypesByChatId["fixture-chat"] = "p2p";
    sessionStore.scheduleSave(60_000);
    const fakeProcess = Object.assign(new EventEmitter(), { env: {}, exit(code) { this.exitCode = code; } });
    vm.runInNewContext(cli, {
      process: fakeProcess,
      console: { error() {} },
      require(id) {
        if (id === "../src/index") {
          return { async main({ onRuntime }) {
            onRuntime({ sessionStore, flushSessionStore: FeishuBotRuntime.prototype.flushSessionStore });
            if (event === "startup failure") throw new Error("synthetic startup error");
          } };
        }
        return id === "fs" ? fs : require("../src/shared/log-redaction");
      },
    });
    if (event !== "startup failure") fakeProcess.emit(event, 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sessionStore.hasPendingSave(), false, event);
    assert.equal(new SessionStore({ filePath }).getChatTypes()["fixture-chat"], "p2p", event);
    if (event === "SIGINT") assert.equal(fakeProcess.exitCode, 130);
    if (event === "SIGTERM") assert.equal(fakeProcess.exitCode, 143);
    if (event === "startup failure") assert.equal(fakeProcess.exitCode, 1);
  }
}

async function main() {
  await testStartupRetry();
  testSilentEvents();
  await testExitFlush();
  console.log("Runtime resilience fixtures ok");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
