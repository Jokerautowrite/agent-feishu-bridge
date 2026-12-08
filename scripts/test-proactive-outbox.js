#!/usr/bin/env node

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  pollProactiveOutboxOnce,
  resolveProactiveChatId,
} = require("../src/app/proactive-outbox-runtime");

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proactive-outbox-"));
  const outbox = path.join(root, "outbox");
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(
    path.join(outbox, "proactive-1.json"),
    JSON.stringify({
      id: "1",
      workspace_root: "/data/chuang-agent",
      text: "报价会议改期到明早九点",
    })
  );
  fs.writeFileSync(path.join(outbox, "invalid.json"), "{");

  const sent = [];
  const adapter = {
    sendResourceMessage: async (payload) => {
      sent.push(payload);
      return { message_id: "om_test" };
    },
  };
  const sessionStore = {
    listBindings: () => [
      { chatId: "oc_other", activeWorkspaceRoot: "/data/other" },
      { chatId: "oc_target", activeWorkspaceRoot: "/data/chuang-agent/" },
    ],
  };

  const report = await pollProactiveOutboxOnce({
    dir: outbox,
    feishuAdapter: adapter,
    sessionStore,
  });
  assert.deepStrictEqual(report, {
    scanned: 2,
    sent: 1,
    archived: 1,
    skipped: 1,
    failed: 0,
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, "oc_target");
  assert.equal(JSON.parse(sent[0].content).text, "报价会议改期到明早九点");
  assert.equal(fs.readdirSync(outbox).filter((name) => name.endsWith(".json")).length, 1);
  assert.equal(
    fs.readdirSync(path.join(outbox, "archive")).filter((name) => name.endsWith(".json")).length,
    1
  );

  assert.equal(
    resolveProactiveChatId({
      entry: { workspace_root: "/data/none" },
      bindings: [{ chatId: "oc_only", activeWorkspaceRoot: "/data/one" }],
    }),
    "oc_only"
  );
  assert.equal(
    resolveProactiveChatId({
      entry: { workspace_root: "/data/none" },
      bindings: [
        { chatId: "oc_one", activeWorkspaceRoot: "/data/one" },
        { chatId: "oc_two", activeWorkspaceRoot: "/data/two" },
      ],
    }),
    ""
  );
  assert.equal(
    resolveProactiveChatId({
      entry: { workspace_root: "/data/none" },
      bindings: [
        { chatId: "oc_one", activeWorkspaceRoot: "/data/one" },
        { chatId: "oc_two", activeWorkspaceRoot: "/data/two" },
      ],
      explicitChatId: "oc_explicit",
    }),
    "oc_explicit"
  );

  fs.writeFileSync(
    path.join(outbox, "proactive-dry.json"),
    JSON.stringify({ id: "dry", workspace_root: "/data/chuang-agent", text: "dry run" })
  );
  const drySent = [];
  const dryReport = await pollProactiveOutboxOnce({
    dir: outbox,
    feishuAdapter: {
      sendResourceMessage: async (payload) => drySent.push(payload),
    },
    sessionStore,
    dryRun: true,
  });
  assert.equal(dryReport.sent, 0);
  assert.equal(drySent.length, 0);

  fs.rmSync(root, { recursive: true, force: true });
  console.log("proactive outbox fixtures ok");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
