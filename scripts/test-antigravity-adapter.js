#!/usr/bin/env node
"use strict";
const assert = require("node:assert/strict");
const { loadBackendClient } = require("../src/infra/backend-registry");
const { buildReadOnlySettings, buildAntigravityUsage } = require("../src/infra/antigravity/rpc-client");
const { compactPrivateCard, privateTasks } = require("../src/domain/interaction/task-progress");
const { resolveAgentMeta } = require("../src/presentation/card/builders");

if (process.argv[2] === "fake") runFake();
else main().catch((err) => { console.error(err); process.exitCode = 1; });

function runFake() {
  const args = process.argv.slice(3);
  const arg = (name) => args.includes(name) && args[args.indexOf(name) + 1];
  assert(!process.env.FEISHU_APP_SECRET && !process.env.AGENT_BRIDGE_ENV_FILE && !process.env.AGENT_BRIDGE_ANTIGRAVITY_TURN_TIMEOUT_MS);
  if (args.includes("--version")) return console.log("1.5.test");
  if (args.includes("models")) return console.log("test-high\tTest (High)\ntest-medium\tTest (Medium)\nother-low\tOther (Low)\norch-neon\tOrchestrator (Neon)");
  const prompt = arg("--print");
  assert.equal(arg("--output-format"), "stream-json");
  assert(args.includes("--disable-slash-commands"));
  assert.equal(args.includes("--sandbox"), prompt !== "private-full");
  assert.equal(args.includes("--dangerously-skip-permissions"), prompt === "private-full");
  if (prompt === "relay-ro" || prompt === "group-ro") {
    const parsed = JSON.parse(arg("--settings"));
    assert(parsed.permissions.deny.includes("write_file(*)") && parsed.permissions.deny.includes("command(*)"));
    assert(parsed.permissions.allow.some((r) => r.startsWith("read_file(")));
  } else {
    assert.equal(args.includes("--settings"), false);
  }
  assert.equal(arg("--model"), prompt === "orchestrator" ? "orch-neon" : prompt === "resume" ? "test-high" : "test-medium");
  assert.equal(arg("--conversation"), prompt === "resume" ? "native-id" : false);
  const emit = (x) => console.log(JSON.stringify(x));
  emit({ event: "init", conversation_id: "native-id" });
  if (prompt === "slow") return setInterval(() => {}, 100);
  if (prompt === "incomplete") return;
  if (prompt === "error") return emit({ event: "result", result: { status: "ERROR", error: "All available accounts exhausted" } });
  if (prompt === "wrong-session") return emit({ event: "init", conversation_id: "another-id" });
  if (prompt !== "resume") {
    emit({ event: "step_update", step_update: { step_type: "user_input", text_delta: "not part of the reply" } });
    emit({ event: "step_update", step_update: { step_type: "thinking", step_index: 1, text_delta: "先核对只读上下文" } });
    emit({ event: "step_update", step_update: { step_type: "tool", step_index: 2, state: "ACTIVE", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "/tmp/a.txt" } } } });
    emit({ event: "step_update", step_update: { step_type: "tool", step_index: 2, state: "DONE", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "/tmp/a.txt" }, output: "ok" } } });
    emit({ event: "step_update", step_update: { step_type: "agent_response", step_index: 3, state: "DONE", usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 400, total_tokens: 120 } } });
    const bytes = Buffer.from(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "中文" } }) + "\n");
    const split = bytes.indexOf("中") + 1;
    process.stdout.write(bytes.subarray(0, split));
    return setTimeout(() => { process.stdout.write(bytes.subarray(split)); finish(); }, 20);
  }
  finish();
  function finish() {
    process.stdout.write(JSON.stringify({ event: "result", result: {
      status: "SUCCESS", response: "中文回复", usage: { input_tokens: 300, output_tokens: 50, cache_read_tokens: 900, total_tokens: 350 },
    } }));
  }
}

async function main() {
  const Client = loadBackendClient("antigravity");
  const store = new Map();
  const create = (effort = "medium", model = "test", privateOnly = false) => new Client({
    command: process.execPath, commandArgs: [__filename, "fake"], turnTimeoutMs: 4000,
    env: { ...process.env, AGENT_BRIDGE_PRIVATE_ADMIN_ONLY: privateOnly ? "1" : "0", AGENT_BRIDGE_DEFAULT_CODEX_MODEL: model, AGENT_BRIDGE_DEFAULT_CODEX_EFFORT: effort, AGENT_BRIDGE_ANTIGRAVITY_READONLY_ALLOW_DIRS: "/tmp/extra-ro", FEISHU_APP_SECRET: "dummy", AGENT_BRIDGE_ENV_FILE: "dummy" },
    sessionStore: { getBackendSession: (id) => store.get(id), setBackendSession: (id, state) => store.set(id, state) },
  });
  const runtime = { backend: "antigravity", resolveChatType: () => "p2p" };
  assert(compactPrivateCard(runtime, { chatId: "chat" }) && !privateTasks(runtime, "chat"));
  assert.equal(resolveAgentMeta("antigravity").name, "Antigravity CLI");
  const defaultTimeoutClient = new Client({
    command: process.execPath, commandArgs: [__filename, "fake"],
    env: { ...process.env, AGENT_BRIDGE_DEFAULT_CODEX_MODEL: "test", FEISHU_APP_SECRET: "dummy", AGENT_BRIDGE_ENV_FILE: "dummy" },
  });
  assert.equal(defaultTimeoutClient.turnTimeoutMs, 8 * 60 * 60 * 1000);
  const envTimeoutClient = new Client({
    command: process.execPath, commandArgs: [__filename, "fake"],
    env: {
      ...process.env,
      AGENT_BRIDGE_DEFAULT_CODEX_MODEL: "test",
      AGENT_BRIDGE_ANTIGRAVITY_TURN_TIMEOUT_MS: "2700000",
      AGENT_BRIDGE_ANTIGRAVITY_FIRST_EVENT_TIMEOUT_MS: "90000",
      FEISHU_APP_SECRET: "dummy",
      AGENT_BRIDGE_ENV_FILE: "dummy",
    },
  });
  assert.equal(envTimeoutClient.turnTimeoutMs, 2700000);
  assert.equal(envTimeoutClient.firstEventTimeoutMs, 90000);
  assert.equal("AGENT_BRIDGE_ANTIGRAVITY_TURN_TIMEOUT_MS" in envTimeoutClient.env, false);
  let client = create();
  await client.initialize();
  const { data } = await client.listModels();
  assert.deepEqual(data.map((m) => m.supportedReasoningEfforts), [["medium", "high"], ["low"], []]);
  await assert.rejects(create("high", "unlisted").initialize(), /configured model unavailable/);
  const { data: configured } = await create("high").listModels();
  assert.equal(configured.find((m) => m.isDefault).defaultReasoningEffort, "high");
  assert.equal(configured.find((m) => !m.isDefault).defaultReasoningEffort, "low");
  const originalClient = client;
  for (const [privateOnly, accessMode, prompt] of [
    [false, "full-access", "unrestricted-request-on-shared-bot"],
    [true, "default", "sandboxed-admin"],
    [true, "full-access", "private-full"],
    [true, "bot-relay", "relay-ro"],
    [true, "group-readonly", "group-ro"],
  ]) {
    client = create("medium", "test", privateOnly);
    await client.initialize();
    const isolated = (await client.startThread()).threadId;
    await turn(isolated, prompt, "turn/completed", { accessMode });
    const relayArgs = client.buildArgs({ prefix: [], prompt: "relay", model: "test-medium", accessMode: "bot-relay", workspaceRoot: "/tmp/ws" });
    assert(relayArgs.includes("--sandbox") && relayArgs.includes("--settings") && !relayArgs.includes("--dangerously-skip-permissions"));
    const readonlyArgs = client.buildArgs({ prefix: [], prompt: "ro", model: "test-medium", accessMode: "group-readonly", workspaceRoot: "/tmp/ws" });
    assert(readonlyArgs.includes("--sandbox") && readonlyArgs.includes("--settings") && !readonlyArgs.includes("--dangerously-skip-permissions"));
  }
  const roSettings = JSON.parse(buildReadOnlySettings("/tmp/ws", ["/tmp/extra-ro"]));
  assert(roSettings.permissions.allow.includes("read_file(/tmp/ws/*)") && roSettings.permissions.allow.includes("read_file(/tmp/extra-ro/*)"));
  assert(roSettings.permissions.deny.includes("write_file(*)") && roSettings.permissions.deny.includes("call_mcp_tool(*)"));
  const usageSample = buildAntigravityUsage({ input_tokens: 200, output_tokens: 50, cache_read_tokens: 800, total_tokens: 250 }, 1050);
  assert.equal(usageSample.last.totalTokens, 1050);
  assert.equal(usageSample.modelContextWindow, 1048576);
  assert.deepEqual(usageSample.turnCache, { inputTokens: 1000, cachedInputTokens: 800 });
  client = originalClient;
  const threadId = (await client.startThread()).threadId;
  await assert.rejects(client.sendUserMessage({ threadId, text: "deny", effort: "max" }), /unsupported effort/);
  await turn((await client.startThread()).threadId, "orchestrator", "turn/completed", { model: "orch-neon", effort: "xhigh" });
  async function turn(id, text, expected, extra = {}) {
    const events = [];
    let done;
    const terminal = new Promise((resolve) => { done = resolve; });
    const off = client.onMessage((e) => {
      events.push(e);
      if (/^turn\/(completed|cancelled|failed)$/.test(e.method)) done(e);
    });
    await client.sendRequest("turn/start", { threadId: id, input: [{ text }], ...extra });
    if (text === "slow") await client.interrupt(id);
    const end = await terminal;
    off();
    assert.equal(end.method, expected, JSON.stringify(end));
    assert.equal(end.params.threadId, id);
    if (expected === "turn/completed") {
      assert.equal(events.filter((e) => e.method === "item/agentMessage/delta").map((e) => e.params.delta).join(""), "中文回复");
      const lastUsage = events.filter((e) => e.method === "thread/tokenUsage/updated").at(-1).params.tokenUsage;
      assert.equal(lastUsage.totalTokens, 350);
      assert.equal(lastUsage.modelContextWindow, 1048576);
      assert.deepEqual(lastUsage.turnCache, { inputTokens: 1200, cachedInputTokens: 900 });
      if (text !== "resume") {
        assert.equal(lastUsage.last.totalTokens, 520);
        assert(events.some((e) => e.method === "item/started" && e.params.item?.name === "read_file"));
        assert(events.some((e) => e.method === "item/completed" && e.params.item?.name === "read_file" && e.params.item?.status === "completed"));
        assert(events.some((e) => e.method === "item/reasoning/summaryTextDelta" && e.params.delta === "先核对只读上下文"));
      }
    }
    assert.equal(client.running.size, 0);
  }
  await turn(threadId, "first", "turn/completed");
  client = create();
  await client.resumeThread({ threadId });
  await turn(threadId, "resume", "turn/completed", { effort: "high" });
  await assert.rejects(client.sendUserMessage({ threadId, text: "cross", workspaceRoot: "different" }), /another workspace/);
  for (const text of ["error", "incomplete", "wrong-session", "slow"]) {
    await turn((await client.startThread()).threadId, text, text === "slow" ? "turn/cancelled" : "turn/failed");
  }
  console.log("Antigravity adapter tests passed");
}
