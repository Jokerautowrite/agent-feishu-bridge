#!/usr/bin/env node
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const teamGroup = require("../src/domain/group/team-group");
const { applyGroupMentionPolicy } = require("../src/app/dispatcher");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-group-test-"));
(async () => {
  try {
    const cfg = {
      teamGroupChats: ["oc_team1"],
      teamGroupContextDir: tmpDir,
    };
    assert.strictEqual(teamGroup.isTeamGroup(cfg, "oc_team1"), true);
    assert.strictEqual(teamGroup.isTeamGroup(cfg, "oc_other"), false);

    teamGroup.recordTeamMessage(cfg, {
      chatId: "oc_team1", messageId: "m1", senderType: "user", senderId: "ou_dad", text: "今天先优化预算熔断", hop: 0,
    });
    // Duplicate messageId ignored
    teamGroup.recordTeamMessage(cfg, {
      chatId: "oc_team1", messageId: "m1", senderType: "user", senderId: "ou_dad", text: "dup", hop: 0,
    });
    teamGroup.recordTeamMessage(cfg, {
      chatId: "oc_team1", messageId: "m2", senderType: "app", senderId: "ou_b1", senderLabel: "peer", text: "收到，我检查了 cost_guard", hop: 1,
    });
    teamGroup.recordTeamMessage(cfg, {
      chatId: "oc_team1", messageId: "m3", senderType: "bot", senderId: "ou_b2", senderLabel: "peer", text: "我来写单测", hop: 2,
    });
    assert.strictEqual(teamGroup.getCurrentBotHop(cfg, "oc_team1"), 2);

    // Secret redacted
    teamGroup.recordTeamMessage(cfg, {
      chatId: "oc_team1", messageId: "m4", senderType: "user", senderId: "ou_dad", text: "sk-" + "1234567890abcdef1234", hop: 0,
    });
    assert.strictEqual(teamGroup.getCurrentBotHop(cfg, "oc_team1"), 0);

    const ctx = teamGroup.buildTeamContextPrefix(cfg, "oc_team1", "m2");
    assert(ctx.includes("[老爸] 今天先优化预算熔断"));
    assert(!ctx.includes("我检查了 cost_guard"));
    assert(ctx.includes("[已脱敏敏感片段]"));
    assert(!ctx.includes("1234567890abcdef1234"));

    const makeBotMessage = (senderId, messageId) => ({
      chatType: "group",
      chatId: "oc_team1",
      messageId,
      senderType: "app",
      senderId,
      senderUserId: "",
      text: "@机器人 请帮忙核对",
      mentions: [{ key: "@机器人", openId: "ou_self", userId: "", name: "机器人" }],
      command: "message",
    });

    const origLog = console.log;
    const logs = [];
    console.log = (...args) => logs.push(args.join(" "));
    try {
      // 白名单为空：必须 fail-closed 拦截并记录清晰日志
      const emptyAllowRuntime = {
        config: {
          teamGroupChats: ["oc_team1"],
          teamGroupContextDir: tmpDir,
          teamGroupBotRelay: true,
          teamGroupBotOpenIds: [],
          botOpenId: "ou_self",
        },
      };
      assert.strictEqual(
        await applyGroupMentionPolicy(emptyAllowRuntime, makeBotMessage("ou_peer_1", "relay-1")),
        null,
        "empty bot allowlist must fail closed"
      );
      assert(
        logs.some((line) => line.includes("team-group bot relay ignored (bot allowlist is empty)")),
        "empty allowlist should log explicit reason"
      );

      // 白名单外机器人：必须拦截
      const allowRuntime = {
        config: {
          teamGroupChats: ["oc_team1"],
          teamGroupContextDir: tmpDir,
          teamGroupBotRelay: true,
          teamGroupBotOpenIds: [" ou_peer_ok "],
          botOpenId: "ou_self",
        },
      };
      assert.strictEqual(
        await applyGroupMentionPolicy(allowRuntime, makeBotMessage("ou_peer_evil", "relay-2")),
        null,
        "bot outside allowlist must be blocked"
      );
      assert(
        logs.some((line) => line.includes("team-group bot relay ignored (bot not in allowlist)")),
        "non-allowlisted bot should log explicit reason"
      );

      // 白名单内机器人（含首尾空白 trim 对齐）：放行
      const allowed = await applyGroupMentionPolicy(allowRuntime, makeBotMessage(" ou_peer_ok ", "relay-3"));
      assert(allowed, "allowlisted bot should pass");
      assert.strictEqual(allowed.isTeamBotRelay, true);
      assert.strictEqual(allowed.text, "请帮忙核对");
    } finally {
      console.log = origLog;
    }

    console.log("team-group tests OK");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
