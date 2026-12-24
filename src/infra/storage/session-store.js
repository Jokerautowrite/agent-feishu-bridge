const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { normalizeModelCatalog } = require("../../shared/model-catalog");

class SessionStore {
  constructor({ filePath }) {
    this.filePath = filePath;
    this.state = createEmptyState();
    this.pendingSaveTimer = null;
    this.lastScheduledSaveError = null;
    this.ensureParentDirectory();
    this.load();
  }

  ensureParentDirectory() {
    const parentDirectory = path.dirname(this.filePath);
    fs.mkdirSync(parentDirectory, { recursive: true });
  }

  load() {
    const raw = readOptionalStateFile(this.filePath);
    this.persistedRaw = raw;
    this.recoveredFromBackup = false;
    try {
      if (raw !== null) {
        this.state = parseState(raw);
      } else {
        const backup = readOptionalStateFile(`${this.filePath}.backup`);
        this.state = backup === null ? createEmptyState() : parseState(backup);
        this.recoveredFromBackup = backup !== null;

      }
    } catch (error) {
      if (error.code === "SESSION_STORE_UNSUPPORTED_VERSION") throw error;
      const backup = readOptionalStateFile(`${this.filePath}.backup`);
      if (backup === null) throw error;
      this.state = parseState(backup);
      this.recoveredFromBackup = true;
    }
    if (this.recoveredFromBackup) {
      console.warn("[agent-bridge] session store recovered from backup; original evidence will be retained");
    }
    this.committedState = JSON.stringify(this.state);
  }

  save() {
    try {
      // Detect stale instances. A session file must still have a single bridge
      // writer; this check is not a cross-process/distributed lock.
      if (readOptionalStateFile(this.filePath) !== this.persistedRaw) {
        throw stateError("SESSION_STORE_CONFLICT", "Session store changed externally; reload before writing");
      }
      // `this.state` is already a normalized object (parseState ran on load and
      // every mutation keeps the same shape). Re-parsing JSON here used to cost
      // a full deep clone on the hot path with no observable benefit.
      const nextState = this.state;
      const serialized = JSON.stringify(nextState, null, 2);
      if (this.persistedRaw !== null) {
        if (this.recoveredFromBackup) {
          const evidence = `${this.filePath}.corrupt-${randomUUID()}`;
          fs.writeFileSync(evidence, this.persistedRaw, { flag: "wx", mode: 0o600 });
        } else {
          atomicWriteState(`${this.filePath}.backup`, this.persistedRaw);
        }
      }
      atomicWriteState(this.filePath, serialized);
      this.state = nextState;
      this.persistedRaw = serialized;
      this.committedState = JSON.stringify(nextState);
      this.recoveredFromBackup = false;
    } catch (error) {
      this.state = JSON.parse(this.committedState);
      throw error;
    }
  }

  /**
   * Coalesce many hot-path mutations into a single deferred write.
   * Repeated calls replace the pending timer, so a burst of updates flushes
   * once after `delayMs` of quiet. Errors are retained on
   * `lastScheduledSaveError` and surfaced by the next `flushSync()`.
   */
  scheduleSave(delayMs = 200) {
    this.cancelScheduledSave();
    const delay = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 200;
    this.pendingSaveTimer = setTimeout(() => {
      this.pendingSaveTimer = null;
      try {
        this.save();
        this.lastScheduledSaveError = null;
      } catch (error) {
        this.lastScheduledSaveError = error;
        console.warn(
          `[agent-bridge] deferred session save failed: ${error && error.message ? error.message : error}`
        );
      }
    }, delay);
    // A pending debounce must not keep the process alive on its own; callers
    // that care about the final batch call flushSync() during shutdown.
    if (typeof this.pendingSaveTimer.unref === "function") {
      this.pendingSaveTimer.unref();
    }
    return this.pendingSaveTimer;
  }

  cancelScheduledSave() {
    if (this.pendingSaveTimer) {
      clearTimeout(this.pendingSaveTimer);
      this.pendingSaveTimer = null;
    }
  }

  hasPendingSave() {
    return Boolean(this.pendingSaveTimer);
  }

  /**
   * Force any deferred write to disk synchronously. Intended for process
   * shutdown and tests. Reuses save() so external-change conflict detection,
   * the `.backup` copy and atomic rename behaviour are preserved.
   */
  flushSync() {
    const hadPendingSave = Boolean(this.pendingSaveTimer);
    this.cancelScheduledSave();
    if (hadPendingSave || JSON.stringify(this.state) !== this.committedState) {
      this.save();
      this.lastScheduledSaveError = null;
    }
    return this;
  }

  getGroupAdmins() {
    return this.state.groupAdmins || {};
  }

  getChatTypes() {
    return { ...(this.state.chatTypesByChatId || {}) };
  }

  listBindings() {
    return Object.entries(this.state.bindings || {}).map(([bindingKey, binding]) => ({
      bindingKey,
      ...(binding && typeof binding === "object" ? binding : {}),
    }));
  }

  setChatType(chatId, chatType) {
    const normalizedChatId = normalizeValue(chatId);
    const normalizedChatType = normalizeValue(chatType).toLowerCase();
    if (!normalizedChatId || !normalizedChatType) {
      return this.getChatTypes();
    }
    const current = this.state.chatTypesByChatId || {};
    if (current[normalizedChatId] === normalizedChatType) {
      return current;
    }
    this.state.chatTypesByChatId = {
      ...current,
      [normalizedChatId]: normalizedChatType,
    };
    this.save();
    return this.state.chatTypesByChatId;
  }
  // Claude's bridge thread ID is separate from the CLI session ID. Persist
  // both so a bridge restart can resume the real conversation.
  getBackendSession(threadId) {
    const normalizedThreadId = normalizeValue(threadId);
    if (!normalizedThreadId) {
      return { sessionId: "", cwd: "" };
    }
    const raw = this.state.backendSessionByThreadId?.[normalizedThreadId];
    if (typeof raw === "string") {
      return { sessionId: normalizeValue(raw), cwd: "" };
    }
    if (!raw || typeof raw !== "object") {
      return { sessionId: "", cwd: "" };
    }
    return {
      sessionId: normalizeValue(raw.sessionId),
      cwd: normalizeValue(raw.cwd),
    };
  }

  setBackendSession(threadId, { sessionId, cwd } = {}) {
    const normalizedThreadId = normalizeValue(threadId);
    if (!normalizedThreadId) {
      return this.getBackendSession(threadId);
    }

    const nextSession = {
      sessionId: normalizeValue(sessionId),
      cwd: normalizeValue(cwd),
    };
    const current = this.getBackendSession(normalizedThreadId);
    if (current.sessionId === nextSession.sessionId && current.cwd === nextSession.cwd) {
      return current;
    }

    this.state.backendSessionByThreadId = {
      ...(this.state.backendSessionByThreadId || {}),
      [normalizedThreadId]: nextSession,
    };
    this.save();
    return nextSession;
  }

  setGroupAdmins(groupAdmins) {
    this.state.groupAdmins = groupAdmins || {};
    this.save();
  }

  getBinding(bindingKey) {
    return this.state.bindings[bindingKey] || null;
  }

  getActiveWorkspaceRoot(bindingKey) {
    return this.state.bindings[bindingKey]?.activeWorkspaceRoot || "";
  }

  setActiveWorkspaceRoot(bindingKey, workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeValue(workspaceRoot);
    const current = this.getBinding(bindingKey) || { threadIdByWorkspaceRoot: {} };
    const threadIdByWorkspaceRoot = getThreadMap(current);
    if (normalizedWorkspaceRoot && !(normalizedWorkspaceRoot in threadIdByWorkspaceRoot)) {
      threadIdByWorkspaceRoot[normalizedWorkspaceRoot] = "";
    }

    return this.updateBinding(bindingKey, {
      ...current,
      activeWorkspaceRoot: normalizedWorkspaceRoot,
      threadIdByWorkspaceRoot,
    });
  }

  getThreadIdForWorkspace(bindingKey, workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return "";
    }
    return this.state.bindings[bindingKey]?.threadIdByWorkspaceRoot?.[normalizedWorkspaceRoot] || "";
  }

  setThreadIdForWorkspace(bindingKey, workspaceRoot, threadId, extra = {}) {
    const normalizedWorkspaceRoot = normalizeValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return this.getBinding(bindingKey);
    }

    const current = this.getBinding(bindingKey) || {};
    const threadIdByWorkspaceRoot = {
      ...getThreadMap(current),
      [normalizedWorkspaceRoot]: threadId,
    };
    const recentThreadIds = [...new Set([
      normalizeValue(threadId),
      ...this.getRecentThreadIdsForWorkspace(bindingKey, normalizedWorkspaceRoot),
    ].filter(Boolean))].slice(0, 3);

    // Remember the selection on the outgoing thread, including the first switch after migration.
    const outgoing = current.threadIdByWorkspaceRoot?.[normalizedWorkspaceRoot];
    const selected = current.codexParamsByWorkspaceRoot?.[normalizedWorkspaceRoot];
    const params = !selected?.model && this.defaultThreadModel
      ? { model: this.defaultThreadModel, effort: selected?.effort || "" } : selected;
    const snapshot = this.trackThreadModels && outgoing && outgoing !== threadId && params
      ? { paramsByThread: { ...current.paramsByThread, [outgoing]: params } } : {};
    return this.updateBinding(bindingKey, {
      ...current,
      ...extra,
      ...snapshot,
      activeWorkspaceRoot: normalizedWorkspaceRoot,
      threadIdByWorkspaceRoot,
      recentThreadIdsByWorkspaceRoot: {
        ...(current.recentThreadIdsByWorkspaceRoot || {}),
        [normalizedWorkspaceRoot]: recentThreadIds,
      },
    });
  }

  getRecentThreadIdsForWorkspace(bindingKey, workspaceRoot) {
    const root = normalizeValue(workspaceRoot);
    const binding = this.getBinding(bindingKey);
    const saved = binding?.recentThreadIdsByWorkspaceRoot?.[root];
    return [...new Set([
      this.getThreadIdForWorkspace(bindingKey, root),
      ...(Array.isArray(saved) ? saved : []),
    ].map(normalizeValue).filter(Boolean))].slice(0, 3);
  }

  rememberWorkspaceThreads(bindingKey, workspaceRoot, threadIds) {
    const root = normalizeValue(workspaceRoot);
    if (!root) return;
    const current = this.getBinding(bindingKey) || {};
    const recent = [...new Set([
      ...this.getRecentThreadIdsForWorkspace(bindingKey, root),
      ...threadIds.map(normalizeValue).filter(Boolean),
    ])].slice(0, 3);
    if (JSON.stringify(current.recentThreadIdsByWorkspaceRoot?.[root]) === JSON.stringify(recent)) return;
    return this.updateBinding(bindingKey, {
      ...current,
      recentThreadIdsByWorkspaceRoot: {
        ...(current.recentThreadIdsByWorkspaceRoot || {}),
        [root]: recent,
      },
    });
  }

  clearThreadIdForWorkspace(bindingKey, workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return this.getBinding(bindingKey);
    }

    const current = this.getBinding(bindingKey) || {};
    const threadIdByWorkspaceRoot = {
      ...getThreadMap(current),
      [normalizedWorkspaceRoot]: "",
    };

    return this.updateBinding(bindingKey, {
      ...current,
      threadIdByWorkspaceRoot,
    });
  }

  getCodexParamsForWorkspace(bindingKey, workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return { model: "", effort: "" };
    }
    const raw = this.state.bindings[bindingKey]?.codexParamsByWorkspaceRoot?.[normalizedWorkspaceRoot];
    if (!raw || typeof raw !== "object") {
      return { model: "", effort: "" };
    }
    return {
      model: normalizeValue(raw.model),
      effort: normalizeValue(raw.effort),
    };
  }

  setCodexParamsForWorkspace(bindingKey, workspaceRoot, { model, effort }) {
    const normalizedWorkspaceRoot = normalizeValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return this.getBinding(bindingKey);
    }

    const current = this.getBinding(bindingKey) || {};
    const codexParamsByWorkspaceRoot = {
      ...getCodexParamsMap(current),
      [normalizedWorkspaceRoot]: {
        model: normalizeValue(model),
        effort: normalizeValue(effort),
      },
    };

    return this.updateBinding(bindingKey, {
      ...current,
      codexParamsByWorkspaceRoot,
    });
  }

  getApprovalCommandAllowlistForWorkspace(workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return [];
    }
    const allowlist = this.state.approvalCommandAllowlistByWorkspaceRoot?.[normalizedWorkspaceRoot];
    if (!Array.isArray(allowlist)) {
      return [];
    }
    return normalizeCommandAllowlist(allowlist);
  }

  getAvailableModelCatalog() {
    const raw = this.state.availableModelCatalog;
    if (!raw || typeof raw !== "object") {
      return null;
    }
    const models = normalizeModelCatalog(raw.models);
    if (!models.length) {
      return null;
    }
    const updatedAt = normalizeValue(raw.updatedAt);
    return {
      models,
      updatedAt,
    };
  }

  setAvailableModelCatalog(models) {
    const normalizedModels = normalizeModelCatalog(models);
    if (!normalizedModels.length) {
      return null;
    }

    this.state.availableModelCatalog = {
      models: normalizedModels,
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.state.availableModelCatalog;
  }

  rememberApprovalCommandPrefixForWorkspace(workspaceRoot, commandTokens) {
    const normalizedWorkspaceRoot = normalizeValue(workspaceRoot);
    const normalizedTokens = normalizeCommandTokens(commandTokens);
    if (!normalizedWorkspaceRoot || !normalizedTokens.length) {
      return null;
    }

    const currentAllowlist = this.getApprovalCommandAllowlistForWorkspace(normalizedWorkspaceRoot);
    const exists = currentAllowlist.some((prefix) => (
      prefix.length === normalizedTokens.length
      && prefix.every((token, index) => token === normalizedTokens[index])
    ));
    if (exists) {
      return currentAllowlist;
    }

    this.state.approvalCommandAllowlistByWorkspaceRoot = {
      ...(this.state.approvalCommandAllowlistByWorkspaceRoot || {}),
      [normalizedWorkspaceRoot]: [...currentAllowlist, normalizedTokens],
    };
    this.save();
    return this.state.approvalCommandAllowlistByWorkspaceRoot[normalizedWorkspaceRoot];
  }

  removeWorkspace(bindingKey, workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return this.getBinding(bindingKey);
    }

    const current = this.getBinding(bindingKey) || {};
    const threadIdByWorkspaceRoot = getThreadMap(current);
    const codexParamsByWorkspaceRoot = getCodexParamsMap(current);
    const hasWorkspaceEntry = Object.prototype.hasOwnProperty.call(
      threadIdByWorkspaceRoot,
      normalizedWorkspaceRoot
    );
    const activeWorkspaceRoot = normalizeValue(current.activeWorkspaceRoot);
    if (!hasWorkspaceEntry && activeWorkspaceRoot !== normalizedWorkspaceRoot) {
      return current;
    }

    delete threadIdByWorkspaceRoot[normalizedWorkspaceRoot];
    delete codexParamsByWorkspaceRoot[normalizedWorkspaceRoot];
    const recentThreadIdsByWorkspaceRoot = { ...(current.recentThreadIdsByWorkspaceRoot || {}) };
    delete recentThreadIdsByWorkspaceRoot[normalizedWorkspaceRoot];

    const nextActiveWorkspaceRoot = activeWorkspaceRoot === normalizedWorkspaceRoot
      ? (Object.keys(threadIdByWorkspaceRoot).sort((left, right) => left.localeCompare(right))[0] || "")
      : activeWorkspaceRoot;

    return this.updateBinding(bindingKey, {
      ...current,
      activeWorkspaceRoot: nextActiveWorkspaceRoot,
      codexParamsByWorkspaceRoot,
      threadIdByWorkspaceRoot,
      recentThreadIdsByWorkspaceRoot,
    });
  }

  updateBinding(bindingKey, nextBinding) {
    this.state.bindings[bindingKey] = {
      ...nextBinding,
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.state.bindings[bindingKey];
  }

  buildBindingKey({ workspaceId, chatId, threadKey, senderId, messageId }) {
    const normalizedThreadKey = normalizeValue(threadKey);
    const normalizedMessageId = normalizeValue(messageId);
    const hasStableThreadKey = normalizedThreadKey && normalizedThreadKey !== normalizedMessageId;

    if (hasStableThreadKey) {
      return `${normalizeValue(workspaceId)}:${normalizeValue(chatId)}:thread:${normalizedThreadKey}`;
    }
    return this.buildChatBindingKey({ workspaceId, chatId });
  }

  buildChatBindingKey({ workspaceId, chatId }) {
    return `${normalizeValue(workspaceId)}:${normalizeValue(chatId)}:chat`;
  }

  buildLegacySenderBindingKey({ workspaceId, chatId, senderId }) {
    return `${normalizeValue(workspaceId)}:${normalizeValue(chatId)}:sender:${normalizeValue(senderId)}`;
  }

  findLegacySenderBindingKeyForChat({ workspaceId, chatId }) {
    const prefix = `${normalizeValue(workspaceId)}:${normalizeValue(chatId)}:sender:`;
    if (!prefix || prefix.endsWith("::sender:")) {
      return "";
    }

    const entries = Object.entries(this.state.bindings || {})
      .filter(([key, binding]) => key.startsWith(prefix) && normalizeValue(binding?.activeWorkspaceRoot))
      .sort(([, left], [, right]) => normalizeValue(right?.updatedAt).localeCompare(normalizeValue(left?.updatedAt)));

    return entries[0]?.[0] || "";
  }

}

function normalizeValue(value) {
  return typeof value === "string" ? value.trim() : "";
}

function createEmptyState() {
  return {
    schemaVersion: 1,
    bindings: {},
    backendSessionByThreadId: {},
    approvalCommandAllowlistByWorkspaceRoot: {},
    groupAdmins: {},
    chatTypesByChatId: {},
    availableModelCatalog: {
      models: [],
      updatedAt: "",
    },
  };
}

function stateError(code, message) {
  return Object.assign(new Error(message), { code });
}

function readOptionalStateFile(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw stateError("SESSION_STORE_READ_FAILED", "Unable to read session store; existing state was not replaced");
  }
}

function parseState(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw stateError("SESSION_STORE_CORRUPT", "Invalid session JSON; restore a valid backup before continuing");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || !parsed.bindings || typeof parsed.bindings !== "object" || Array.isArray(parsed.bindings)) {
    throw stateError("SESSION_STORE_CORRUPT", "Invalid session state shape; refusing to clear existing bindings");
  }
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== 1) {
    throw stateError("SESSION_STORE_UNSUPPORTED_VERSION", "Unsupported session state version; refusing to downgrade");
  }
  return { ...createEmptyState(), ...parsed, schemaVersion: 1 };
}

function atomicWriteState(filePath, data) {
  const temporaryPath = `${filePath}.tmp-${randomUUID()}`;
  const fd = fs.openSync(temporaryPath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, data, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  // Failed writes retain their private temporary file for manual diagnosis.
  fs.renameSync(temporaryPath, filePath);
  if (process.platform !== "win32") {
    const directory = fs.openSync(path.dirname(filePath), "r");
    try {
      fs.fsyncSync(directory);
    } finally {
      fs.closeSync(directory);
    }
  }
}

function getThreadMap(binding) {
  return { ...(binding?.threadIdByWorkspaceRoot || {}) };
}

function getCodexParamsMap(binding) {
  return { ...(binding?.codexParamsByWorkspaceRoot || {}) };
}

function normalizeCommandTokens(tokens) {
  if (!Array.isArray(tokens)) {
    return [];
  }
  return tokens
    .map((token) => (typeof token === "string" ? token.trim() : ""))
    .filter(Boolean);
}

function normalizeCommandAllowlist(allowlist) {
  if (!Array.isArray(allowlist)) {
    return [];
  }
  return allowlist
    .map((tokens) => normalizeCommandTokens(tokens))
    .filter((tokens) => tokens.length > 0);
}

module.exports = { SessionStore };
