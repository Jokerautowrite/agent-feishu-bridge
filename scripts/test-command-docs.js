#!/usr/bin/env node

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { buildHelpCardText, buildWelcomeCard } = require("../src/presentation/card/builders");
const { normalizeFeishuTextEvent, parseCommand } = require("../src/presentation/message/normalizers");
const { extractBindPath, extractModelValue } = require("../src/shared/command-parsing");
const { dispatchTextCommand } = require("../src/app/command-dispatcher");
const { sendApprovalPrompt } = require("../src/domain/approval/approval-service");

const root = path.resolve(__dirname, "..");
const docs = ["README.md", "docs/使用说明.md", "docs/飞书云文档正文.md"];
for (const relativePath of docs) {
  const content = fs.readFileSync(path.join(root, relativePath), "utf8");
  const staleLines = content.split("\n").filter((line) => (
    /`\/codex\s+/.test(line) && !/兼容/.test(line)
  ));
  assert.deepEqual(staleLines, [], `${relativePath} should document universal / commands`);
}

const welcome = JSON.stringify(buildWelcomeCard({ projectsRoot: "~/projects" }));
assert.match(welcome, /\/bind/);
assert.doesNotMatch(welcome, /\/codex bind/);
assert.match(welcome, /飞书应用必备配置/);

for (const installer of ["install.ps1", "install.sh"]) {
  const content = fs.readFileSync(path.join(root, installer), "utf8");
  assert.match(content, /antigravity/, `${installer} should offer the Antigravity backend`);
  assert.match(content, /gemini/, `${installer} should offer the Gemini backend`);
}

assert.match(buildHelpCardText(), /\/goal resume/);

// /antigravity 命令前缀解析回归测试
assert.equal(parseCommand("/antigravity new"), "new");
assert.equal(parseCommand("/antigravity model gemini-2.5-pro"), "model");
assert.equal(parseCommand("/antigravity bind /workspace/demo"), "bind");
assert.equal(parseCommand("/antigravity"), "unknown_command");
assert.equal(parseCommand("/antigravity unknown"), "unknown_command");
assert.equal(extractModelValue("/antigravity model gemini-2.5-pro"), "gemini-2.5-pro");
assert.equal(extractBindPath("/antigravity bind /workspace/demo"), "/workspace/demo");
const agNormalized = normalizeFeishuTextEvent({
  sender: { sender_type: "user", sender_id: { open_id: "synthetic-owner" } },
  message: {
    chat_id: "private-chat",
    chat_type: "p2p",
    message_type: "text",
    message_id: "ag-msg",
    content: JSON.stringify({ text: "/antigravity bind /workspace/demo" }),
  },
}, {});
assert.equal(agNormalized.command, "bind");

async function testGoalCommands() {
  const calls = [];
  let goal = null;
  let selectedThread = "synthetic-thread";
  let reply;
  const runtime = {
    backend: "codex",
    config: { adminOpenIds: ["synthetic-owner"] },
    getCurrentThreadContext: () => ({ bindingKey: "binding", workspaceRoot: "/fixture", threadId: selectedThread }),
    getCodexParamsForWorkspace: () => ({ model: "fixture-model" }),
    ensureThreadResumed: async (...args) => {
      assert.deepEqual(args, ["synthetic-thread", "fixture-model"]);
      assert.equal(runtime.goalReplyContextByThreadId.get(args[0]).chatId, "private-chat");
    },
    sendInfoCardMessage: async (message) => { reply = message; },
    codex: { sendRequest: async (method, params) => {
      calls.push([method, params]);
      assert.equal(params.threadId, "synthetic-thread");
      if (method === "thread/goal/get") return { result: { goal } };
      assert.equal(params.origin, "user");
      if (method === "thread/goal/clear") {
        goal = null;
        return { result: { cleared: true } };
      }
      assert.equal(method, "thread/goal/set");
      if (params.status === "active") {
        assert.equal(runtime.goalReplyContextByThreadId.get(params.threadId).chatId, "private-chat");
      }
      goal = { ...goal, ...params };
      return { result: { goal } };
    } },
  };
  function command(text, { chatType = "p2p", senderType = "user", openId = "synthetic-owner", chatId = "private-chat" } = {}) {
    const event = {
      sender: { sender_type: senderType, sender_id: { open_id: openId, user_id: "synthetic-owner" } },
      message: { chat_id: chatId, chat_type: chatType, message_type: "text", message_id: "message", content: JSON.stringify({ text }) },
    };
    return dispatchTextCommand(runtime, normalizeFeishuTextEvent(event, runtime.config));
  }
  assert.equal(await command("/goal Repair fixture", { chatType: "group" }), true);
  await command("/goal Repair fixture", { senderType: "app" });
  await command("/goal Repair fixture", { openId: "" });
  assert.equal(calls.length, 0, "only a private administrator user may access Goals");
  await command("/codex goal");
  assert.match(reply.text, /没有持久目标/);
  assert.equal(runtime.goalReplyContextByThreadId.size, 0);
  await command("/goal clear");
  assert.equal(calls.length, 1, "clear must require explicit confirmation");
  await command("/goal set Repair fixture");
  assert.equal(goal.objective, "Repair fixture");
  await command("/goal pause");
  await command("/goal Do not overwrite");
  assert.equal(goal.status, "paused");
  assert.equal(goal.objective, "Repair fixture");
  const before = calls.length;
  await command("/goal resume", { chatId: "different-chat" });
  assert.equal(calls.length, before);
  assert.match(reply.text, /原私聊/);
  await command("/goal resume");
  assert.equal(goal.status, "active");

  runtime.pendingChatContextByThreadId = new Map();
  runtime.bindingKeyByThreadId = new Map();
  runtime.pendingApprovalByThreadId = new Map([[goal.threadId, { requestId: "synthetic-request" }]]);
  runtime.sendInteractiveApprovalCard = async ({ chatId }) => assert.equal(chatId, "private-chat");
  assert.equal(await sendApprovalPrompt(runtime, { threadId: goal.threadId }), true);

  await command("/goal clear confirm");
  assert.equal(goal, null);
  assert.equal(runtime.goalReplyContextByThreadId.size, 0);
  selectedThread = "";
  const count = calls.length;
  await command("/goal set New objective");
  assert.equal(calls.length, count);
  assert.match(reply.text, /没有可操作/);
}

testGoalCommands().then(() => console.log("command docs and goal fixtures ok")).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
