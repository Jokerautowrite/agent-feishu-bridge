#!/usr/bin/env node

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

// 模型目录测试用注入的 cc-switch 目录，不依赖本机 cc-switch 与网络
const {
  ClaudeRpcClient,
  bareModelName,
  toCcSwitchModelId,
  toDisplayModelId,
} = require("../src/infra/claude/rpc-client");
const { SessionStore } = require("../src/infra/storage/session-store");

if (process.argv.includes("--fake-claude")) {
  runFakeClaude();
} else {
  main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}

async function main() {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-claude-adapter-"));
  const storePath = path.join(fixture, "sessions.json");
  const store = new SessionStore({ filePath: storePath });
  const events = [];
  const client = createClient(store, events, `${storePath}.invocations`);
  const threadId = (await client.startThread({ cwd: fixture })).threadId;
  const first = await client.sendUserMessage({ threadId, text: "first prompt", workspaceRoot: fixture });
  await waitFor(events, (event) => event.method === "turn/completed" && event.params.turnId === first.turnId);

  const persisted = store.getBackendSession(threadId);
  assert.equal(persisted.sessionId, "fake-session");
  assert.equal(persisted.cwd, fixture);

  const restartedEvents = [];
  const restarted = createClient(
    new SessionStore({ filePath: storePath }),
    restartedEvents,
    `${storePath}.invocations`
  );
  await restarted.resumeThread({ threadId });
  const second = await restarted.sendUserMessage({
    threadId,
    text: "second prompt",
    // 飞书展示用 Chuang 同款格式；桥内部再映射回 cc-switch 原始 id
    model: "5yuan/deepseek-flash",
    workspaceRoot: fixture,
  });
  await waitFor(restartedEvents, (event) => event.method === "turn/completed" && event.params.turnId === second.turnId);
  const invocations = readInvocations(`${storePath}.invocations`);
  assert.deepStrictEqual(invocations[1], {
    prompt: "second prompt",
    resumedSessionId: "fake-session",
    model: "ccs-claude-5yuantoken--deepseek-flash",
    anthropicBaseUrl: "http://127.0.0.1:15721",
    anthropicModel: "deepseek-flash",
    anthropicAuthTokenSet: true,
  });

  // 第二个渠道（DeepSeek 官方）同样只靠前缀路由：桥不改 base URL、不注入官方 key
  const stackedEvents = [];
  const stackedClient = createClient(
    new SessionStore({ filePath: path.join(fixture, "stacked.json") }),
    stackedEvents,
    `${path.join(fixture, "stacked.json")}.invocations`
  );
  const stackedThread = (await stackedClient.startThread({ cwd: fixture })).threadId;
  const stacked = await stackedClient.sendUserMessage({
    threadId: stackedThread,
    text: "official prompt",
    model: "deepseek/deepseek-flash",
    workspaceRoot: fixture,
  });
  await waitFor(
    stackedEvents,
    (event) => event.method === "turn/completed" && event.params.turnId === stacked.turnId
  );
  const stackedInvocations = readInvocations(`${path.join(fixture, "stacked.json")}.invocations`);
  assert.deepStrictEqual(stackedInvocations[0], {
    prompt: "official prompt",
    resumedSessionId: null,
    // 1M 标记在映射回来的原始 id 上保留：cc-switch 会按它算窗口，转发上游前自己剥掉
    model: "ccs-claude-deepseek--deepseek-flash[1M]",
    anthropicBaseUrl: "http://127.0.0.1:15721",
    anthropicModel: "deepseek-flash",
    anthropicAuthTokenSet: true,
  });

  const failedEvents = [];
  const failedClient = createClient(
    new SessionStore({ filePath: path.join(fixture, "failed.json") }),
    failedEvents,
    `${path.join(fixture, "failed.json")}.invocations`
  );
  const failedThread = (await failedClient.startThread({ cwd: fixture })).threadId;
  const failed = await failedClient.sendUserMessage({
    threadId: failedThread,
    text: "fail prompt",
    workspaceRoot: fixture,
  });
  await waitFor(failedEvents, (event) => event.method === "turn/failed" && event.params.turnId === failed.turnId);
  assert.equal(
    failedEvents.filter((event) => event.method === "turn/failed" && event.params.turnId === failed.turnId).length,
    1
  );
  assert(!failedEvents.some((event) => event.method === "turn/completed" && event.params.turnId === failed.turnId));

  const modelClient = new ClaudeRpcClient({
    model: "5yuan/deepseek-v4.1-flash",
    ccSwitchModels: [
      { id: "ccs-claude-5yuantoken--deepseek-v4.1-flash", displayName: "DeepSeek V4.1 Flash（5yuantoken）", contextWindow: 265000 },
      { id: "ccs-claude-5yuantoken--deepseek-flash", displayName: "DeepSeek Flash（5yuantoken）", contextWindow: 265000 },
      { id: "ccs-claude-deepseek--deepseek-flash[1M]", displayName: "DeepSeek V4.1 Flash（DeepSeek 官方）", contextWindow: 1000000 },
      { id: "ccs-claude-deepseek--deepseek-v4-pro[1M]", displayName: "DeepSeek V4 Pro（DeepSeek 官方）", contextWindow: 1000000 },
    ],
  });
  modelClient.log = () => {};
  const catalog = await modelClient.listModels();
  const modelIds = catalog.models.map((item) => item.id);
  assert(modelIds.length > 0, "model catalog must not be empty");

  // 飞书展示格式必须和 Chuang 一致：<渠道>/<模型>，不能出现 cc-switch 内部 id
  assert.deepStrictEqual(modelIds, [
    "5yuan/deepseek-v4.1-flash",
    "5yuan/deepseek-flash",
    "deepseek/deepseek-flash",
    "deepseek/deepseek-v4-pro",
  ]);
  assert(
    modelIds.every((id) => !id.startsWith("ccs-claude-")),
    "cc-switch internal ids must never leak into the Feishu model list"
  );
  assert(
    modelIds.every((id) => !id.toLowerCase().startsWith("sub2/")),
    "model catalog must not expose opencodex sub2/* routes"
  );
  assert.equal(modelIds[0], "5yuan/deepseek-v4.1-flash", "configured model must lead the catalog");
  assert.equal(
    catalog.models.filter((item) => item.isDefault).length,
    1,
    "exactly one model must be marked default"
  );
  assert.equal(catalog.models.find((item) => item.isDefault).id, "5yuan/deepseek-v4.1-flash");

  // 展示 id ↔ CC Switch 原始 id 必须无损互转
  assert.equal(
    toDisplayModelId("ccs-claude-5yuantoken--deepseek-v4.1-flash", [
      { id: "ccs-claude-5yuantoken--deepseek-v4.1-flash", displayId: "5yuan/deepseek-v4.1-flash" },
    ]),
    "5yuan/deepseek-v4.1-flash"
  );
  assert.equal(
    toCcSwitchModelId("5yuan/deepseek-v4.1-flash", [
      { id: "ccs-claude-5yuantoken--deepseek-v4.1-flash", displayId: "5yuan/deepseek-v4.1-flash", upstream: "deepseek-v4.1-flash" },
    ]),
    "ccs-claude-5yuantoken--deepseek-v4.1-flash"
  );
  assert.equal(
    toCcSwitchModelId("deepseek/deepseek-flash", [
      { id: "ccs-claude-deepseek--deepseek-flash[1M]", displayId: "deepseek/deepseek-flash", upstream: "deepseek-flash" },
    ]),
    "ccs-claude-deepseek--deepseek-flash[1M]",
    "the 1M marker must survive the display→CLI mapping"
  );
  // 历史会话里的原始 id 也要能继续用
  assert.equal(
    toCcSwitchModelId("ccs-claude-deepseek--deepseek-v4-pro[1M]", [
      { id: "ccs-claude-deepseek--deepseek-v4-pro[1M]", displayId: "deepseek/deepseek-v4-pro", upstream: "deepseek-v4-pro" },
    ]),
    "ccs-claude-deepseek--deepseek-v4-pro[1M]"
  );
  // 裸名撞多个渠道时不许瞎猜
  assert.throws(
    () => toCcSwitchModelId("deepseek-flash", [
      { id: "ccs-claude-5yuantoken--deepseek-flash", displayId: "5yuan/deepseek-flash", upstream: "deepseek-flash" },
      { id: "ccs-claude-deepseek--deepseek-flash[1M]", displayId: "deepseek/deepseek-flash", upstream: "deepseek-flash" },
    ]),
    /多个渠道/
  );
  // 卡片分母：cc-switch 发布的窗口优先，[1M] 次之，最后才是 CLI 瞎猜的值
  const windowClient = new ClaudeRpcClient({
    model: "5yuan/deepseek-flash",
    ccSwitchModels: [
      { id: "ccs-claude-5yuantoken--deepseek-flash", displayName: "x", contextWindow: 265000 },
      { id: "ccs-claude-deepseek--deepseek-flash[1M]", displayName: "y", contextWindow: 0 },
    ],
  });
  windowClient.log = () => {};
  assert.equal(
    await windowClient.contextWindowForModel("5yuan/deepseek-flash", 1000000),
    265000,
    "cc-switch published window must beat the CLI guess"
  );
  assert.equal(
    await windowClient.contextWindowForModel("deepseek/deepseek-flash", 0),
    1000000
  );
  assert.equal(await windowClient.contextWindowForModel("unknown-model", 200000), 200000);

  console.log("Claude adapter tests passed");
}

function createClient(sessionStore, events, invocationPath, extra = {}) {
  const client = new ClaudeRpcClient({
    command: process.execPath,
    commandArgs: [__filename, "--fake-claude", invocationPath || ""],
    cwd: process.cwd(),
    sessionStore,
    env: {
      ...process.env,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:15721",
      ANTHROPIC_AUTH_TOKEN: "test-proxy-token",
      ANTHROPIC_MODEL: "deepseek-flash",
    },
    // 固定的 cc-switch 目录：测试不依赖本机服务
    ccSwitchModels: [
      { id: "ccs-claude-5yuantoken--deepseek-flash", displayName: "deepseek-flash（5yuantoken）", contextWindow: 265000 },
      { id: "ccs-claude-5yuantoken--deepseek-v4.1-flash", displayName: "DeepSeek V4.1 Flash（5yuantoken）", contextWindow: 265000 },
      { id: "ccs-claude-deepseek--deepseek-flash[1M]", displayName: "DeepSeek V4.1 Flash（DeepSeek 官方）", contextWindow: 1000000 },
      { id: "ccs-claude-deepseek--deepseek-v4-pro[1M]", displayName: "DeepSeek V4 Pro（DeepSeek 官方）", contextWindow: 1000000 },
    ],
    ...extra,
  });
  client.onMessage((message) => events.push(message));
  client.log = () => {};
  return client;
}

function waitFor(events, predicate, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      if (events.some(predicate)) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() > deadline) {
        clearInterval(timer);
        reject(new Error("timed out waiting for event"));
      }
    }, 10);
  });
}

function readInvocations(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function runFakeClaude() {
  const args = process.argv.slice(process.argv.indexOf("--fake-claude") + 1);
  const invocationPath = args[0];
  const resumeIndex = args.indexOf("--resume");
  const modelIndex = args.indexOf("--model");
  const prompt = args.find(
    (arg) => arg === "first prompt"
      || arg === "second prompt"
      || arg === "fail prompt"
      || arg === "official prompt"
  ) || "";
  if (invocationPath) {
    const existing = fs.existsSync(invocationPath)
      ? JSON.parse(fs.readFileSync(invocationPath, "utf8"))
      : [];
    existing.push({
      prompt,
      resumedSessionId: resumeIndex >= 0 ? args[resumeIndex + 1] || null : null,
      model: modelIndex >= 0 ? args[modelIndex + 1] || null : null,
      anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL || null,
      anthropicModel: process.env.ANTHROPIC_MODEL || null,
      anthropicAuthTokenSet: Boolean(process.env.ANTHROPIC_AUTH_TOKEN),
    });
    fs.writeFileSync(invocationPath, JSON.stringify(existing));
  }
  const failed = prompt === "fail prompt";
  process.stdout.write(`${JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: "fake-session",
  })}\n`);
  if (failed) {
    process.stdout.write(`${JSON.stringify({
      type: "result",
      is_error: true,
      result: "synthetic failure",
      session_id: "fake-session",
    })}\n`);
  } else {
    process.stdout.write(`${JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "answer" }] },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: "result",
      is_error: false,
      session_id: "fake-session",
    })}\n`);
  }
}
