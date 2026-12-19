"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const { ChuangOsRpcClient, normalizeServerErrorMessage } = require("../src/infra/chuang-os/rpc-client");
const { extractThreadId } = require("../src/infra/codex/message-utils");

function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) {
        return reject(new Error("Timed out waiting for condition"));
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chuang-os-bridge-test-"));
  const socketPath = path.join(tmpDir, "app-server.sock");
  const receivedRequests = [];
  let serverSocket = null;
  let allowConnectCount = 0;
  const activeSockets = new Set();

  const server = net.createServer((sock) => {
    serverSocket = sock;
    activeSockets.add(sock);
    sock.on("close", () => activeSockets.delete(sock));
    allowConnectCount += 1;
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        receivedRequests.push(msg);
        if (msg.method === "initialize") {
          sock.write(JSON.stringify({
            id: msg.id,
            result: { serverInfo: { name: "chuang-os-app-server", version: "0.1.0" } },
          }) + "\n");
        } else if (msg.method === "model/list") {
          sock.write(JSON.stringify({
            id: msg.id,
            result: {
              data: [
                { id: "group/role-coder", model: "group/role-coder", isDefault: true },
                { id: "5yuan/deepseek-v4.1-flash", model: "5yuan/deepseek-v4.1-flash", isDefault: false },
              ],
            },
          }) + "\n");
        } else if (msg.method === "thread/start") {
          sock.write(JSON.stringify({
            id: msg.id,
            result: { thread: { id: "thread-os-1", cwd: msg.params?.cwd || "." } },
          }) + "\n");
        } else if (msg.method === "turn/start") {
          // Immediate ACK before streaming deltas.
          sock.write(JSON.stringify({
            id: msg.id,
            result: { threadId: msg.params.threadId, turn: { id: "turn-os-1", status: "inProgress" } },
          }) + "\n");
          setTimeout(() => {
            sock.write(JSON.stringify({
              method: "turn/started",
              params: { threadId: msg.params.threadId, turn: { id: "turn-os-1", status: "active" } },
            }) + "\n");
            sock.write(JSON.stringify({
              method: "item/agentMessage/delta",
              params: { threadId: msg.params.threadId, turnId: "turn-os-1", delta: "hello " },
            }) + "\n");
          }, 10);
        } else if (msg.method === "turn/guidance") {
          sock.write(JSON.stringify({ id: msg.id, result: { ok: true, queued: true } }) + "\n");
          setTimeout(() => {
            sock.write(JSON.stringify({
              method: "item/agentMessage/delta",
              params: { threadId: msg.params.threadId, turnId: "turn-os-1", delta: "world" },
            }) + "\n");
            sock.write(JSON.stringify({
              method: "thread/tokenUsage/updated",
              params: {
                threadId: msg.params.threadId,
                turnId: "turn-os-1",
                tokenUsage: { modelContextWindow: 128000, last: { totalTokens: 120, inputTokens: 100, outputTokens: 20, cachedInputTokens: 96 } },
              },
            }) + "\n");
            sock.write(JSON.stringify({
              method: "item/completed",
              params: { threadId: msg.params.threadId, turnId: "turn-os-1", item: { type: "agentMessage", text: "hello world" } },
            }) + "\n");
            sock.write(JSON.stringify({
              method: "turn/completed",
              params: { threadId: msg.params.threadId, turn: { id: "turn-os-1", status: "completed", cacheBreaks: 0 } },
            }) + "\n");
          }, 15);
        } else if (msg.method === "turn/interrupt") {
          sock.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\n");
        } else if (msg.method === "thread/resume") {
          sock.write(JSON.stringify({ id: msg.id, error: { code: -32000, message: "unknown_thread: missing" } }) + "\n");
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(socketPath, resolve));
  let client = null;
  server.unref();
  try {
    const events = [];
    let transportFailures = 0;
    client = new ChuangOsRpcClient({
    socketPath,
    requestTimeoutMs: 2000,
    onTransportFailure: () => {
      transportFailures += 1;
    },
  });
  client.onMessage((evt) => events.push(evt));

  await client.connect();
  await client.initialize();
  assert.equal(client.isReady, true);

  const models = await client.listModels();
  assert.equal(models.data[0].id, "group/role-coder");
  assert.equal(models.models.length, 2);

  const started = await client.startThread({ cwd: "/data/chuang-agent" });
  const tid = extractThreadId(started);
  assert.equal(tid, "thread-os-1");

  const ack = await client.sendUserMessage({ threadId: tid, text: "ping", accessMode: "bot-relay" });
  assert.equal(ack.result.turn.id, "turn-os-1");
  const startReq = receivedRequests.find((r) => r.method === "turn/start");
  assert.equal(startReq?.params?.accessMode, "bot-relay");

  await waitFor(() => events.some((e) => e.method === "item/agentMessage/delta"));
  const steerRes = await client.steerTurn({ threadId: tid, expectedTurnId: "turn-os-1", text: "tail note" });
  assert.equal(steerRes.result.queued, true);

  await waitFor(() => events.some((e) => e.method === "turn/completed"));
  const deltaText = events
    .filter((e) => e.method === "item/agentMessage/delta")
    .map((e) => e.params.delta)
    .join("");
  assert.equal(deltaText, "hello world");

  const interruptRes = await client.sendRequest("turn/interrupt", { threadId: tid, turnId: "turn-os-1" });
  assert.equal(interruptRes.result.ok, true);

  // Unknown thread normalization check for auto-recreation.
  assert.equal(normalizeServerErrorMessage("unknown_thread: abc"), "unknown thread: abc");
  await assert.rejects(() => client.resumeThread({ threadId: "missing" }), /unknown thread: missing/);

  // Simulate abrupt socket drop -> transport failure notified & auto-reconnect reinitializes.
  client.reconnectBaseDelayMs = 20;
  serverSocket.destroy();
  await waitFor(() => transportFailures === 1 && allowConnectCount >= 2 && client.isReady === true, 4000);

  } finally {
    client?.close();
    for (const sock of activeSockets) {
      try {
        sock.destroy();
      } catch {}
    }
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log("chuang-os adapter tests passed.");
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exitCode = 1;
});
