const fs = require("fs");
const path = require("path");
const { randomUUID } = require("node:crypto");
const { normalizeWorkspacePath } = require("../shared/workspace-paths");

const activeOutboxDirs = new Set();
const PENDING_TAG = ".delivery-pending-";

async function pollProactiveOutboxOnce({
  dir,
  feishuAdapter,
  sessionStore,
  explicitChatId = "",
  dryRun = false,
} = {}) {
  const outboxDir = String(dir || "").trim();
  if (!outboxDir) {
    return { scanned: 0, sent: 0, archived: 0, skipped: 0, failed: 0 };
  }
  const lockKey = path.resolve(outboxDir);
  if (activeOutboxDirs.has(lockKey)) {
    return { scanned: 0, sent: 0, archived: 0, skipped: 0, failed: 0 };
  }
  activeOutboxDirs.add(lockKey);

  try {
    let fileNames;
    let needsReview;
    try {
      const names = fs.readdirSync(outboxDir);
      needsReview = names.filter((name) => /\.json\.delivery-pending-[0-9a-f-]{36}$/.test(name)).length;
      fileNames = names
        .filter((name) => name.endsWith(".json"))
        .sort();
    } catch (error) {
      if (error.code === "ENOENT") {
        return { scanned: 0, sent: 0, archived: 0, skipped: 0, failed: 0 };
      }
      throw error;
    }

    const bindings = typeof sessionStore?.listBindings === "function"
      ? sessionStore.listBindings()
      : [];
    const report = { scanned: 0, sent: 0, archived: 0, skipped: 0, failed: 0 };

    for (const fileName of fileNames) {
      report.scanned += 1;
      const fullPath = path.join(outboxDir, fileName);
      let entry;
      let raw;
      try {
        if (!fs.statSync(fullPath).isFile()) {
          continue;
        }
        raw = fs.readFileSync(fullPath, "utf8");
        entry = JSON.parse(raw);
      } catch {
        report.skipped += 1;
        continue;
      }
      if (!entry || typeof entry.text !== "string" || !entry.text.trim()) {
        report.skipped += 1;
        continue;
      }

      const chatId = resolveProactiveChatId({ entry, bindings, explicitChatId });
      if (!chatId) {
        report.skipped += 1;
        continue;
      }

      if (dryRun) {
        report.skipped += 1;
        continue;
      }
      // Claim on the same filesystem before the first external side effect.
      // An unknown delivery must never re-enter the send queue after restart.
      const pendingPath = fullPath + PENDING_TAG + randomUUID();
      try {
        fs.renameSync(fullPath, pendingPath);
      } catch (error) {
        if (error.code === "ENOENT") report.skipped += 1; // another worker claimed it
        else report.failed += 1;
        continue;
      }
      try {
        if (fs.readFileSync(pendingPath, "utf8") !== raw) throw Error("Queue entry changed before claim");
        await feishuAdapter.sendResourceMessage({
          chatId,
          replyToMessageId: "",
          replyInThread: false,
          msgType: "text",
          content: JSON.stringify({ text: entry.text }),
        });
        report.sent += 1;
        archiveProactiveEntry(pendingPath, fileName);
        report.archived += 1;
      } catch {
        // Could be accepted remotely (or merely sent but not archived).
        // Keep original bytes for operator reconciliation, not a blind retry.
        needsReview += 1;
        report.failed += 1;
      }
    }

    if (needsReview) report.needsReview = needsReview;
    return report;
  } finally {
    activeOutboxDirs.delete(lockKey);
  }
}

function resolveProactiveChatId({ entry, bindings, explicitChatId = "" }) {
  const configuredChatId = String(explicitChatId || "").trim();
  if (configuredChatId) {
    return configuredChatId;
  }

  const normalizedBindings = (Array.isArray(bindings) ? bindings : [])
    .map((binding) => ({
      chatId: String(binding?.chatId || "").trim(),
      workspaceRoot: normalizeWorkspacePath(binding?.activeWorkspaceRoot),
    }))
    .filter((binding) => binding.chatId);
  const requestedWorkspace = normalizeWorkspacePath(entry?.workspace_root || entry?.workspaceRoot);
  if (requestedWorkspace) {
    const match = normalizedBindings.find(
      (binding) => binding.workspaceRoot === requestedWorkspace
    );
    if (match) {
      return match.chatId;
    }
  }

  const uniqueChatIds = [...new Set(normalizedBindings.map((binding) => binding.chatId))];
  return uniqueChatIds.length === 1 ? uniqueChatIds[0] : "";
}

function archiveProactiveEntry(fullPath, originalName = path.basename(fullPath)) {
  const archiveDir = path.join(path.dirname(fullPath), "archive");
  fs.mkdirSync(archiveDir, { recursive: true });
  let target = path.join(archiveDir, path.basename(originalName));
  // link is atomic no-replace even if two workers archive the same basename.
  try {
    fs.linkSync(fullPath, target);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const parsed = path.parse(path.basename(originalName));
    target = path.join(archiveDir, `${parsed.name}-${randomUUID()}${parsed.ext}`);
    fs.linkSync(fullPath, target);
  }
  fs.unlinkSync(fullPath);
  return target;
}

module.exports = {
  archiveProactiveEntry,
  pollProactiveOutboxOnce,
  resolveProactiveChatId,
};
