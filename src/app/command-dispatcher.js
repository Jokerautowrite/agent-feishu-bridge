const { normalizeWorkspacePath } = require("../shared/workspace-paths");
const { handleGoalCommand } = require("./goal-command");
const { exportMarkdownToFeishuDocx } = require("../infra/feishu/docx-export");
const { queueWorkspaceThreadOperation } = require("../domain/thread/thread-service");
const {
  PANEL_ACTION_CONFIG,
  THREAD_ACTION_CONFIG,
  WORKSPACE_ACTION_CONFIG,
} = require("./card-action-config");

const TEXT_COMMAND_HANDLER_METHODS = {
  stop: "handleStopCommand",
  bind: "handleBindCommand",
  where: "handleWhereCommand",
  inspect_message: "handleMessageCommand",
  help: "handleHelpCommand",
  unknown_command: "handleUnknownCommand",
  workspace: "handleWorkspacesCommand",
  switch: "handleSwitchCommand",
  remove: "handleRemoveCommand",
  send: "handleSendCommand",
  new: "handleNewCommand",
  model: "handleModelCommand",
  effort: "handleEffortCommand",
  profile: "handleProfileCommand",
  approve: "handleApprovalCommand",
  reject: "handleApprovalCommand",
};

const CARD_ACTION_KIND_METHODS = {
  panel: "handlePanelCardAction",
  thread: "handleThreadCardAction",
  workspace: "handleWorkspaceCardAction",
  form: "handleFormCardAction",
};

const PANEL_CARD_ACTIONS = {
  open_threads: {
    feedback: PANEL_ACTION_CONFIG.open_threads.feedback,
    run: (runtime, normalized) => runtime.showThreadPicker(normalized, {
      replyToMessageId: normalized.messageId,
      updateMessageId: normalized.messageId,
    }),
  },
  new_thread: {
    feedback: PANEL_ACTION_CONFIG.new_thread.feedback,
    startImmediately: true,
    run: (runtime, normalized) => runtime.handleNewCommand(normalized),
  },
  show_messages: {
    feedback: PANEL_ACTION_CONFIG.show_messages.feedback,
    run: (runtime, normalized) => runtime.handleMessageCommand(normalized),
  },
  stop: {
    feedback: PANEL_ACTION_CONFIG.stop.feedback,
    run: (runtime, normalized, action) => runtime.handleStopCommand({
      ...normalized,
      threadId: action.threadId || normalized.threadId || "",
      requestId: action.requestId || normalized.requestId || "",
    }),
  },
  status: {
    feedback: PANEL_ACTION_CONFIG.status.feedback,
    run: (runtime, normalized) => runtime.showStatusPanel(normalized, {
      replyToMessageId: normalized.messageId,
      updateMessageId: normalized.messageId,
    }),
  },
  set_model: buildPanelSelectAction(PANEL_ACTION_CONFIG.set_model),
  set_effort: buildPanelSelectAction(PANEL_ACTION_CONFIG.set_effort),
  quick_command: {
    feedback: PANEL_ACTION_CONFIG.quick_command.feedback,
    validate: (_runtime, _normalized, action) => {
      if (!action.selectedValue) {
        return { text: PANEL_ACTION_CONFIG.quick_command.missingValueText, kind: "error" };
      }
      return null;
    },
    run: (runtime, normalized, action) => (
      runQuickCommandFromCard(runtime, normalized, action.selectedValue)
    ),
  },
  export_docx: {
    feedback: PANEL_ACTION_CONFIG.export_docx.feedback,
    run: async (runtime, normalized, action) => {
      const exportKey = String(action?.requestId || "").trim();
      const cached = exportKey && runtime.completedAnswersByExportKey?.get(exportKey);
      if (!cached?.markdown) {
        return { text: "该回复的导出缓存已过期或不存在（服务重启后会清空缓存），请重新生成后再导出。", kind: "info" };
      }
      try {
        const senderId = typeof normalized.senderId === "string" ? normalized.senderId.trim() : "";
        const result = await exportMarkdownToFeishuDocx(runtime.requireFeishuAdapter(), {
          title: cached.title || "AI 回复文档",
          markdown: cached.markdown,
          chatId: normalized.chatId || cached.chatId || "",
          openId: normalized.senderOpenId || normalized.openId || (senderId.startsWith("ou_") ? senderId : ""),
        });
        return {
          text: `📄 已导出到飞书云文档：\n[${result.title}](${result.url})（共 ${result.blockCount} 个内容块）`,
          kind: "info",
        };
      } catch (error) {
        return { text: `导出飞书云文档失败：${error?.message || String(error)}`, kind: "error" };
      }
    },
  },
  retry_last: {
    feedback: PANEL_ACTION_CONFIG.retry_last.feedback,
    startImmediately: true,
    run: async (runtime, normalized, action) => {
      const threadId = String(action?.threadId || "").trim()
        || runtime.getCurrentThreadContext?.(normalized)?.threadId
        || "";
      const last = threadId && runtime.lastUserPromptByThreadId?.get(threadId);
      if (!last?.text) {
        return { text: "未找到可重试的上一条消息（服务重启后会清空缓存）。", kind: "info" };
      }
      const chatId = normalized.chatId || last.chatId || "";
      const chatType = normalized.chatType || runtime.resolveChatType?.(chatId) || "";
      const isGroup = chatType === "group";
      const isGroupAdmin = isGroup && (
        Boolean(runtime.groupAdmins?.isAdmin?.(chatId, normalized.senderId))
        || (Array.isArray(runtime.config?.adminOpenIds) && runtime.config.adminOpenIds.includes(normalized.senderId))
        || (Array.isArray(runtime.config?.superAdminOpenIds) && runtime.config.superAdminOpenIds.includes(normalized.senderId))
      );
      const retryNormalized = {
        ...normalized,
        chatId,
        chatType,
        isGroupAdmin,
        text: last.text,
        command: "message",
        attachments: [],
        fromCard: true,
      };
      const bindingKey = runtime.bindingKeyByThreadId?.get(threadId)
        || runtime.getBindingContext?.(retryNormalized)?.bindingKey
        || "";
      const workspaceRoot = runtime.resolveWorkspaceRootForThread?.(threadId)
        || runtime.getBindingContext?.(retryNormalized)?.workspaceRoot
        || "";
      if (!bindingKey || !workspaceRoot) {
        return { text: "当前会话还未绑定项目，无法重试。", kind: "error" };
      }
      return queueWorkspaceThreadOperation(runtime, bindingKey, workspaceRoot, async () => {
        if (runtime.activeTurnIdByThreadId?.has(threadId) || runtime.settlingTurnByThreadId?.has(threadId)) {
          return { text: "当前线程还有任务在运行，请先等待完成或点击停止后再重试。", kind: "info" };
        }
        runtime.setPendingBindingContext?.(bindingKey, retryNormalized);
        runtime.setPendingThreadContext?.(threadId, retryNormalized);
        await runtime.ensureThreadAndSendMessage({
          bindingKey,
          workspaceRoot,
          normalized: retryNormalized,
          threadId,
        });
      });
    },
  },
};

const FORM_CARD_ACTIONS = {
  bind_project: {
    feedback: "正在绑定项目...",
    run: (runtime, normalized, action) => runtime.bindWorkspaceFromForm(
      normalized,
      action?.formValue?.project_name || ""
    ),
  },
};

const THREAD_CARD_ACTIONS = {
  switch: {
    feedback: THREAD_ACTION_CONFIG.switch.feedback,
    startImmediately: true,
    run: (runtime, normalized, action) => (
      runtime.switchThreadById(normalized, action.threadId, { replyToMessageId: normalized.messageId })
    ),
  },
  messages: {
    feedback: THREAD_ACTION_CONFIG.messages.feedback,
    validate: (runtime, normalized, action) => {
      const { threadId: currentThreadId } = runtime.getCurrentThreadContext(normalized);
      if (!currentThreadId || currentThreadId !== action.threadId) {
        return { text: THREAD_ACTION_CONFIG.messages.notCurrentText, kind: "error" };
      }
      return null;
    },
    run: (runtime, normalized) => runtime.handleMessageCommand(normalized),
  },
};

const WORKSPACE_CARD_ACTIONS = {
  status: {
    feedback: WORKSPACE_ACTION_CONFIG.status.feedback,
    run: (runtime, normalized) => runtime.showStatusPanel(normalized, {
      replyToMessageId: normalized.messageId,
      updateMessageId: normalized.messageId,
    }),
  },
  remove: {
    feedback: WORKSPACE_ACTION_CONFIG.remove.feedback,
    run: (runtime, normalized, action) => (
      runtime.removeWorkspaceByPath(normalized, action.workspaceRoot, { replyToMessageId: normalized.messageId })
    ),
  },
  switch: {
    feedback: WORKSPACE_ACTION_CONFIG.switch.feedback,
    validate: (runtime, normalized, action) => {
      const { workspaceRoot: currentWorkspaceRoot } = runtime.getBindingContext(normalized);
      const targetWorkspaceRoot = normalizeWorkspacePath(action.workspaceRoot);
      if (currentWorkspaceRoot && targetWorkspaceRoot && currentWorkspaceRoot === targetWorkspaceRoot) {
        return { text: WORKSPACE_ACTION_CONFIG.switch.alreadyCurrentText, kind: "info" };
      }
      return null;
    },
    run: (runtime, normalized, action) => (
      runtime.switchWorkspaceByPath(normalized, action.workspaceRoot, { replyToMessageId: normalized.messageId })
    ),
  },
};

async function dispatchTextCommand(runtime, normalized) {
  if (normalized.command === "goal") {
    await handleGoalCommand(runtime, normalized);
    return true;
  }
  const handlerMethod = TEXT_COMMAND_HANDLER_METHODS[normalized.command];
  if (!handlerMethod || typeof runtime[handlerMethod] !== "function") {
    return false;
  }

  await runtime[handlerMethod](normalized);
  return true;
}

function dispatchCardAction(runtime, action, normalized) {
  const handlerMethod = CARD_ACTION_KIND_METHODS[action.kind];
  if (!handlerMethod || typeof runtime[handlerMethod] !== "function") {
    return null;
  }
  return runtime[handlerMethod](action, normalized);
}

function handlePanelCardAction(runtime, action, normalized) {
  return executeMappedCardAction(runtime, normalized, action, PANEL_CARD_ACTIONS);
}

function handleThreadCardAction(runtime, action, normalized) {
  return executeMappedCardAction(runtime, normalized, action, THREAD_CARD_ACTIONS);
}

function handleWorkspaceCardAction(runtime, action, normalized) {
  return executeMappedCardAction(runtime, normalized, action, WORKSPACE_CARD_ACTIONS);
}

function handleFormCardAction(runtime, action, normalized) {
  return executeMappedCardAction(runtime, normalized, action, FORM_CARD_ACTIONS);
}

function executeMappedCardAction(runtime, normalized, action, actionMap) {
  const handler = actionMap[action.action];
  if (!handler) {
    return null;
  }

  const validation = typeof handler.validate === "function"
    ? handler.validate(runtime, normalized, action)
    : null;
  if (validation?.text) {
    runtime.runCardActionTask(runtime.sendCardActionFeedbackByContext(
      normalized,
      validation.text,
      validation.kind || "error"
    ));
    return runtime.buildCardResponse({});
  }

  return runtime.queueCardActionWithFeedback(
    normalized,
    handler.feedback,
    async () => {
      const result = await handler.run(runtime, normalized, action);
      if (result && typeof result === "object" && typeof result.text === "string" && result.text.trim()) {
        await runtime.sendCardActionFeedbackByContext?.(
          normalized,
          result.text,
          result.kind || "info"
        );
      }
      return result;
    },
    { startImmediately: handler.startImmediately === true }
  );
}

async function runCodexCommandFromCard(runtime, normalized, command, value) {
  const normalizedValue = String(value || "").trim();
  if (!normalizedValue) {
    return;
  }
  const synthetic = {
    ...normalized,
    // 用 /前缀（与当前后端一致；parseCommand 也兼容 /codex）
    text: `/${command} ${normalizedValue}`,
    command,
    fromCard: true,
    updateMessageId: normalized.messageId || "",
  };
  if (command === "model") {
    await runtime.handleModelCommand(synthetic);
    return;
  }
  if (command === "effort") {
    await runtime.handleEffortCommand(synthetic);
  }
}

function buildPanelSelectAction({ command, feedback, missingValueText }) {
  return {
    feedback,
    validate: (_runtime, _normalized, action) => {
      if (!action.selectedValue) {
        console.warn(`[codex-im] panel ${command} missing selectedValue`, {
          actionKind: action.kind,
          actionName: action.action,
          selectedValue: action.selectedValue || "",
        });
        return { text: missingValueText, kind: "error" };
      }
      return null;
    },
    run: (runtime, normalized, action) => runCodexCommandFromCard(
      runtime,
      normalized,
      command,
      action.selectedValue
    ),
  };
}

function runQuickCommandFromCard(runtime, normalized, selectedValue) {
  const value = String(selectedValue || "").trim();
  if (!value) {
    return;
  }
  if (value === "/help") {
    return runtime.handleHelpCommand(normalized);
  }
  if (value === "/switch_project") {
    return runtime.sendWelcomeCard(normalized, {
      replyToMessageId: normalized.messageId,
      updateMessageId: normalized.messageId,
    });
  }
  if (value === "/clear") {
    return runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "当前智能体暂不支持一键清空上下文，建议新建线程继续。",
    });
  }
  return runtime.sendInfoCardMessage({
    chatId: normalized.chatId,
    replyToMessageId: normalized.messageId,
    text: `暂未支持快捷指令：${value}`,
  });
}

module.exports = {
  dispatchTextCommand,
  dispatchCardAction,
  handleFormCardAction,
  handlePanelCardAction,
  handleThreadCardAction,
  handleWorkspaceCardAction,
};
