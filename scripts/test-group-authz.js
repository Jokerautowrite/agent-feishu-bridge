#!/usr/bin/env node

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { checkGroupCommandAuthorization, onFeishuTextEvent } = require("../src/app/dispatcher");
const { createGroupAdminStore } = require("../src/domain/group/group-admin-store");

// 管理员来自"谁拉机器人进群"
const store = createGroupAdminStore({ persist: async () => {} });
store.addAdmin("oc_grp", "ou_owner");

const runtime = {
  groupAdmins: store,
  config: { adminOpenIds: [] },
};

(async () => {
  // 群聊命令：管理员可执行
  const ownerCmd = {
    chatType: "group",
    chatId: "oc_grp",
    senderId: "ou_owner",
    command: "where",
    text: "/where",
  };
  assert.strictEqual(await checkGroupCommandAuthorization(runtime, ownerCmd), true, "group admin command allowed");

  // 群聊命令：非管理员拒绝（静默）
  const strangerCmd = {
    chatType: "group",
    chatId: "oc_grp",
    senderId: "ou_stranger",
    command: "stop",
    text: "/stop",
  };
  assert.strictEqual(await checkGroupCommandAuthorization(runtime, strangerCmd), false, "group non-admin command rejected");

  // 群聊普通消息：人人可发（不是命令）
  const chatMsg = {
    chatType: "group",
    chatId: "oc_grp",
    senderId: "ou_stranger",
    command: "message",
    text: "随便聊聊",
  };
  assert.strictEqual(await checkGroupCommandAuthorization(runtime, chatMsg), true, "group plain chat allowed");

  // 私聊命令：不限制
  const p2pCmd = {
    chatType: "p2p",
    chatId: "ou_stranger",
    senderId: "ou_stranger",
    command: "bind",
    text: "/bind",
  };
  assert.strictEqual(await checkGroupCommandAuthorization(runtime, p2pCmd), true, "p2p command allowed");

  // 群聊命令：config 兜底管理员
  const configAdminRuntime = {
    groupAdmins: store,
    config: { adminOpenIds: ["ou_config_admin"] },
  };
  const configAdminCmd = {
    chatType: "group",
    chatId: "oc_grp",
    senderId: "ou_config_admin",
    command: "model",
    text: "/model",
  };
  assert.strictEqual(await checkGroupCommandAuthorization(configAdminRuntime, configAdminCmd), true, "config admin allowed");

  // privateAdminOnly 下团队群机器人转发也必须校验白名单
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "group-authz-test-"));
  try {
    const makeEvent = (senderOpenId, messageId) => ({
      sender: {
        sender_type: "app",
        sender_id: { open_id: senderOpenId, user_id: "" },
      },
      message: {
        chat_id: "oc_team",
        chat_type: "group",
        message_id: messageId,
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 请协同处理" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_self" }, name: "机器人" }],
      },
    });
    const makePrivateRuntime = (teamGroupBotOpenIds) => {
      const seen = { resolved: 0, chatTypes: 0 };
      return {
        seen,
        groupAdmins: store,
        config: {
          privateAdminOnly: true,
          privateAdminGroupChats: ["oc_team"],
          teamGroupChats: ["oc_team"],
          teamGroupContextDir: tmpDir,
          teamGroupBotRelay: true,
          teamGroupBotOpenIds,
          botOpenId: "ou_self",
          adminOpenIds: ["ou_owner"],
          defaultWorkspaceId: "ws-default",
        },
        setChatType() { seen.chatTypes += 1; },
        async dispatchTextCommand() { return false; },
        async resolveGroupSenderName() { return "peer"; },
        async resolveWorkspaceContext() { seen.resolved += 1; return null; },
        async sendInfoCardMessage() {},
        async sendWelcomeCard() {},
      };
    };

    const origLog = console.log;
    console.log = () => {};
    try {
      const emptyRuntime = makePrivateRuntime([]);
      await onFeishuTextEvent(emptyRuntime, makeEvent("ou_peer_1", "evt-empty"));
      assert.strictEqual(emptyRuntime.seen.chatTypes, 0, "privateAdminOnly blocks bot when allowlist is empty");
      assert.strictEqual(emptyRuntime.seen.resolved, 0);

      const outsideRuntime = makePrivateRuntime(["ou_peer_ok"]);
      await onFeishuTextEvent(outsideRuntime, makeEvent("ou_peer_evil", "evt-outside"));
      assert.strictEqual(outsideRuntime.seen.chatTypes, 0, "privateAdminOnly blocks bot outside allowlist");
      assert.strictEqual(outsideRuntime.seen.resolved, 0);

      const allowedRuntime = makePrivateRuntime([" ou_peer_ok "]);
      await onFeishuTextEvent(allowedRuntime, makeEvent(" ou_peer_ok ", "evt-ok"));
      assert.strictEqual(allowedRuntime.seen.chatTypes, 1, "privateAdminOnly allows allowlisted bot (trimmed)");
      assert.strictEqual(allowedRuntime.seen.resolved, 1, "allowlisted bot reaches downstream dispatch");
    } finally {
      console.log = origLog;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log("group-authz tests OK");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
