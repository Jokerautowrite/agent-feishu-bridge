const assert = require("node:assert/strict");
const {
  CodexRpcClient,
  toBackendModel,
  withDisplayPrefix,
} = require("../src/infra/codex/rpc-client");
const { extractModelCatalogFromListResponse } = require("../src/shared/model-catalog");

async function main() {
  testPrefixConversion();
  await testCatalogContainsProviderPrefixes();
  await testTurnAndSteerSendBareIds();
  console.log("Codex model prefix fixtures ok");
}

function testPrefixConversion() {
  assert.equal(toBackendModel("5yuan/deepseek-v4.1-flash", "5yuan"), "deepseek-v4.1-flash");
  assert.equal(toBackendModel("deepseek-v4.1-flash", "5yuan"), "deepseek-v4.1-flash");
  assert.equal(
    toBackendModel("deepseek/deepseek-v4.1-flash", "5yuan"),
    "deepseek/deepseek-v4.1-flash",
    "only the configured display prefix may be stripped"
  );
  assert.equal(toBackendModel("5yuan/deepseek-v4.1-flash", ""), "5yuan/deepseek-v4.1-flash");
  assert.deepEqual(
    withDisplayPrefix({ id: "deepseek-flash", model: "deepseek-flash", displayName: "deepseek-flash" }, "5yuan"),
    {
      id: "5yuan/deepseek-flash",
      model: "5yuan/deepseek-flash",
      displayName: "deepseek-flash",
    }
  );
}

async function testCatalogContainsProviderPrefixes() {
  const client = createClient({ modelDisplayPrefix: "5yuan" });
  client.sendRequest = async (method) => {
    assert.equal(method, "model/list");
    return {
      result: {
        data: [
          { id: "deepseek-v4.1-flash", model: "deepseek-v4.1-flash", displayName: "DeepSeek V4.1 Flash" },
          { id: "gemini-3.8-flash", model: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash" },
          { id: "5yuan/deepseek-flash", model: "5yuan/deepseek-flash", displayName: "Already qualified" },
        ],
      },
    };
  };

  const response = await client.listModels();
  const catalog = extractModelCatalogFromListResponse(response);
  assert.deepEqual(catalog.map((item) => item.model), [
    "5yuan/deepseek-v4.1-flash",
    "5yuan/gemini-3.8-flash",
    "5yuan/deepseek-flash",
  ]);
  assert.equal(catalog.every((item) => item.id.startsWith("5yuan/")), true);
  assert.equal(catalog.some((item) => !item.model.includes("/")), false);
}

async function testTurnAndSteerSendBareIds() {
  const client = createClient({
    modelDisplayPrefix: "5yuan",
    extraModels: ["gemini-3.8-flash"],
  });
  const calls = [];
  client.sendRequest = async (method, params) => {
    calls.push({ method, params });
    return { turnId: "turn-1" };
  };

  await client.sendUserMessage({
    threadId: "thread-1",
    text: "hello",
    model: "5yuan/deepseek-v4.1-flash",
  });
  await client.steerTurn({
    threadId: "thread-1",
    expectedTurnId: "turn-1",
    text: "adjust",
    model: "5yuan/deepseek-v4.1-flash",
  });

  assert.equal(calls[0].method, "turn/start");
  assert.equal(calls[0].params.model, "deepseek-v4.1-flash");
  assert.equal(calls[1].method, "turn/steer");
  assert.equal(calls[1].params.model, "deepseek-v4.1-flash");

  await client.sendUserMessage({
    threadId: "thread-1",
    text: "do not strip another provider",
    model: "deepseek/deepseek-flash",
  });
  assert.equal(calls[2].params.model, "deepseek/deepseek-flash");
}

function createClient(options = {}) {
  const client = new CodexRpcClient(options);
  client.log = () => {};
  return client;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
