#!/usr/bin/env node
const assert = require("assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readConfig } = require("../src/infra/config/config");

const keys = [
  "AGENT_BRIDGE_CODEX_TURN_START_TIMEOUT_MS", "CODEX_IM_CODEX_TURN_START_TIMEOUT_MS",
  "AGENT_BRIDGE_ATTACHMENT_EXPORT_DIR", "CODEX_IM_ATTACHMENT_EXPORT_DIR",
  "AGENT_BRIDGE_GROUP_SENDER_ALLOWLIST", "CODEX_IM_GROUP_SENDER_ALLOWLIST",
  "AGENT_BRIDGE_DELIVERY_LEDGER_NAMESPACE", "CODEX_IM_DELIVERY_LEDGER_NAMESPACE",
  "AGENT_BRIDGE_MODEL_DISPLAY_PREFIX",
  "AGENT_BRIDGE_BACKEND",
  "AGENT_BRIDGE_CODEX_PROVIDERS_FILE",
  "AGENT_BRIDGE_DEFAULT_CODEX_MODEL",
  "CODEX_IM_DEFAULT_CODEX_MODEL",
];
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-runtime-config-"));
try {
  for (const key of keys) delete process.env[key];
  const providerFile = path.join(fixtureDir, "providers.json");
  fs.writeFileSync(providerFile, JSON.stringify({ defaultModel: "fixture/group/codex" }));
  process.env.AGENT_BRIDGE_CODEX_PROVIDERS_FILE = providerFile;
  assert.strictEqual(readConfig().codexTurnStartTimeoutMs, 60000);
  assert.strictEqual(readConfig().attachmentExportDir, "");
  process.env.AGENT_BRIDGE_CODEX_TURN_START_TIMEOUT_MS = "172800000";
  assert.strictEqual(
    readConfig().codexTurnStartTimeoutMs,
    172800000,
    "ack timeout passes through without a hard ceiling (long chuang turns)",
  );
  process.env.AGENT_BRIDGE_CODEX_TURN_START_TIMEOUT_MS = "120000";
  assert.strictEqual(readConfig().codexTurnStartTimeoutMs, 120000);
  process.env.AGENT_BRIDGE_ATTACHMENT_EXPORT_DIR = "deliverables";
  assert.strictEqual(readConfig().attachmentExportDir, "deliverables");
  delete process.env.AGENT_BRIDGE_ATTACHMENT_EXPORT_DIR;
  process.env.CODEX_IM_ATTACHMENT_EXPORT_DIR = "exports";
  assert.strictEqual(readConfig().attachmentExportDir, "exports");
  delete process.env.CODEX_IM_ATTACHMENT_EXPORT_DIR;
  process.env.AGENT_BRIDGE_GROUP_SENDER_ALLOWLIST = "oc_a:ou_1,ou_2;oc_b:ou_3;bad-entry";
  assert.deepStrictEqual(
    readConfig().groupSenderAllowlists,
    { oc_a: ["ou_1", "ou_2"], oc_b: ["ou_3"] },
    "group sender allowlists parse into per-chat sender lists"
  );
  // 新前缀优先于旧前缀
  process.env.CODEX_IM_GROUP_SENDER_ALLOWLIST = "oc_old:ou_old";
  assert.deepStrictEqual(
    readConfig().groupSenderAllowlists,
    { oc_a: ["ou_1", "ou_2"], oc_b: ["ou_3"] },
    "new env prefix wins over legacy prefix"
  );
  assert.strictEqual(readConfig().deliveryLedgerNamespace, "");
  assert.strictEqual(readConfig().modelDisplayPrefix, "");
  process.env.AGENT_BRIDGE_BACKEND = "claude";
  process.env.AGENT_BRIDGE_DEFAULT_CODEX_MODEL = "group/claude";
  assert.strictEqual(
    readConfig().defaultCodexModel,
    "group/claude",
    "non-codex backends must not inherit the global codex provider default"
  );
  process.env.AGENT_BRIDGE_BACKEND = "codex";
  assert.strictEqual(
    readConfig().defaultCodexModel,
    "fixture/group/codex",
    "codex backend still reads the multi-provider default"
  );
  delete process.env.AGENT_BRIDGE_BACKEND;
  delete process.env.AGENT_BRIDGE_DEFAULT_CODEX_MODEL;
  process.env.AGENT_BRIDGE_MODEL_DISPLAY_PREFIX = "5yuan/";
  assert.strictEqual(
    readConfig().modelDisplayPrefix,
    "5yuan/",
    "the adapter normalizes trailing slashes; config preserves the raw setting"
  );
  process.env.AGENT_BRIDGE_DELIVERY_LEDGER_NAMESPACE = "claude";
  assert.strictEqual(readConfig().deliveryLedgerNamespace, "claude");
  process.env.CODEX_IM_DELIVERY_LEDGER_NAMESPACE = "legacy";
  assert.strictEqual(
    readConfig().deliveryLedgerNamespace,
    "claude",
    "new ledger namespace prefix wins over legacy prefix"
  );
} finally {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(fixtureDir, { recursive: true });
}
console.log("runtime config fixtures ok");
