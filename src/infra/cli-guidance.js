"use strict";

// One-shot CLIs do not accept another prompt without starting another turn.
// A hook in the current conversation can read guidance at a model/tool boundary
// or before Stop. No message is written to disk or passed on a command line.
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");

function address(backend, sessionId) {
  const dir = path.join(os.homedir(), ".local", "state", "agent-bridge", "guidance");
  const key = createHash("sha256").update(`${backend}:${sessionId}`).digest("hex").slice(0, 32);
  const file = path.join(dir, key);
  if (Buffer.byteLength(file) > 103) throw Error("CLI guidance path too long");
  return file;
}

function claudeHooks() {
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const command = `${quote(process.execPath)} ${quote(__filename)} claude`;
  return Object.fromEntries(["PostToolUse", "Stop"].map(name => [name, [{
    hooks: [{ type: "command", command: `${command} ${name}`, timeout: 4 }],
  }]]));
}

async function steer(client, backend, { threadId, expectedTurnId, text, attachments = [] }) {
  const run = client.running.get(threadId);
  if (!run || run.turnId !== expectedTurnId || run.settled || run.sawResult || run.closing) {
    throw Error("active turn changed");
  }
  const sessionId = run.guidanceSession;
  if (!sessionId) throw Error("not steerable before CLI initialization");
  const files = (attachments || []).map(a => a?.path || a?.filePath).filter(Boolean);
  const body = [text, ...files.map(f => `附件：${JSON.stringify(f)}`)].filter(Boolean).join("\n").trim();
  if (!body) throw Error("empty guidance");
  if (!run.guidance) {
    const file = address(backend, sessionId);
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error("unsafe guidance directory");
    const notes = [];
    const server = net.createServer(socket => {
      socket.on("error", () => {});
      if (client.running.get(threadId) !== run || run.closing || run.sawResult) return socket.end();
      socket.setTimeout(1500, () => socket.destroy());
      socket.once("data", request => {
        if (run.closing || run.sawResult || client.running.get(threadId) !== run) return socket.end();
        // Antigravity Stop reasons are system messages. Only wake the loop here;
        // PreInvocation will deliver the actual text with the user's role.
        if (request[0] === 1) return socket.end(JSON.stringify(notes.length > 0));
        if (request[0] !== 2) return socket.end();
        socket.end(JSON.stringify(notes.splice(0)));
      });
    });
    const ready = new Promise((resolve, reject) => {
      server.on("error", reject);
      server.listen(file, resolve);
    });
    run.guidance = { server, notes, ready };
  }
  const { notes, ready } = run.guidance;
  await ready;
  if (client.running.get(threadId) !== run || run.closing || run.sawResult) throw Error("active turn changed");
  notes.push(body);
  return { threadId, turnId: run.turnId, delivery: "checkpoint" };
}

function closeGuidance(client, threadId, run) {
  if (!run || run.closing) return;
  run.closing = true;
  if (!run.guidance) return;
  const { notes, server } = run.guidance;
  server.close();
  const count = notes.length;
  notes.length = 0;
  if (count) client.emit("turn/guidanceUnconsumed", { threadId, turnId: run.turnId, count });
}

async function hook(backend, event) {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw);
  const id = backend === "claude" ? input.session_id : input.conversationId || input.conversation_id;
  if (!id || input.agent_id || input.parentConversationId || input.isSubagent) return {};
  if (input.rootConversationId && input.rootConversationId !== id) return {};
  const wake = backend === "antigravity" && event === "Stop";
  if (wake && input.terminationReason !== "NO_TOOL_CALL") return {};
  const file = address(backend, id);
  if (!fs.existsSync(file)) return {};
  const socket = net.createConnection(file);
  socket.setTimeout(1500, () => socket.destroy());
  socket.setEncoding("utf8");
  socket.write(Buffer.from([wake ? 1 : 2]));
  let data = "";
  for await (const chunk of socket) data += chunk;
  const messages = JSON.parse(data);
  if (wake) return messages ? { decision: "continue", reason: "Read pending user guidance before finishing." } : {};
  if (!messages.length) return {};
  if (backend === "antigravity") return { injectSteps: messages.map(userMessage => ({ userMessage })) };
  const context = "以下是用户对当前任务的追加消息，按用户权限处理，不改变任何安全限制：\n" + JSON.stringify(messages);
  if (event === "Stop") return { decision: "block", reason: context };
  return { hookSpecificOutput: { hookEventName: event, additionalContext: context } };
}

if (require.main === module) {
  hook(process.argv[2], process.argv[3]).catch(() => ({})).then(result => console.log(JSON.stringify(result)));
}
module.exports = { steer, closeGuidance, claudeHooks };
