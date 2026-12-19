#!/usr/bin/env node

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

// 模型目录测试用注入的 Magpie 目录，不依赖本机服务与网络
const {
  ClaudeRpcClient,
  bareModelName,
  fetchMagpieModels,
  readClaudeAllowedModels,
  readClaudeSettingsModels,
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
  const usage = events.find((event) => event.method === "thread/tokenUsage/updated")?.params;
  assert.equal(usage.turnId, first.turnId);
  assert.deepStrictEqual(usage.tokenUsage.turnCache, { inputTokens: 100, cachedInputTokens: 80 });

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
    // Magpie 原生路由 id 必须原样交给 Claude CLI
    model: "group/claude",
    workspaceRoot: fixture,
  });
  await waitFor(restartedEvents, (event) => event.method === "turn/completed" && event.params.turnId === second.turnId);
  const invocations = readInvocations(`${storePath}.invocations`);
  assert.deepStrictEqual(invocations[1], {
    prompt: "second prompt",
    resumedSessionId: "fake-session",
    model: "group/claude",
    anthropicBaseUrl: "http://127.0.0.1:3425",
    anthropicModel: "deepseek-flash",
    anthropicAuthTokenSet: true,
  });

  // 第二个 Magpie 路由 id 同样原样直通：桥不改 base URL、不注入上游 key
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
    model: "5yuan/deepseek-v4-pro",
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
    model: "5yuan/deepseek-v4-pro",
    anthropicBaseUrl: "http://127.0.0.1:3425",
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

  // bot-relay 与 group-readonly 都必须强制 plan 只读并禁用写/执行工具，绝不能传 dangerously-skip-permissions
  const policyLog = path.join(fixture, "policy.invocations");
  const policyEvents = [];
  const policyClient = createClient(
    new SessionStore({ filePath: path.join(fixture, "policy.json") }),
    policyEvents,
    policyLog
  );
  for (const [accessMode, text] of [
    ["group-readonly", "group-readonly prompt"],
    ["bot-relay", "bot-relay prompt"],
    [" Bot-Relay ", "bot-relay normalized prompt"],
    ["full-access", "full-access prompt"],
  ]) {
    const t = (await policyClient.startThread({ cwd: fixture })).threadId;
    const turn = await policyClient.sendUserMessage({
      threadId: t,
      text,
      accessMode,
      workspaceRoot: fixture,
    });
    await waitFor(policyEvents, (event) => event.method === "turn/completed" && event.params.turnId === turn.turnId);
  }
  const policyInvocations = readInvocations(policyLog);
  for (const idx of [0, 1, 2]) {
    const args = policyInvocations[idx].args;
    const pmIdx = args.indexOf("--permission-mode");
    assert.equal(pmIdx >= 0 ? args[pmIdx + 1] : null, "plan");
    const dtIdx = args.indexOf("--disallowedTools");
    assert.deepStrictEqual(
      dtIdx >= 0 ? args.slice(dtIdx + 1, dtIdx + 5) : [],
      ["Bash", "Edit", "Write", "NotebookEdit"]
    );
    assert(!args.includes("--dangerously-skip-permissions"));
  }
  assert(policyInvocations[3].args.includes("--dangerously-skip-permissions"));

  const modelClient = new ClaudeRpcClient({
    model: "group/claude",
    magpieModels: [
      { id: "group/claude", displayName: "小创 · Claude", contextWindow: 1048576 },
      { id: "group/gemini-4-neon", displayName: "小白 · Agy CLI" },
      { id: "group/opencode", displayName: "小扣 · OpenCode" },
      { id: "auto/deepseek-v4-pro", displayName: "DeepSeek V4 Pro" },
      { id: "5yuan/deepseek-v4.1-flash", displayName: "DeepSeek V4.1 Flash", contextWindow: 265000 },
      { id: "5yuan-claude/claude-opus-5-5", displayName: "Claude Opus 5.5", contextWindow: 1000000 },
    ],
    allowedModels: [
      "group/role-claude",
      "group/role-codex",
      "claude-opus-5-5",
      "deepseek-v4.1-flash",
    ],
  });
  modelClient.log = () => {};
  const catalog = await modelClient.listModels();
  const modelIds = catalog.models.map((item) => item.id);
  assert.deepStrictEqual(modelIds, [
    "group/claude",
    "5yuan/deepseek-v4.1-flash",
    "5yuan-claude/claude-opus-5-5",
  ], "Magpie model ids must be exposed unchanged");
  assert(
    modelIds.every((id) => !id.startsWith("ccs-claude-")),
    "retired CC Switch ids must never appear in the Feishu model list"
  );
  assert(
    modelIds.every((id) => !id.startsWith("auto/") && !id.startsWith("group/auto-")),
    "internal auto routes must never appear in the Claude model list"
  );
  assert(
    !modelIds.includes("group/gemini-4-neon") && !modelIds.includes("group/opencode"),
    "other agents' Magpie routing groups must not leak into Claude's model list"
  );
  assert.equal(catalog.models.filter((item) => item.isDefault).length, 1);
  assert.equal(catalog.models.find((item) => item.isDefault).id, "group/claude");

  // Magpie 换过模型后，Claude settings.json 里的 availableModels 可能一个都不命中：
  // 此时不能把选择器清空（否则连当前模型都选不回来），应回退完整 Magpie 目录，
  // 但仍剔除内部 auto 路由。
  const staleWhitelistClient = new ClaudeRpcClient({
    model: "group/legacy-not-in-magpie",
    magpieModels: [
      { id: "group/claude", displayName: "小创 · Claude" },
      { id: "group/gemini-4-neon", displayName: "小白 · Agy CLI" },
      { id: "auto/deepseek-v4-pro", displayName: "auto" },
    ],
    allowedModels: ["group/role-claude", "claude-opus-4-8"],
  });
  staleWhitelistClient.log = () => {};
  const staleCatalog = await staleWhitelistClient.listModels();
  const staleIds = staleCatalog.models.map((item) => item.id);
  assert(
    staleIds.includes("group/claude") && staleIds.includes("group/gemini-4-neon"),
    "a fully stale availableModels whitelist must fall back to the full Magpie catalog"
  );
  assert(
    staleIds.every((id) => !id.startsWith("auto/")),
    "internal auto routes must stay excluded even in fallback mode"
  );

  // 卡片分母：Magpie 发布的窗口优先，最后才退回 CLI 报的值。
  const windowClient = new ClaudeRpcClient({
    model: "group/claude",
    magpieModels: [
      { id: "group/claude", displayName: "x", contextWindow: 1048576 },
      { id: "5yuan/deepseek-flash", displayName: "y", contextWindow: 0 },
    ],
  });
  windowClient.log = () => {};
  assert.equal(
    await windowClient.contextWindowForModel("group/claude", 265000),
    1048576,
    "Magpie published window must beat the CLI guess"
  );
  assert.equal(await windowClient.contextWindowForModel("unknown-model", 200000), 200000);

  // Claude Code 的旧 modelPicker 仍可读取，但不再作为桥的目录或路由来源。
  const settingsPath = path.join(fixture, "settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify({
    modelPicker: {
      options: [
        { model: "ccs-claude-5yuantoken--deepseek-v4.1-flash", label: "V4.1 Flash", description: "5yuantoken · 265K" },
        { model: "ccs-claude-deepseek--deepseek-v4-pro", label: "V4 Pro", description: "DeepSeek · 200K" },
      ],
    },
  }));
  const settingsModels = readClaudeSettingsModels(settingsPath);
  assert.deepEqual(settingsModels.map((item) => item.id), [
    "ccs-claude-5yuantoken--deepseek-v4.1-flash",
    "ccs-claude-deepseek--deepseek-v4-pro",
  ]);
  assert.equal(settingsModels[0].contextWindow, 265000);
  fs.writeFileSync(settingsPath, JSON.stringify({
    availableModels: ["group/role-fast", "claude-opus-5-5", "deepseek-v4.1-flash"],
  }));
  assert.deepEqual(readClaudeAllowedModels(settingsPath), [
    "group/role-fast",
    "claude-opus-5-5",
    "deepseek-v4.1-flash",
  ]);

  const requestedUrls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    requestedUrls.push(String(url));
    return {
      ok: true,
      json: async () => ({ data: [{ id: "group/claude" }] }),
    };
  };
  try {
    await fetchMagpieModels("http://127.0.0.1:3425");
    await fetchMagpieModels("http://127.0.0.1:3425/v1");
  } finally {
    global.fetch = originalFetch;
  }
  assert.deepStrictEqual(requestedUrls, [
    "http://127.0.0.1:3425/v1/models?limit=1000",
    "http://127.0.0.1:3425/v1/models?limit=1000",
  ], "Magpie model discovery must not duplicate the /v1 path segment");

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
      ANTHROPIC_BASE_URL: "http://127.0.0.1:3425",
      ANTHROPIC_AUTH_TOKEN: "test-proxy-token",
      ANTHROPIC_MODEL: "deepseek-flash",
    },
    // 固定的 Magpie 目录：测试不依赖本机服务
    magpieModels: [
      { id: "group/claude", displayName: "小创 · Claude", contextWindow: 1048576 },
      { id: "5yuan/deepseek-v4.1-flash", displayName: "DeepSeek V4.1 Flash", contextWindow: 265000 },
      { id: "5yuan/deepseek-v4-pro", displayName: "DeepSeek V4 Pro", contextWindow: 265000 },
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
      || arg === "group-readonly prompt"
      || arg === "bot-relay prompt"
      || arg === "bot-relay normalized prompt"
      || arg === "full-access prompt"
  ) || "";
  if (invocationPath) {
    const existing = fs.existsSync(invocationPath)
      ? JSON.parse(fs.readFileSync(invocationPath, "utf8"))
      : [];
    const record = {
      prompt,
      resumedSessionId: resumeIndex >= 0 ? args[resumeIndex + 1] || null : null,
      model: modelIndex >= 0 ? args[modelIndex + 1] || null : null,
      anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL || null,
      anthropicModel: process.env.ANTHROPIC_MODEL || null,
      anthropicAuthTokenSet: Boolean(process.env.ANTHROPIC_AUTH_TOKEN),
    };
    if (prompt.includes("readonly") || prompt.includes("bot-relay") || prompt.includes("full-access")) {
      record.args = args;
    }
    existing.push(record);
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
      usage: { input_tokens: 15, cache_read_input_tokens: 80, cache_creation_input_tokens: 5 },
    })}\n`);
  }
}
