#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { ClaudeRpcClient } = require("../src/infra/claude/rpc-client");
const { AntigravityRpcClient } = require("../src/infra/antigravity/rpc-client");
const guidance = require("../src/infra/cli-guidance");

function hook(backend, name, data) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [require.resolve("../src/infra/cli-guidance"), backend, name]);
    let out = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.on("error", reject);
    child.on("close", code => code ? reject(Error(`hook exited ${code}`)) : resolve(JSON.parse(out)));
    child.stdin.end(JSON.stringify(data));
  });
}

async function test(backend, Client) {
  const session = randomUUID();
  const client = new Client({ env: { AGENT_BRIDGE_CLI_GUIDANCE: "1" }, ccSwitchModels: [] });
  const events = [];
  client.onMessage(m => events.push(m));
  const run = { threadId: "thread", turnId: "turn", state: {}, canGuide: true };
  client.running.set(run.threadId, run);
  const send = (text, expectedTurnId = "turn") => client.steerTurn({ threadId: "thread", expectedTurnId, text });
  await assert.rejects(send("early"), /not steerable/);
  const claude = backend === "claude";
  const data = claude ? { session_id: session } : { conversationId: session };
  const step = claude ? "PostToolUse" : "PreInvocation";
  if (claude) client.translate({ type: "system", subtype: "init", ...data }, "thread", "turn", run.state, new Map());
  else client.translateEvent(run, { event: "init", conversation_id: session });
  await assert.rejects(send("wrong", "previous"), /changed/);
  try {
    await send("first");
    await send("second");
    assert.deepEqual(await hook(backend, step, { ...data, agent_id: "subagent" }), {});
    assert.deepEqual(await hook(backend, step, { session_id: "other", conversationId: "other" }), {});
    const delivered = await hook(backend, step, data);
    if (claude) assert.match(delivered.hookSpecificOutput.additionalContext, /first.*second/);
    else assert.deepEqual(delivered.injectSteps, [{ userMessage: "first" }, { userMessage: "second" }]);
    assert.deepEqual(await hook(backend, step, data), {});
    await send("late");
    const end = { ...data, terminationReason: "NO_TOOL_CALL" };
    if (!claude) {
      assert.deepEqual(await hook(backend, "Stop", { ...data, terminationReason: "USER_CANCELED" }), {});
      assert.deepEqual(await hook(backend, step, { ...data, rootConversationId: "other" }), {});
    }
    const stop = await hook(backend, "Stop", end);
    assert.equal(stop.decision, claude ? "block" : "continue");
    if (claude) assert.match(stop.reason, /late/);
    else {
      assert.doesNotMatch(stop.reason, /late/);
      assert.deepEqual((await hook(backend, step, data)).injectSteps, [{ userMessage: "late" }]);
    }
    assert.deepEqual(await hook(backend, "Stop", end), {});
    await send("missed");
  } finally {
    guidance.closeGuidance(client, run.threadId, run);
  }
  assert.equal(events.at(-1).method, "turn/guidanceUnconsumed");
  assert.equal(events.at(-1).params.count, 1);
  assert.doesNotMatch(JSON.stringify(events), /missed/);
  assert.deepEqual(await hook(backend, step, data), {});
  await assert.rejects(send("too late"), /changed/);
}

async function main() {
  if (process.platform === "win32") return;
  await test("claude", ClaudeRpcClient);
  await test("antigravity", AntigravityRpcClient);
  console.log("CLI same-turn guidance fixtures ok");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
