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
    "",
    "a scoped entry cannot be delivered to the only chat in another workspace"
  );
  assert.equal(
    resolveProactiveChatId({
      entry: {},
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
    "",
    "an explicit chat cannot override a workspace mismatch"
  );
  assert.equal(
    resolveProactiveChatId({
      entry: {},
      bindings: [],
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
  assert.equal(dryReport.archived, 0);
  assert.equal(fs.existsSync(path.join(outbox, "proactive-dry.json")), true);
  assert.equal(fs.readdirSync(path.join(outbox, "archive")).length, 1);
  const subsequent = await pollProactiveOutboxOnce({dir: outbox, feishuAdapter: adapter, sessionStore});
  assert.equal(subsequent.sent, 1);
  assert.equal(subsequent.archived, 1);

  // Unknown HTTP outcome: once claimed, restart must not replay the file.
  const late = path.join(outbox, "late.json");
  fs.writeFileSync(late, JSON.stringify({ text: "late" }));
  let calls = 0;
  const interrupted = await pollProactiveOutboxOnce({dir: outbox, explicitChatId: "oc_test",
    feishuAdapter: {async sendResourceMessage() { calls++; throw Error("ambiguous"); }}});
  assert.equal(interrupted.needsReview, 1);
  assert.equal(interrupted.failed, 1);
  assert.equal(calls, 1);
  delete require.cache[require.resolve("../src/app/proactive-outbox-runtime")];
  const restarted = require("../src/app/proactive-outbox-runtime").pollProactiveOutboxOnce;
  const afterRestart = await restarted({dir: outbox, explicitChatId: "oc_test", feishuAdapter: adapter});
  assert.equal(afterRestart.sent, 0);
  assert.equal(afterRestart.needsReview, 1);
  assert.equal(fs.readdirSync(outbox).some(n => n.startsWith("late.json.delivery-pending-")), true);

  // An independent module instance (a second poller) may only see the claim.
  const parallel = path.join(root, "parallel");
  fs.mkdirSync(parallel);
  fs.writeFileSync(path.join(parallel, "two.json"), JSON.stringify({ text: "once" }));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  const first = pollProactiveOutboxOnce({dir: parallel, explicitChatId: "oc_test", feishuAdapter: {
    async sendResourceMessage() { started(); await gate; return { message_id: "parallel-confirmed" }; }
  }});
  await entered;
  assert.equal((await restarted({dir: parallel, explicitChatId: "oc_test", feishuAdapter: adapter})).sent, 0);
  release();
  assert.equal((await first).archived, 1);

  // Simulate a confirmed send followed by disk/archive failure. No resend.
  const broken = path.join(root, "broken");
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, "archive"), "not a directory");
  fs.writeFileSync(path.join(broken, "one.json"), JSON.stringify({ text: "once" }));
  const archiveError = await pollProactiveOutboxOnce({dir: broken, explicitChatId: "oc_test", feishuAdapter: adapter});
  assert.equal(archiveError.sent, 1);
  assert.equal(archiveError.archived, 0);
  assert.equal(archiveError.needsReview, 1);
  assert.equal((await restarted({dir: broken, explicitChatId: "oc_test", feishuAdapter: adapter})).sent, 0);

  fs.rmSync(root, { recursive: true, force: true });
  console.log("proactive outbox fixtures ok");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
