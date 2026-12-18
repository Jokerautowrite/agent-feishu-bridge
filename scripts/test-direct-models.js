"use strict";

const assert = require("node:assert/strict");
const { directModels, discoverModels } = require("../src/shared/direct-models.js");

const GATEWAY_URL = "http://127.0.0.1:8123/v1/models";

function makeConfig(gateway = {}) {
  return {
    modelGateway: {
      url: GATEWAY_URL,
      prefix: "gateway",
      manual: ["direct/small"],
      exclude: ["source/stale"],
      ...gateway,
    },
    defaultCodexModel: "gateway/source/large",
  };
}

function ids(list) {
  return list.map((item) => item.id);
}

function byId(list, id) {
  return list.find((item) => item.id === id);
}

function assertIds(actual, expected) {
  assert.deepEqual([...ids(actual)].sort(), [...expected].sort());
}

function jsonResponse(data, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => ({ data }) };
}

function header(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  if (Array.isArray(headers)) {
    const pair = headers.find(([key]) => String(key).toLowerCase() === name);
    return pair ? String(pair[1]) : null;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return String(value);
  }
  return null;
}

function assertRequest(call) {
  assert.equal(call.url, GATEWAY_URL);
  const init = call.init || {};
  assert.equal(String(init.method || "GET").toUpperCase(), "GET");
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(header(init.headers, "authorization"), null);
  assert.equal(header(init.headers, "x-api-key"), null);
  assert.ok(!call.url.toLowerCase().includes("token"));
  assert.ok(!JSON.stringify(init.headers || {}).toLowerCase().includes("secret"));
}

async function withTimeoutSpy(fn) {
  const original = AbortSignal.timeout;
  let timeoutMs = null;
  AbortSignal.timeout = function (ms) {
    timeoutMs = ms;
    return original.call(AbortSignal, ms);
  };
  try {
    const result = await fn();
    return { result, timeoutMs };
  } finally {
    AbortSignal.timeout = original;
  }
}

async function expectFallback(fetchImpl) {
  let calls = 0;
  const cached = [
    { id: "gateway/source/large", model: "gateway/source/large" },
    { id: "gateway/source/small", model: "gateway/source/small" },
  ];
  const out = await discoverModels(makeConfig(), cached, async (...args) => {
    calls += 1;
    return fetchImpl(...args);
  });
  assert.equal(calls, 1);
  assertIds(out, ["direct/small", "gateway/source/large", "gateway/source/small"]);
  assert.equal(byId(out, "gateway/source/large").isDefault, true);
  assert.ok(!byId(out, "gateway/source/small").isDefault);
}

(async () => {
  // live: mixed sources, filtering, dedup, slash preservation, manual
  {
    const out = directModels(
      makeConfig(),
      [
        { id: "source/large" },
        { id: "other/chat" },
        { id: "source/stale" },
        { id: "source/image-gen" },
        { id: "source/embedding-v1" },
        { id: "source/audio-tts" },
        { id: "group/chat" },
        { id: "auto/chat" },
        { id: "bad" },
        { id: "" },
        { id: "/missing-source" },
        { id: "missing-model/" },
        { id: null },
        {},
        { id: "source/large" },
      ],
      { live: true },
    );
    assertIds(out, ["direct/small", "gateway/other/chat", "gateway/source/large"]);
    assert.equal(byId(out, "gateway/source/large").isDefault, true);
    assert.ok(!byId(out, "gateway/other/chat").isDefault);
    assert.ok(!byId(out, "direct/small").isDefault);
    for (const item of out) {
      assert.equal(typeof item.id, "string");
      assert.equal(typeof item.model, "string");
    }
  }

  // manual retained and exact-id dedup
  {
    const out = directModels(
      makeConfig({ manual: ["direct/small", "direct/small", "local/other"] }),
      [{ id: "source/large" }, { id: "source/large" }],
      { live: true },
    );
    assertIds(out, ["direct/small", "local/other", "gateway/source/large"]);
    assert.equal(out.filter((item) => item.id === "direct/small").length, 1);
    assert.equal(out.filter((item) => item.id === "gateway/source/large").length, 1);
  }

  // default present, absent with usable entries, and offline bootstrap
  {
    const absent = directModels(makeConfig(), [{ id: "source/small" }], { live: true });
    assertIds(absent, ["direct/small", "gateway/source/small"]);
    assert.ok(absent.every((item) => !item.isDefault));

    const bootstrap = directModels(
      makeConfig(),
      [
        { id: "group/chat" },
        { id: "auto/chat" },
        { id: "source/image-gen" },
        { id: "bad" },
      ],
      { live: true },
    );
    assertIds(bootstrap, ["direct/small", "gateway/source/large"]);
    assert.equal(byId(bootstrap, "gateway/source/large").isDefault, true);
    assert.ok(!byId(bootstrap, "direct/small").isDefault);
  }

  // case-sensitive exclusions, default, and ids
  {
    const out = directModels(
      makeConfig(),
      [{ id: "source/Stale" }, { id: "SOURCE/stale" }, { id: "source/stale" }],
      { live: true },
    );
    assertIds(out, ["direct/small", "gateway/SOURCE/stale", "gateway/source/Stale"]);
    assert.ok(out.every((item) => !item.isDefault));

    const casedDefault = directModels(
      makeConfig(),
      [{ id: "source/Large" }, { id: "source/large" }],
      { live: true },
    );
    assertIds(casedDefault, [
      "direct/small",
      "gateway/source/Large",
      "gateway/source/large",
    ]);
    assert.equal(byId(casedDefault, "gateway/source/large").isDefault, true);
    assert.ok(!byId(casedDefault, "gateway/source/Large").isDefault);
  }

  // cached capability metadata survives the gateway rebuild and live discovery
  {
    const cached = [
      {
        id: "gateway/source/large",
        model: "gateway/source/large",
        displayName: "Large",
        supportedReasoningEfforts: ["low", "high", "max"],
      },
      { id: "direct/small", model: "direct/small", supportedReasoningEfforts: ["low", "high"] },
    ];
    const rebuilt = directModels(makeConfig(), cached);
    assertIds(rebuilt, ["direct/small", "gateway/source/large"]);
    assert.deepEqual(
      byId(rebuilt, "gateway/source/large").supportedReasoningEfforts,
      ["low", "high", "max"],
      "rebuilding the cached catalogue must keep reasoning efforts",
    );
    assert.deepEqual(byId(rebuilt, "direct/small").supportedReasoningEfforts, ["low", "high"]);
    assert.equal(byId(rebuilt, "gateway/source/large").displayName, "Large");

    const discovered = await discoverModels(makeConfig(), cached, async () =>
      jsonResponse([{ id: "source/large" }, { id: "source/small" }]));
    assert.deepEqual(
      byId(discovered, "gateway/source/large").supportedReasoningEfforts,
      ["low", "high", "max"],
      "live discovery must not drop cached reasoning efforts",
    );
    assert.equal(byId(discovered, "gateway/source/small").supportedReasoningEfforts, undefined);
  }

  // non-chat media filtering
  {
    const out = directModels(
      makeConfig(),
      [
        { id: "source/image" },
        { id: "source/image-preview" },
        { id: "source/embedding" },
        { id: "source/embed-v2" },
        { id: "source/audio" },
        { id: "source/audio-tts" },
        { id: "source/chat" },
      ],
      { live: true },
    );
    assertIds(out, ["direct/small", "gateway/source/chat"]);
  }

  // cached mode: already qualified, no extra prefix, strict providers
  {
    const out = directModels(makeConfig(), [
      { id: "gateway/source/large", model: "gateway/source/large" },
      { id: "gateway/source/image-gen" },
      { id: "gateway/source/stale" },
      { id: "source/unqualified" },
      { id: "other/chat" },
      { id: "group/chat" },
      { id: "auto/chat" },
      { model: "gateway/source/cached-only" },
      { id: "gateway/source/large" },
    ]);
    assertIds(out, [
      "direct/small",
      "gateway/source/cached-only",
      "gateway/source/large",
    ]);
    assert.equal(byId(out, "gateway/source/large").isDefault, true);
    assert.ok(!ids(out).includes("gateway/gateway/source/large"));
  }

  // discover success: single request options, live replaces cache
  {
    const calls = [];
    const cfg = makeConfig({ token: "secret-token" });
    cfg.token = "secret-token";
    cfg.apiKey = "secret-key";
    const cached = [
      { id: "gateway/source/old", model: "gateway/source/old" },
      { id: "gateway/source/large", model: "gateway/source/large" },
    ];
    const { result: out, timeoutMs } = await withTimeoutSpy(() =>
      discoverModels(cfg, cached, async (url, init) => {
        calls.push({ url, init });
        return jsonResponse([{ id: "source/small" }, { id: "source/large" }]);
      }),
    );
    assert.equal(calls.length, 1);
    assertRequest(calls[0]);
    assert.ok(timeoutMs > 0 && timeoutMs <= 2500);
    assertIds(out, ["direct/small", "gateway/source/large", "gateway/source/small"]);
    assert.equal(byId(out, "gateway/source/large").isDefault, true);
    assert.ok(!ids(out).includes("gateway/source/old"));
  }

  // removal: old selection is dropped, not replaced by another model
  {
    let calls = 0;
    const out = await discoverModels(
      makeConfig(),
      [
        { id: "gateway/source/large", model: "gateway/source/large" },
        { id: "gateway/source/old", model: "gateway/source/old" },
      ],
      async () => {
        calls += 1;
        return jsonResponse([{ id: "source/small" }]);
      },
    );
    assert.equal(calls, 1);
    assertIds(out, ["direct/small", "gateway/source/small"]);
    assert.ok(out.every((item) => !item.isDefault));
  }

  // fetch failure modes fall back to filtered cache with one request
  await expectFallback(async () =>
    jsonResponse([{ id: "source/error-model" }], { ok: false, status: 503 }),
  );
  await expectFallback(async () => jsonResponse([]));
  await expectFallback(async () =>
    jsonResponse([
      { id: "group/chat" },
      { id: "auto/chat" },
      { id: "source/image-gen" },
      { id: "bad" },
    ]),
  );
  await expectFallback(async () => {
    throw new Error("network down");
  });

  // offline fallback keeps selection honest
  {
    const out = await discoverModels(
      makeConfig(),
      [{ id: "gateway/source/small", model: "gateway/source/small" }],
      async () => {
        throw new Error("offline");
      },
    );
    assertIds(out, ["direct/small", "gateway/source/small"]);
    assert.ok(out.every((item) => !item.isDefault));
  }

  // empty cache offline bootstrap: configured default plus manual only
  {
    let calls = 0;
    const out = await discoverModels(makeConfig(), [], async () => {
      calls += 1;
      throw new Error("offline");
    });
    assert.equal(calls, 1);
    assertIds(out, ["direct/small", "gateway/source/large"]);
    assert.equal(byId(out, "gateway/source/large").isDefault, true);
  }

  // no fallback to auto/group aliases from cache or live
  {
    let calls = 0;
    const out = await discoverModels(
      makeConfig(),
      [
        { id: "group/chat", model: "group/chat" },
        { id: "auto/chat", model: "auto/chat" },
      ],
      async () => {
        calls += 1;
        return jsonResponse([{ id: "auto/chat" }, { id: "group/chat" }]);
      },
    );
    assert.equal(calls, 1);
    assertIds(out, ["direct/small", "gateway/source/large"]);
    assert.equal(byId(out, "gateway/source/large").isDefault, true);
  }

  console.log("direct-models tests passed");
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
