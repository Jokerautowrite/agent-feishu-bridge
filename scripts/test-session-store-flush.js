#!/usr/bin/env node

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { SessionStore } = require("../src/infra/storage/session-store");

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-session-flush-"));
const failures = [];
let checked = 0;

function file(name) {
  return path.join(fixture, `${name}.json`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function countSaves(store) {
  const original = store.save.bind(store);
  const counter = { count: 0 };
  store.save = () => {
    counter.count += 1;
    return original();
  };
  return counter;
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
  await test("scheduleSave coalesces a burst into one write", async () => {
    const store = new SessionStore({ filePath: file("coalesce") });
    const counter = countSaves(store);
    store.scheduleSave(20);
    store.scheduleSave(20);
    store.scheduleSave(20);
    assert.strictEqual(store.hasPendingSave(), true);
    await sleep(70);
    assert.strictEqual(counter.count, 1);
    assert.strictEqual(store.hasPendingSave(), false);
  });

  await test("deferred save persists the latest state once", async () => {
    const store = new SessionStore({ filePath: file("deferred") });
    store.state.chatTypesByChatId = { ...store.state.chatTypesByChatId, oc_deferred: "p2p" };
    store.scheduleSave(10);
    assert.strictEqual(store.hasPendingSave(), true);
    await sleep(50);
    const persisted = JSON.parse(fs.readFileSync(file("deferred"), "utf8"));
    assert.strictEqual(persisted.chatTypesByChatId.oc_deferred, "p2p");
    assert.strictEqual(store.hasPendingSave(), false);
  });

  await test("flushSync writes pending data immediately and clears the timer", async () => {
    const filePath = file("flush");
    const store = new SessionStore({ filePath });
    const counter = countSaves(store);
    store.state.chatTypesByChatId = { ...store.state.chatTypesByChatId, oc_now: "group" };
    store.scheduleSave(5000);
    store.flushSync();
    assert.strictEqual(store.hasPendingSave(), false);
    assert.strictEqual(counter.count, 1);
    const persisted = JSON.parse(fs.readFileSync(filePath, "utf8"));
    assert.strictEqual(persisted.chatTypesByChatId.oc_now, "group");
    store.flushSync();
    assert.strictEqual(counter.count, 1, "clean flush must not rewrite");
  });

  await test("flushSync is a no-op on a freshly loaded clean store", async () => {
    const store = new SessionStore({ filePath: file("clean") });
    const counter = countSaves(store);
    store.flushSync();
    assert.strictEqual(counter.count, 0);
  });

  await test("flushSync keeps external-change conflict detection", async () => {
    const filePath = file("conflict");
    fs.writeFileSync(filePath, JSON.stringify({ bindings: {} }));
    const writer = new SessionStore({ filePath });
    const stale = new SessionStore({ filePath });
    writer.setGroupAdmins({ first: [] });

    stale.state.chatTypesByChatId = { oc_stale: "p2p" };
    stale.scheduleSave(5000);
    assert.throws(() => stale.flushSync(), { code: "SESSION_STORE_CONFLICT" });
    assert.deepStrictEqual(
      JSON.parse(fs.readFileSync(filePath, "utf8")).groupAdmins,
      { first: [] }
    );
  });

  await test("deferred failures are retained without clobbering the file", async () => {
    const filePath = file("deferred-failure");
    const original = JSON.stringify({ bindings: {} });
    fs.writeFileSync(filePath, original);
    const store = new SessionStore({ filePath });
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === filePath) {
        throw Object.assign(new Error("synthetic deferred rename failure"), { code: "EIO" });
      }
      return rename(from, to);
    };
    try {
      store.state.chatTypesByChatId = { oc_lost: "p2p" };
      store.scheduleSave(10);
      await sleep(50);
      assert.ok(store.lastScheduledSaveError, "deferred error should be recorded");
      assert.strictEqual(fs.readFileSync(filePath, "utf8"), original);
    } finally {
      fs.renameSync = rename;
    }
  });

  assert.deepStrictEqual(failures, [], failures.join("\n"));
  console.log(`session store flush fixtures ok (${checked} cases; synthetic files retained)`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
