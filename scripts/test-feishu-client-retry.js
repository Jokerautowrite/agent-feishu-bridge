#!/usr/bin/env node

const assert = require("assert");
const {
  FeishuClientAdapter,
  isRetryableRequestError,
  computeRetryDelayMs,
  extractRetryAfterMs,
} = require("../src/infra/feishu/client-adapter");

const failures = [];
let checked = 0;

function networkError(code) {
  return Object.assign(new Error(code), { code });
}

function httpError(status, headers = {}) {
  const error = new Error(`http ${status}`);
  error.response = { status, headers, data: {} };
  return error;
}

function makeAdapter(handler, options = {}) {
  const calls = [];
  const sleeps = [];
  const retries = [];
  const client = {
    request: async (requestOptions) => {
      calls.push(requestOptions);
      return handler(requestOptions, calls.length);
    },
  };
  const adapter = new FeishuClientAdapter(client, {
    retry: {
      maxRetries: 3,
      baseDelayMs: 10,
      maxDelayMs: 100,
      ...(options.retry || {}),
    },
    sleep: async (delayMs) => {
      sleeps.push(delayMs);
    },
    onRetry: (event) => retries.push(event),
  });
  return { adapter, calls, sleeps, retries };
}

async function test(name, callback) {
  try {
    await callback();
    checked += 1;
  } catch (error) {
    failures.push(`${name}: ${error.message}`);
  }
}

async function main() {
  await test("idempotent GET retries a transient network disconnect", async () => {
    let attempt = 0;
    const { adapter, calls, sleeps } = makeAdapter(() => {
      attempt += 1;
      if (attempt === 1) throw networkError("ECONNRESET");
      return { code: 0, ok: true };
    });
    const response = await adapter.request({ url: "/open-apis/bot/v3/info", method: "GET" });
    assert.strictEqual(response.ok, true);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(sleeps.length, 1);
  });

  await test("idempotent GET retries a server 5xx response", async () => {
    let attempt = 0;
    const { adapter, calls } = makeAdapter(() => {
      attempt += 1;
      if (attempt < 3) throw httpError(503);
      return { code: 0 };
    });
    await adapter.request({ url: "/open-apis/im/v1/chats/oc/members", method: "GET" });
    assert.strictEqual(calls.length, 3);
  });

  for (const transient of ["ECONNRESET", "ETIMEDOUT"]) {
    await test(`write request does not blindly retry after ${transient}`, async () => {
      let attempt = 0;
      const { adapter, calls, sleeps } = makeAdapter(() => {
        attempt += 1;
        throw networkError(transient);
      });
      await assert.rejects(
        () => adapter.request({ url: "/open-apis/im/v1/messages", method: "POST" }),
        new RegExp(transient)
      );
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(sleeps.length, 0);
    });
  }

  await test("write request does not retry a server 5xx", async () => {
    const { adapter, calls } = makeAdapter(() => {
      throw httpError(500);
    });
    await assert.rejects(
      () => adapter.request({ url: "/open-apis/im/v1/messages", method: "POST" }),
      /http 500/
    );
    assert.strictEqual(calls.length, 1);
  });

  await test("explicit 429 retries any method and honours Retry-After", async () => {
    let attempt = 0;
    const { adapter, calls, sleeps } = makeAdapter(
      () => {
        attempt += 1;
        if (attempt === 1) throw httpError(429, { "retry-after": "2" });
        return { code: 0, ok: true };
      },
      { retry: { maxDelayMs: 10000 } }
    );
    const response = await adapter.request({ url: "/open-apis/im/v1/messages", method: "POST" });
    assert.strictEqual(response.ok, true);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(sleeps[0], 2000);
  });

  await test("rate limit retries even after a DELETE write", async () => {
    let attempt = 0;
    const { adapter, calls } = makeAdapter(() => {
      attempt += 1;
      if (attempt === 1) throw httpError(429);
      return { code: 0 };
    });
    await adapter.request({ url: "/open-apis/im/v1/chats/oc/members/om", method: "DELETE" });
    assert.strictEqual(calls.length, 2);
  });

  await test("retry budget is bounded and the final error surfaces", async () => {
    const { adapter, calls, sleeps, retries } = makeAdapter(
      () => {
        throw httpError(503);
      },
      { retry: { maxRetries: 2 } }
    );
    await assert.rejects(
      () => adapter.request({ url: "/open-apis/bot/v3/info", method: "GET" }),
      /http 503/
    );
    assert.strictEqual(calls.length, 3);
    assert.strictEqual(sleeps.length, 2);
    assert.strictEqual(retries.length, 2);
  });

  await test("non-retryable GET 4xx is surfaced immediately", async () => {
    const { adapter, calls } = makeAdapter(() => {
      throw httpError(404);
    });
    await assert.rejects(
      () => adapter.request({ url: "/open-apis/bot/v3/info", method: "GET" }),
      /http 404/
    );
    assert.strictEqual(calls.length, 1);
  });

  await test("resolved Feishu rate-limit code retries on raw request", async () => {
    let attempt = 0;
    const { adapter, calls } = makeAdapter(() => {
      attempt += 1;
      if (attempt === 1) return { code: 99991400, msg: "too many requests" };
      return { code: 0, ok: true };
    });
    const response = await adapter.request({ url: "/open-apis/bot/v3/info", method: "GET" });
    assert.strictEqual(response.ok, true);
    assert.strictEqual(calls.length, 2);
  });

  await test("callSdk retries resolved rate-limit then asserts success", async () => {
    const { adapter } = makeAdapter(() => {
      throw new Error("unused");
    });
    let attempt = 0;
    const response = await adapter.callSdk("POST", "message.create", async () => {
      attempt += 1;
      if (attempt === 1) return { code: 99991400, msg: "too many requests" };
      return { code: 0, data: { message_id: "om_sent" } };
    });
    assert.strictEqual(attempt, 2);
    assert.strictEqual(response.data.message_id, "om_sent");
  });

  await test("callSdk does not retry a non-rate business error", async () => {
    const { adapter } = makeAdapter(() => {
      throw new Error("unused");
    });
    let attempt = 0;
    await assert.rejects(
      () => adapter.callSdk("POST", "message.create", async () => {
        attempt += 1;
        return { code: 230001, msg: "create rejected" };
      }),
      /Feishu message\.create failed: 230001 create rejected/
    );
    assert.strictEqual(attempt, 1);
  });

  await test("error classification matches method idempotency rules", async () => {
    assert.strictEqual(isRetryableRequestError(networkError("ECONNRESET"), "GET"), "network");
    assert.strictEqual(isRetryableRequestError(networkError("ETIMEDOUT"), "GET"), "network");
    assert.strictEqual(isRetryableRequestError(networkError("ECONNRESET"), "POST"), null);
    assert.strictEqual(isRetryableRequestError(httpError(502), "GET"), "server");
    assert.strictEqual(isRetryableRequestError(httpError(502), "POST"), null);
    assert.strictEqual(isRetryableRequestError(httpError(429), "POST"), "rate-limit");
    assert.strictEqual(isRetryableRequestError({ feishuCode: 99991400 }, "PATCH"), "rate-limit");
    assert.strictEqual(isRetryableRequestError(httpError(404), "GET"), null);
    assert.strictEqual(isRetryableRequestError(new Error("boom"), "GET"), null);
  });

  await test("retry delay grows exponentially and respects Retry-After", async () => {
    assert.strictEqual(computeRetryDelayMs(0, 0, { baseDelayMs: 100, maxDelayMs: 5000 }), 100);
    assert.strictEqual(computeRetryDelayMs(0, 1, { baseDelayMs: 100, maxDelayMs: 5000 }), 200);
    assert.strictEqual(computeRetryDelayMs(0, 2, { baseDelayMs: 100, maxDelayMs: 5000 }), 400);
    assert.strictEqual(computeRetryDelayMs(2000, 0, { baseDelayMs: 100, maxDelayMs: 5000 }), 2000);
    assert.strictEqual(computeRetryDelayMs(0, 10, { baseDelayMs: 100, maxDelayMs: 5000 }), 5000);
    assert.strictEqual(computeRetryDelayMs(9000, 1, { baseDelayMs: 100, maxDelayMs: 5000 }), 5000);
  });

  await test("Retry-After parses seconds and HTTP dates", async () => {
    assert.strictEqual(extractRetryAfterMs({ headers: { "retry-after": "2" } }), 2000);
    assert.strictEqual(extractRetryAfterMs({ headers: {} }), 0);
    const future = new Date(Date.now() + 3000).toUTCString();
    const delay = extractRetryAfterMs({ response: { headers: { "retry-after": future } } });
    assert.ok(delay > 0 && delay <= 3000, `unexpected date delay ${delay}`);
  });

  assert.deepStrictEqual(failures, [], failures.join("\n"));
  console.log(`feishu client retry fixtures ok (${checked} cases)`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
