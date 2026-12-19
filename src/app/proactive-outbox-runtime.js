const fs = require("fs");
const path = require("path");
const { normalizeWorkspacePath } = require("../shared/workspace-paths");

const activeOutboxDirs = new Set();
const sentOutboxFiles = new Set();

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
    try {
      fileNames = fs.readdirSync(outboxDir)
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
      try {
        if (!fs.statSync(fullPath).isFile()) {
          continue;
        }
        entry = JSON.parse(fs.readFileSync(fullPath, "utf8"));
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

      if (!dryRun && !sentOutboxFiles.has(fullPath)) {
        try {
          await feishuAdapter.sendResourceMessage({
            chatId,
            replyToMessageId: "",
            replyInThread: false,
            msgType: "text",
            content: JSON.stringify({ text: entry.text }),
          });
          sentOutboxFiles.add(fullPath);
          report.sent += 1;
        } catch {
          report.failed += 1;
          continue;
        }
      }

      try {
        archiveProactiveEntry(fullPath);
        sentOutboxFiles.delete(fullPath);
        report.archived += 1;
      } catch {
        report.failed += 1;
      }
    }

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

function archiveProactiveEntry(fullPath) {
  const archiveDir = path.join(path.dirname(fullPath), "archive");
  fs.mkdirSync(archiveDir, { recursive: true });
  const target = path.join(archiveDir, path.basename(fullPath));
  if (!fs.existsSync(target)) {
    fs.renameSync(fullPath, target);
    return target;
  }
  const parsed = path.parse(path.basename(fullPath));
  const archivedAt = new Date().toISOString().replace(/[:.]/g, "-");
  const nextTarget = path.join(archiveDir, `${parsed.name}-${archivedAt}${parsed.ext}`);
  fs.renameSync(fullPath, nextTarget);
  return nextTarget;
}

module.exports = {
  archiveProactiveEntry,
  pollProactiveOutboxOnce,
  resolveProactiveChatId,
};
