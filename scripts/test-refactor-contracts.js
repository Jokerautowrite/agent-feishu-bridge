#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const { DeliveryReceiptHook } = require("../src/app/delivery-receipt-hook");
const teamGroup = require("../src/domain/group/team-group");
const { buildCardKitFinalCard } = require("../src/presentation/card/card-service");
const { showStatusPanel } = require("../src/domain/workspace/workspace-service");
const { resolveTurnAccessMode } = require("../src/domain/thread/thread-service");
const { buildApprovalCard } = require("../src/presentation/card/builders");

function initLedgerSchema(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE delivery_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_kind TEXT NOT NULL CHECK (event_kind IN ('initial', 'transition')),
      event_id TEXT,
      message_id TEXT,
      run_id TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      generation_status TEXT NOT NULL CHECK (generation_status IN ('pending', 'succeeded', 'failed', 'skipped')),
      delivery_status TEXT NOT NULL CHECK (delivery_status IN ('pending', 'sent', 'failed', 'suppressed', 'unknown')),
      receipt TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX delivery_events_delivery_seq ON delivery_events(delivery_id, seq);
    CREATE INDEX delivery_events_run_seq ON delivery_events(run_id, seq);
    CREATE UNIQUE INDEX delivery_events_initial_event ON delivery_events(event_id) WHERE event_kind = 'initial' AND event_id IS NOT NULL;
    CREATE UNIQUE INDEX delivery_events_initial_message ON delivery_events(message_id) WHERE event_kind = 'initial' AND message_id IS NOT NULL;
    CREATE UNIQUE INDEX delivery_events_initial_run ON delivery_events(run_id) WHERE event_kind = 'initial';
    CREATE TRIGGER delivery_events_no_delete BEFORE DELETE ON delivery_events BEGIN SELECT RAISE(ABORT, 'delivery event history is append-only'); END;
    CREATE TRIGGER delivery_events_no_update BEFORE UPDATE ON delivery_events BEGIN SELECT RAISE(ABORT, 'delivery event history is append-only'); END;
  `);
  db.close();
}

async function testNativeSqliteLedgerRoundTrip() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-ledger-test-"));
  const dbPath = path.join(tmpDir, "delivery-ledger.sqlite3");
  initLedgerSchema(dbPath);
  const hook = new DeliveryReceiptHook({
    ledgerPath: dbPath,
    namespace: "test-ns",
  });
  try {
    assert.equal(hook.enabled, true);
    const ev = { message: { message_id: "om_msg_1", chat_id: "oc_1", chat_type: "p2p" } };
    const first = await hook.claimInbound(ev);
    assert.equal(first.duplicate, false);
    const dup = await hook.claimInbound(ev);
    assert.equal(dup.duplicate, true);
    assert.equal(hook.markTurnStarted("om_msg_1"), true);
    assert.equal(hook.hasTurnStarted("om_msg_1"), true);
    const completed = await hook.recordOutboundCompletion({
      inboundMessageId: "om_msg_1",
      providerReceipt: "om_reply_1",
    });
    assert.equal(completed, true);

    // Check WAL mode and append-only rows directly via node:sqlite
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const mode = ro.prepare("PRAGMA journal_mode").get();
      assert.equal(String(mode.journal_mode).toLowerCase(), "wal");
      const rows = ro.prepare("SELECT event_kind, generation_status, delivery_status FROM delivery_events ORDER BY seq").all();
      assert.ok(rows.length >= 2, "expected initial + completion events");
      assert.equal(rows[0].event_kind, "initial");
      assert.equal(rows.at(-1).delivery_status, "sent");
    } finally {
      ro.close();
    }
  } finally {
    hook.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function testAccessModesAndExternalGroup() {
  const cfg = {
    teamGroupChats: ["oc_team"],
    externalGroupPlainText: true,
  };
  assert.equal(teamGroup.isExternalGroup(cfg, "oc_team"), false);
  assert.equal(teamGroup.isExternalGroup(cfg, "oc_ext"), true);
  assert.equal(resolveTurnAccessMode({ chatType: "p2p" }, "full-access"), "full-access");
  assert.equal(resolveTurnAccessMode({ chatType: "group", isTeamBotRelay: true }, "full-access"), "bot-relay");
  assert.equal(resolveTurnAccessMode({ chatType: "group", isTeamBotRelay: false, isGroupAdmin: false }, "full-access"), "group-readonly");
  assert.equal(resolveTurnAccessMode({ chatType: "group", isTeamBotRelay: false, isGroupAdmin: true }, "full-access"), "full-access");
}

function testWarRoomPrefixOrangeAndApprovalNoForward() {
  const approvalCard = buildApprovalCard({
    title: "审批",
    summary: "test",
    requestId: "req-1",
    threadId: "t1",
    turnId: "u1",
  });
  assert.equal(approvalCard.config.enable_forward, false);

  const runtime = {
    backend: "claude",
    config: { teamGroupChats: ["oc_team"], groupCardReasoningMode: "none" },
    resolveChatType: () => "group",
    latestTokenUsageByThreadId: new Map(),
    reasoningTraceByRunKey: new Map(),
    toolTraceByRunKey: new Map(),
    toolItemIdsByRunKey: new Map(),
    pendingApprovalByThreadId: new Map([["t1", { requestId: 1 }]]),
    interactions: { hasWaiting: () => true },
    getCodexParamsForWorkspace: () => ({}),
    resolveWorkspaceRootForThread: () => "",
  };
  const waitingCard = buildCardKitFinalCard(runtime, {
    chatId: "oc_team",
    threadId: "t1",
    turnId: "u1",
    state: "streaming",
    text: "等待确认",
    startedAt: Date.now() - 1000,
  });
  assert.equal(waitingCard.header.template, "orange");
  assert.match(waitingCard.header.title.content, /^\[Claude\] 🟠 等待确认/);

  const doneCard = buildCardKitFinalCard(runtime, {
    chatId: "oc_team",
    threadId: "t1",
    turnId: "u1",
    state: "completed",
    text: "完成",
    startedAt: Date.now() - 2000,
  });
  assert.equal(doneCard.header.template, "green");
  assert.match(doneCard.header.title.content, /^\[Claude\] ✅ 已完成/);
}

async function testPanelInPlacePatchAndFallback() {
  const calls = [];
  let failPatch = false;
  const runtime = {
    backend: "codex",
    config: { projectsRoot: "/tmp", allowedWorkspaceRoots: ["/tmp"], defaultAccessMode: "full-access", modelCatalogTtlMs: 300000 },
    sessionStore: {
      getAvailableModelCatalog: () => ({
        models: [{ model: "gpt-5", displayName: "GPT-5", supportedReasoningEfforts: ["low", "medium"] }],
        updatedAt: new Date().toISOString(),
      }),
    },
    getBindingContext: () => ({ bindingKey: "b1", workspaceRoot: "/tmp" }),
    resolveWorkspaceThreadState: async () => ({ threads: [{ id: "t1", title: "demo" }], threadId: "t1" }),
    resolveThreadIdForBinding: () => "t1",
    describeWorkspaceStatus: () => ({ label: "空闲" }),
    getCodexParamsForWorkspace: () => ({ model: "gpt-5", effort: "medium" }),
    buildStatusPanelCard: (opts) => ({ schema: "2.0", header: { title: { tag: "plain_text", content: opts.noticeText || "状态面板" } } }),
    resolveReplyToMessageId: (_n, id) => id || "",
    async patchInteractiveCard(payload) {
      calls.push(["patch", payload.messageId]);
      if (failPatch) throw new Error("patch rejected");
      return { data: { message_id: payload.messageId } };
    },
    async sendInteractiveCard(payload) {
      calls.push(["send", payload.chatId]);
      return { data: { message_id: "om_new" } };
    },
  };
  await showStatusPanel(runtime, { chatId: "oc_1", messageId: "om_card_1", chatType: "p2p" }, { updateMessageId: "om_card_1", noticeText: "已设置模型：gpt-5" });
  assert.deepEqual(calls, [["patch", "om_card_1"]], "panel must patch existing card in-place");

  calls.length = 0;
  failPatch = true;
  await showStatusPanel(runtime, { chatId: "oc_1", messageId: "om_card_1", chatType: "p2p" }, { updateMessageId: "om_card_1" });
  assert.deepEqual(calls, [["patch", "om_card_1"], ["send", "oc_1"]], "panel must fall back to send when patch fails");
}

(async () => {
  await testNativeSqliteLedgerRoundTrip();
  testAccessModesAndExternalGroup();
  testWarRoomPrefixOrangeAndApprovalNoForward();
  await testPanelInPlacePatchAndFallback();
  console.log("refactor contracts OK");
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
