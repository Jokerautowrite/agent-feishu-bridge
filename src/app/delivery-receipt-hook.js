const crypto = require("crypto");
const fs = require("fs");
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch {
  DatabaseSync = null;
}

const NAMESPACE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_TRACKED_RUN_IDS = 2048;

const GENERATION_ALLOWED = {
  pending: new Set(["pending", "succeeded", "failed", "skipped"]),
  succeeded: new Set(["succeeded"]),
  failed: new Set(["failed"]),
  skipped: new Set(["skipped"]),
};
const DELIVERY_ALLOWED = {
  pending: new Set(["pending", "sent", "failed", "suppressed", "unknown"]),
  unknown: new Set(["unknown", "sent", "failed", "suppressed"]),
  sent: new Set(["sent"]),
  failed: new Set(["failed"]),
  suppressed: new Set(["suppressed"]),
};

function utcNowIsoMicro() {
  return new Date().toISOString().replace("Z", "000Z");
}

function addBounded(set, value, maxSize = MAX_TRACKED_RUN_IDS) {
  set.add(value);
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (!oldest) {
      break;
    }
    set.delete(oldest);
  }
}

class DeliveryReceiptHook {
  constructor({ cliPath = "", ledgerPath = "", namespace = "", exec } = {}) {
    this.cliPath = String(cliPath || "").trim();
    this.ledgerPath = String(ledgerPath || "").trim();
    this.namespace = this.ledgerPath || namespace ? normalizeNamespace(namespace) : "";
    this.hasCustomExec = typeof exec === "function";
    this.exec = this.hasCustomExec ? exec : execFileAsync;
    this.completedRunIds = new Set();
    this.startedRunIds = new Set();
    this._db = null;
    this._stmts = null;
    this._dbOpenFailed = false;
  }

  get enabled() {
    return Boolean(this.ledgerPath && (this.cliPath || (!this.hasCustomExec && DatabaseSync)));
  }

  get useNativeSqlite() {
    return !this.hasCustomExec && Boolean(DatabaseSync && this.ledgerPath);
  }

  _ensureSqlite() {
    if (!this.useNativeSqlite) {
      return null;
    }
    if (this._db) {
      return this._db;
    }
    if (this._dbOpenFailed || !fs.existsSync(this.ledgerPath)) {
      return null;
    }
    try {
      const db = new DatabaseSync(this.ledgerPath);
      db.exec("PRAGMA busy_timeout = 10000;");
      db.exec("PRAGMA foreign_keys = ON;");
      db.exec("PRAGMA synchronous = FULL;");
      this._stmts = {
        hasSent: db.prepare(
          "SELECT 1 FROM delivery_events WHERE delivery_id = ? AND delivery_status = 'sent' LIMIT 1"
        ),
        priorFingerprint: db.prepare(
          "SELECT fingerprint FROM delivery_events WHERE delivery_id = ? ORDER BY seq LIMIT 1"
        ),
        insertInitial: db.prepare(`
          INSERT INTO delivery_events(
            event_kind, event_id, message_id, run_id, delivery_id, fingerprint,
            generation_status, delivery_status, receipt, created_at, updated_at
          ) VALUES ('initial', ?, ?, ?, ?, ?, 'pending', 'pending', '', ?, ?)
        `),
        latestForRun: db.prepare(
          "SELECT * FROM delivery_events WHERE run_id = ? ORDER BY seq DESC LIMIT 1"
        ),
        insertTransition: db.prepare(`
          INSERT INTO delivery_events(
            event_kind, event_id, message_id, run_id, delivery_id, fingerprint,
            generation_status, delivery_status, receipt, created_at, updated_at
          ) VALUES ('transition', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `),
      };
      this._db = db;
      return db;
    } catch (error) {
      this._dbOpenFailed = true;
      console.warn(`[codex-im] delivery ledger native sqlite unavailable, falling back to cli: ${compactError(error)}`);
      return null;
    }
  }

  close() {
    if (this._db) {
      try {
        this._db.close();
      } catch {}
      this._db = null;
      this._stmts = null;
    }
  }

  async claimInbound(data) {
    if (!this.enabled) {
      return { duplicate: false };
    }
    const rawMessageId = String(data?.message?.message_id || "").trim();
    if (!rawMessageId) {
      return { duplicate: false };
    }

    const ids = buildReceiptIds(rawMessageId, this.namespace);
    const rawEventId = String(data?.header?.event_id || data?.event_id || "").trim();
    const chatId = String(data?.message?.chat_id || "").trim();
    const eventId = rawEventId ? `${this.namespace}-evt-${sha256(rawEventId).slice(0, 48)}` : null;
    const fingerprint = sha256(`${this.namespace}-feishu-private-reply:${chatId}:${rawMessageId}`);

    const db = this._ensureSqlite();
    if (db) {
      let inTx = false;
      try {
        db.exec("BEGIN IMMEDIATE;");
        inTx = true;
        if (this._stmts.hasSent.get(ids.deliveryId)) {
          db.exec("ROLLBACK;");
          return { duplicate: true };
        }
        const prior = this._stmts.priorFingerprint.get(ids.deliveryId);
        if (prior && prior.fingerprint !== fingerprint) {
          db.exec("ROLLBACK;");
          return { duplicate: true };
        }
        const now = utcNowIsoMicro();
        this._stmts.insertInitial.run(
          eventId,
          ids.messageId,
          ids.runId,
          ids.deliveryId,
          fingerprint,
          now,
          now
        );
        db.exec("COMMIT;");
        return { duplicate: false };
      } catch (error) {
        if (inTx) {
          try { db.exec("ROLLBACK;"); } catch {}
        }
        const detail = String(error?.message || error || "");
        if (/UNIQUE constraint|CONSTRAINT|append-only/i.test(detail)) {
          return { duplicate: true };
        }
        console.warn(`[codex-im] delivery ledger inbound sqlite hook nonfatal: ${compactError(error)}`);
        return { duplicate: false };
      }
    }

    if (!this.cliPath) {
      return { duplicate: false };
    }
    const args = [
      "--path", this.ledgerPath,
      "append",
      "--message-id", ids.messageId,
      "--run-id", ids.runId,
      "--delivery-id", ids.deliveryId,
      "--fingerprint", fingerprint,
    ];
    if (eventId) {
      args.push("--event-id", eventId);
    }

    try {
      await this.exec(this.cliPath, args, { timeout: 5000, maxBuffer: 64 * 1024 });
      return { duplicate: false };
    } catch (error) {
      const detail = `${error?.stderr || ""}\n${error?.message || ""}`;
      if (/duplicate or invalid delivery metadata|already has a sent receipt/i.test(detail)) {
        return { duplicate: true };
      }
      console.warn(`[codex-im] delivery ledger inbound hook nonfatal: ${compactError(error)}`);
      return { duplicate: false };
    }
  }

  markTurnStarted(inboundMessageId = "") {
    if (!this.enabled || !inboundMessageId) {
      return false;
    }
    const runId = buildReceiptIds(inboundMessageId, this.namespace).runId;
    addBounded(this.startedRunIds, runId);
    return true;
  }

  hasTurnStarted(inboundMessageId = "") {
    if (!this.enabled || !inboundMessageId) {
      return false;
    }
    return this.startedRunIds.has(buildReceiptIds(inboundMessageId, this.namespace).runId);
  }

  _transitionSqlite({ runId, generationStatus, deliveryStatus, receipt }) {
    const db = this._ensureSqlite();
    if (!db) {
      return null;
    }
    let inTx = false;
    try {
      db.exec("BEGIN IMMEDIATE;");
      inTx = true;
      const previous = this._stmts.latestForRun.get(runId);
      if (!previous) {
        db.exec("ROLLBACK;");
        return false;
      }
      const nextGen = generationStatus || previous.generation_status;
      const nextDel = deliveryStatus || previous.delivery_status;
      const nextReceipt = receipt === undefined || receipt === null ? previous.receipt : receipt;
      if (!GENERATION_ALLOWED[previous.generation_status]?.has(nextGen)) {
        db.exec("ROLLBACK;");
        return false;
      }
      if (!DELIVERY_ALLOWED[previous.delivery_status]?.has(nextDel)) {
        db.exec("ROLLBACK;");
        return false;
      }
      if (nextDel === "sent" && nextGen !== "succeeded") {
        db.exec("ROLLBACK;");
        return false;
      }
      this._stmts.insertTransition.run(
        previous.event_id,
        previous.message_id,
        previous.run_id,
        previous.delivery_id,
        previous.fingerprint,
        nextGen,
        nextDel,
        nextReceipt,
        previous.created_at,
        utcNowIsoMicro()
      );
      db.exec("COMMIT;");
      return true;
    } catch (error) {
      if (inTx) {
        try { db.exec("ROLLBACK;"); } catch {}
      }
      console.warn(`[codex-im] delivery ledger sqlite transition nonfatal: ${compactError(error)}`);
      return false;
    }
  }

  async recordOutboundCompletion({ inboundMessageId = "", providerReceipt = "" } = {}) {
    if (!this.enabled || !inboundMessageId || !providerReceipt) {
      return false;
    }
    const ids = buildReceiptIds(inboundMessageId, this.namespace);
    if (this.completedRunIds.has(ids.runId)) {
      return true;
    }
    const receipt = `feishu-reply-${sha256(String(providerReceipt)).slice(0, 48)}`;
    const sqliteResult = this._transitionSqlite({
      runId: ids.runId,
      generationStatus: "succeeded",
      deliveryStatus: "sent",
      receipt,
    });
    if (sqliteResult !== null) {
      if (sqliteResult) {
        addBounded(this.completedRunIds, ids.runId);
      }
      return sqliteResult;
    }
    if (!this.cliPath) {
      return false;
    }
    try {
      await this.exec(this.cliPath, [
        "--path", this.ledgerPath,
        "transition",
        "--run-id", ids.runId,
        "--generation-status", "succeeded",
        "--delivery-status", "sent",
        "--receipt", receipt,
      ], { timeout: 5000, maxBuffer: 64 * 1024 });
      addBounded(this.completedRunIds, ids.runId);
      return true;
    } catch (error) {
      console.warn(`[codex-im] delivery ledger outbound hook nonfatal: ${compactError(error)}`);
      return false;
    }
  }

  async recordOutboundUnknown({ inboundMessageId = "", failureClass = "missing-receipt" } = {}) {
    return this.recordTerminal({
      inboundMessageId, generationStatus: "succeeded", deliveryStatus: "unknown",
      receiptPrefix: "feishu-unconfirmed", detail: failureClass,
    });
  }

  async recordOutboundFailure({ inboundMessageId = "", failureClass = "send" } = {}) {
    return this.recordTerminal({
      inboundMessageId,
      generationStatus: "succeeded",
      deliveryStatus: "failed",
      receiptPrefix: "feishu-error",
      detail: failureClass,
    });
  }

  async recordGenerationFailure({ inboundMessageId = "", failureClass = "generation" } = {}) {
    return this.recordTerminal({
      inboundMessageId,
      generationStatus: "failed",
      deliveryStatus: "failed",
      receiptPrefix: "generation-error",
      detail: failureClass,
    });
  }

  async recordCancelled({ inboundMessageId = "" } = {}) {
    return this.recordTerminal({
      inboundMessageId,
      generationStatus: "skipped",
      deliveryStatus: "suppressed",
      receiptPrefix: "cancelled",
      detail: "user",
    });
  }

  async recordSuppressed({ inboundMessageId = "", reason = "no-turn" } = {}) {
    return this.recordTerminal({
      inboundMessageId,
      generationStatus: "skipped",
      deliveryStatus: "suppressed",
      receiptPrefix: "suppressed",
      detail: reason,
    });
  }

  async recordTerminal({
    inboundMessageId,
    generationStatus,
    deliveryStatus,
    receiptPrefix,
    detail,
  }) {
    if (!this.enabled || !inboundMessageId) {
      return false;
    }
    const ids = buildReceiptIds(inboundMessageId, this.namespace);
    const receipt = `${receiptPrefix}-${sanitizeReceiptPart(detail)}`;
    const sqliteResult = this._transitionSqlite({
      runId: ids.runId,
      generationStatus,
      deliveryStatus,
      receipt,
    });
    if (sqliteResult !== null) {
      return sqliteResult;
    }
    if (!this.cliPath) {
      return false;
    }
    try {
      await this.exec(this.cliPath, [
        "--path", this.ledgerPath,
        "transition",
        "--run-id", ids.runId,
        "--generation-status", generationStatus,
        "--delivery-status", deliveryStatus,
        "--receipt", receipt,
      ], { timeout: 5000, maxBuffer: 64 * 1024 });
      return true;
    } catch (error) {
      console.warn(`[codex-im] delivery ledger terminal hook nonfatal: ${compactError(error)}`);
      return false;
    }
  }
}

function normalizeNamespace(value) {
  if (typeof value !== "string" || !NAMESPACE_PATTERN.test(value)) {
    throw new Error("An explicit lowercase delivery ledger namespace is required for each bridge");
  }
  return value;
}

function buildReceiptIds(rawMessageId, namespace) {
  const digest = sha256(rawMessageId);
  const prefix = normalizeNamespace(namespace);
  return {
    messageId: `${prefix}-msg-${digest.slice(0, 48)}`,
    runId: `${prefix}-run-${digest.slice(0, 48)}`,
    deliveryId: `${prefix}-reply-${digest.slice(0, 48)}`,
  };
}

function sha256(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex");
}

function compactError(error) {
  return String(error?.stderr || error?.message || error || "unknown error")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

function sanitizeReceiptPart(value) {
  return String(value || "unknown")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "unknown";
}

module.exports = { DeliveryReceiptHook, buildReceiptIds, normalizeNamespace };
