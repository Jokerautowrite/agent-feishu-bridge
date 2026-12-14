const assert = require("assert");
const fs = require("node:fs");
const path = require("node:path");
const {
  getBackendCapabilities,
  listSupportedBackends,
  loadBackendClient,
  resolveConfiguredBackend,
} = require("../src/infra/backend-registry");

const expected = ["codex", "opencode", "claude", "chuang", "chuang-os", "openclaw", "hermes", "grok", "gemini"];
assert.deepStrictEqual(listSupportedBackends(), expected);
for (const backend of expected) {
  assert.strictEqual(typeof loadBackendClient(backend), "function", `${backend} must expose a client`);
}
assert.strictEqual(resolveConfiguredBackend({}), "codex");
assert.strictEqual(resolveConfiguredBackend({ AGENT_BRIDGE_BACKEND: "GROK" }), "grok");
assert.strictEqual(resolveConfiguredBackend({ AGENT_BRIDGE_BACKEND: "GEMINI" }), "gemini");
assert.strictEqual(resolveConfiguredBackend({ CLAUDE_BRIDGE_BACKEND: "true" }), "claude");
assert.throws(() => resolveConfiguredBackend({ AGENT_BRIDGE_BACKEND: "unknown" }), /Unsupported agent backend/);
assert.deepStrictEqual(getBackendCapabilities("codex"), {
  modelCatalogSource: "codex-app-server",
  opencodexModelFallback: true,
});
assert.deepStrictEqual(getBackendCapabilities("chuang"), {
  modelCatalogSource: "chuang-app-server",
  opencodexModelFallback: false,
});
assert.strictEqual(resolveConfiguredBackend({ AGENT_BRIDGE_BACKEND: "chuang-os" }), "chuang-os");
assert.deepStrictEqual(getBackendCapabilities("chuang-os"), {
  modelCatalogSource: "chuang-os-app-server",
  opencodexModelFallback: false,
});
assert.deepStrictEqual(getBackendCapabilities("claude"), {
  modelCatalogSource: "magpie",
  opencodexModelFallback: false,
});
assert.throws(() => getBackendCapabilities("unknown"), /Unsupported agent backend/);
assert.ok(
  !fs.existsSync(path.join(__dirname, "..", "src", "shared", "model-upstreams.js")),
  "the bridge must not maintain a global model routing registry"
);

console.log("Backend registry tests passed.");
