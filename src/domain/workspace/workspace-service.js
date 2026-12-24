const fs = require("fs");
const path = require("path");
const teamGroup = require("../group/team-group");
const {
  isAbsoluteWorkspacePath,
  isWorkspaceAllowed,
  normalizeWorkspacePath,
  pathMatchesWorkspaceRoot,
  resolveRealPathWithinWorkspace,
} = require("../../shared/workspace-paths");
const {
  extractBindPath,
  extractEffortValue,
  extractModelValue,
  extractRemoveWorkspacePath,
  extractSendPath,
} = require("../../shared/command-parsing");
const {
  extractModelCatalogFromListResponse,
  findModelByQuery,
  normalizeText,
  resolveEffectiveModelForEffort,
} = require("../../shared/model-catalog");
const { policyCatalog } = require("../../shared/model-policy");
const {
  classifyLocalAttachment,
  inferFeishuFileType,
} = require("../../shared/media-types");
const codexMessageUtils = require("../../infra/codex/message-utils");
const { formatFailureText } = require("../../shared/error-text");

const MAX_FEISHU_UPLOAD_FILE_BYTES = 30 * 1024 * 1024;
const MAX_FEISHU_UPLOAD_IMAGE_BYTES = 10 * 1024 * 1024;

function probeAudioDurationMs(filePath) {
  return new Promise((resolve) => {
    const { spawn } = require("child_process");
    let settled = false;
    const finish = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    const proc = spawn(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        String(filePath),
      ],
      { stdio: ["ignore", "pipe", "ignore"] }
    );
    let out = "";
    proc.stdout.on("data", (chunk) => {
      out += String(chunk);
    });
    proc.on("error", () => finish(null));
    proc.on("close", () => {
      const seconds = Number((out || "").trim());
      finish(Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null);
    });
    setTimeout(() => finish(null), 5000);
  });
}

async function resolveWorkspaceContext(
  runtime,
  normalized,
  {
    replyToMessageId = "",
    missingWorkspaceText = "当前会话还没有绑定项目。",
  } = {}
) {
  const replyTarget = runtime.resolveReplyToMessageId(normalized, replyToMessageId);
  const { bindingKey, workspaceRoot } = runtime.getBindingContext(normalized);
  if (!workspaceRoot) {
    // 群聊未绑定时 fallback 到群聊默认 workspace（chat-groups）。
    // 群聊不强制绑定业务项目：用统一的群聊工作区 + AGENTS.md 约束行为，
    // 避免在群里发绑定卡片（防刷屏、防他人抢占绑定）。
    if (normalized.chatType === "group") {
      const isTeam = teamGroup.isTeamGroup(runtime.config, normalized.chatId);
      const groupWorkspace = String(
        (isTeam && runtime.config?.teamGroupDefaultWorkspace)
        || runtime.config?.groupDefaultWorkspace
        || ""
      ).trim();
      if (groupWorkspace && isWorkspaceAllowed(groupWorkspace, runtime.config.workspaceAllowlist)) {
        return { bindingKey, workspaceRoot: groupWorkspace, replyTarget };
      }
    }
    if (missingWorkspaceText) {
      await runtime.sendInfoCardMessage({
        chatId: normalized.chatId,
        replyToMessageId: replyTarget,
        text: missingWorkspaceText,
      });
    }
    return null;
  }

  return { bindingKey, workspaceRoot, replyTarget };
}

async function handleBindCommand(runtime, normalized) {
  const bindingKey = runtime.sessionStore.buildChatBindingKey(normalized);
  const previousBinding = runtime.sessionStore.getBinding(bindingKey) || {};
  const isFirstBinding = !String(previousBinding.activeWorkspaceRoot || "").trim()
    && Object.keys(previousBinding.threadIdByWorkspaceRoot || {}).length === 0;
  const rawWorkspaceRoot = extractBindPath(normalized.text);
  if (!rawWorkspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "用法: `/bind /绝对路径`",
    });
    return;
  }

  const workspaceRoot = resolveBindWorkspacePath(runtime, rawWorkspaceRoot);
  if (!workspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "无法解析项目路径。支持绝对路径，或填写 `AGENT_BRIDGE_PROJECTS_ROOT` 下的文件夹名。",
    });
    return;
  }
  if (!isAbsoluteWorkspacePath(workspaceRoot)) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "只支持绝对路径绑定，或 `AGENT_BRIDGE_PROJECTS_ROOT` 下的文件夹名。",
    });
    return;
  }
  if (!isWorkspaceAllowed(workspaceRoot, runtime.config.workspaceAllowlist)) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "该项目不在允许绑定的白名单中。",
    });
    return;
  }
  const fs = require("fs");
  try {
    const resolvedReal = fs.realpathSync(workspaceRoot);
    if (!isWorkspaceAllowed(resolvedReal, runtime.config.workspaceAllowlist)) {
      await runtime.sendInfoCardMessage({
        chatId: normalized.chatId,
        replyToMessageId: normalized.messageId,
        text: "该项目的真实路径不在允许绑定的白名单中。",
      });
      return;
    }
  } catch {}

  const workspaceStats = await runtime.resolveWorkspaceStats(workspaceRoot);
  if (!workspaceStats.exists) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: `项目不存在: ${workspaceRoot}`,
    });
    return;
  }

  if (!workspaceStats.isDirectory) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: `路径非法: ${workspaceRoot}`,
    });
    return;
  }

  applyDefaultCodexParamsOnBind(runtime, bindingKey, workspaceRoot);
  runtime.sessionStore.setActiveWorkspaceRoot(bindingKey, workspaceRoot);
  await runtime.sendInfoCardMessage({
    chatId: normalized.chatId,
    replyToMessageId: normalized.messageId,
    text: [
      `已绑定项目：\n${workspaceRoot}`,
      "下一条普通消息会创建新线程并立即开始。",
      isFirstBinding
        ? "首次部署自检：若卡片按钮、群聊或附件不可用，请核对 README 顶部的“飞书应用必备配置”，并确认修改后已发布飞书应用新版本。"
        : "",
    ].filter(Boolean).join("\n\n"),
  });
}

function resolveBindWorkspacePath(runtime, rawWorkspaceRoot) {
  const raw = String(rawWorkspaceRoot || "").trim();
  if (!raw) {
    return "";
  }
  const normalized = normalizeWorkspacePath(raw);
  if (isAbsoluteWorkspacePath(normalized)) {
    return normalized;
  }
  // 相对输入：拼到默认项目根目录
  const projectsRoot = normalizeWorkspacePath(
    runtime.config?.defaultProjectsRoot || ""
  );
  if (!projectsRoot || raw.includes("/") || raw.includes("\\")) {
    return "";
  }
  return normalizeWorkspacePath(`${projectsRoot}/${raw}`);
}

async function bindWorkspaceFromForm(runtime, normalized, projectName) {
  // 群聊里只有管理员能绑定/改绑（防止群里其他人抢占绑定）
  if (normalized.chatType === "group") {
    const senderId = String(normalized.senderId || "").trim();
    const isAdmin = (
      runtime.groupAdmins && runtime.groupAdmins.isAdmin(normalized.chatId, senderId)
    ) || (
      Array.isArray(runtime.config?.adminOpenIds)
      && runtime.config.adminOpenIds.includes(senderId)
    );
    if (!isAdmin) {
      console.log(`[codex-im] group bind rejected (not admin): chat=${normalized.chatId} sender=${senderId.slice(0, 8)}...`);
      return; // 静默，不给任何提示
    }
  }

  const rawWorkspaceRoot = String(projectName || "").trim();
  if (!rawWorkspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "请填写要绑定的文件夹名。",
    });
    return;
  }

  const bindingKey = runtime.sessionStore.buildChatBindingKey(normalized);
  const currentWorkspaceRoot = runtime.resolveWorkspaceRootForBinding(bindingKey);
  const workspaceRoot = resolveBindWorkspacePath(runtime, rawWorkspaceRoot);
  if (!workspaceRoot || !isAbsoluteWorkspacePath(workspaceRoot)) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "无法解析项目路径。请填写 `AGENT_BRIDGE_PROJECTS_ROOT` 下的文件夹名，或绝对路径。",
    });
    return;
  }

  if (currentWorkspaceRoot && currentWorkspaceRoot === workspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "该项目已绑定，无需重复操作。",
    });
    return;
  }
  if (!isWorkspaceAllowed(workspaceRoot, runtime.config.workspaceAllowlist)) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "该项目不在允许绑定的白名单中。",
    });
    return;
  }
  const fs = require("fs");
  try {
    const resolvedReal = fs.realpathSync(workspaceRoot);
    if (!isWorkspaceAllowed(resolvedReal, runtime.config.workspaceAllowlist)) {
      await runtime.sendInfoCardMessage({
        chatId: normalized.chatId,
        replyToMessageId: normalized.messageId,
        text: "该项目的真实路径不在允许绑定的白名单中。",
      });
      return;
    }
  } catch {}

  const workspaceStats = await runtime.resolveWorkspaceStats(workspaceRoot);
  if (!workspaceStats.exists) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: `项目不存在: ${workspaceRoot}`,
    });
    return;
  }
  if (!workspaceStats.isDirectory) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: `路径非法: ${workspaceRoot}`,
    });
    return;
  }

  applyDefaultCodexParamsOnBind(runtime, bindingKey, workspaceRoot);
  runtime.sessionStore.setActiveWorkspaceRoot(bindingKey, workspaceRoot);
  await runtime.sendInfoCardMessage({
    chatId: normalized.chatId,
    replyToMessageId: normalized.messageId,
    text: `已绑定项目：\n${workspaceRoot}\n\n下一条普通消息会创建新线程并立即开始。`,
  });
}

async function handleWhereCommand(runtime, normalized) {
  await showStatusPanel(runtime, normalized);
}

async function upsertPanelCard(runtime, { chatId, replyToMessageId, updateMessageId = "", card }) {
  if (updateMessageId && typeof runtime.patchInteractiveCard === "function") {
    try {
      await runtime.patchInteractiveCard({ messageId: updateMessageId, card });
      return;
    } catch (error) {
      console.warn(`[codex-im] panel card in-place patch failed, falling back to send: ${error.message}`);
    }
  }
  await runtime.sendInteractiveCard({
    chatId,
    replyToMessageId,
    card,
  });
}

async function showStatusPanel(runtime, normalized, { replyToMessageId, updateMessageId = "", noticeText = "" } = {}) {
  const replyTarget = runtime.resolveReplyToMessageId(normalized, replyToMessageId);
  const { bindingKey, workspaceRoot } = runtime.getBindingContext(normalized);
  if (!workspaceRoot) {
    await sendWelcomeCard(runtime, normalized, { replyToMessageId: replyTarget });
    return;
  }

  // 模型目录实时性：打开面板时若缓存过期就拉一次（失败回退缓存，不阻塞出错）。
  const availableModelsResult = await loadAvailableModels(runtime, { forceRefresh: false });
  const availableModels = Array.isArray(availableModelsResult?.models)
    ? availableModelsResult.models
    : [];

  const { threads, threadId } = await runtime.resolveWorkspaceThreadState({
    bindingKey,
    workspaceRoot,
    normalized,
    autoSelectThread: true,
    refreshThreads: Boolean(runtime.resolveThreadIdForBinding(bindingKey, workspaceRoot)),
  });
  const currentThread = threads.find((thread) => thread.id === threadId) || null;
  const recentThreads = currentThread
    ? threads.filter((thread) => thread.id !== threadId).slice(0, 2)
    : threads.slice(0, 3);
  const status = runtime.describeWorkspaceStatus(threadId);
  const codexParams = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
  const modelOptions = buildModelSelectOptions(availableModels, runtime.config);
  const panelParams = !codexParams?.model && runtime.config?.codexProviders?.openai?.chatgpt
    ? { ...codexParams, model: runtime.config.defaultCodexModel } : codexParams;
  const effortOptions = buildEffortSelectOptions(availableModels, panelParams?.model || "");
  const quickCommandOptions = [
    { label: "📖 /help 帮助", value: "/help" },
    { label: "🗑️ 清空上下文", value: "/clear" },
    { label: "🔁 切换项目", value: "/switch_project" },
  ];
  await upsertPanelCard(runtime, {
    chatId: normalized.chatId,
    replyToMessageId: replyTarget,
    updateMessageId: updateMessageId || normalized.updateMessageId || "",
    card: runtime.buildStatusPanelCard({
      workspaceRoot,
      codexParams: panelParams,
      modelOptions,
      effortOptions,
      threadId,
      currentThread,
      recentThreads,
      totalThreadCount: threads.length,
      status,
      noticeText,
      backend: runtime?.backend || process.env.AGENT_BRIDGE_BACKEND || "",
      quickCommandOptions,
      threadKey: normalized.threadKey !== normalized.messageId ? normalized.threadKey : "",
    }),
  });
}

async function sendWelcomeCard(runtime, normalized, { replyToMessageId = "", updateMessageId = "" } = {}) {
  const replyTarget = runtime.resolveReplyToMessageId(normalized, replyToMessageId);
  const projectsRoot = normalizeWorkspacePath(
    runtime.config?.defaultProjectsRoot || ""
  ) || "~/projects";
  try {
    await upsertPanelCard(runtime, {
      chatId: normalized.chatId,
      replyToMessageId: replyTarget,
      updateMessageId: updateMessageId || normalized.updateMessageId || "",
      card: runtime.buildWelcomeCard({
        backend: runtime?.backend || process.env.AGENT_BRIDGE_BACKEND || "",
        projectsRoot,
      }),
    });
  } catch (error) {
    console.error(`[codex-im] welcome card failed; using text fallback: ${error.message}`);
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyTarget,
      text: `尚未绑定项目。请发送：\n/bind ${projectsRoot}/项目文件夹\n\n首次部署者若收不到卡片或按钮无响应，请核对 README 顶部的“飞书应用必备配置”。`,
    });
  }
}

async function handleMessageCommand(runtime, normalized) {
  const workspaceContext = await resolveWorkspaceContext(runtime, normalized, {
    replyToMessageId: normalized.messageId,
  });
  if (!workspaceContext) {
    return;
  }
  const { bindingKey, workspaceRoot } = workspaceContext;

  const { threads, threadId } = await runtime.resolveWorkspaceThreadState({
    bindingKey,
    workspaceRoot,
    normalized,
    autoSelectThread: true,
  });

  if (!threadId) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: `当前项目：\`${workspaceRoot}\`\n\n该项目还没有可查看的线程消息。`,
    });
    return;
  }

  const currentThread = threads.find((thread) => thread.id === threadId) || { id: threadId };
  runtime.resumedThreadIds.delete(threadId);
  const messageParams = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
  const resumeResponse = await runtime.ensureThreadResumed(threadId, messageParams.model);
  const recentMessages = codexMessageUtils.extractRecentConversationFromResumeResponse(resumeResponse);

  await runtime.sendInfoCardMessage({
    chatId: normalized.chatId,
    replyToMessageId: normalized.messageId,
    text: runtime.buildThreadMessagesSummary({
      workspaceRoot,
      thread: currentThread,
      recentMessages,
    }),
  });
}

async function handleHelpCommand(runtime, normalized) {
  await runtime.sendInfoCardMessage({
    chatId: normalized.chatId,
    replyToMessageId: normalized.messageId,
    text: runtime.buildHelpCardText(),
  });
}

async function handleUnknownCommand(runtime, normalized) {
  await runtime.sendInfoCardMessage({
    chatId: normalized.chatId,
    replyToMessageId: normalized.messageId,
    text: `无效的 ${resolveBackendDisplayName(runtime)} 命令。\n\n可使用 \`/help\` 查看命令教程。`,
  });
}

function resolveBackendDisplayName(runtime) {
  if (typeof runtime?.describeBackendName === "function") {
    return runtime.describeBackendName();
  }
  const backend = String(runtime?.backend || process.env.AGENT_BRIDGE_BACKEND || "").toLowerCase();
  const known = {
    codex: "Codex",
    opencode: "OpenCode",
    claude: "Claude",
    chuang: "Chuang",
    "chuang-os": "Chuang OS",
    gemini: "Gemini CLI",
    antigravity: "Antigravity CLI",
  };
  return known[backend] || "Agent";
}

async function handleSendCommand(runtime, normalized) {
  const workspaceContext = await resolveWorkspaceContext(runtime, normalized, {
    replyToMessageId: normalized.messageId,
  });
  if (!workspaceContext) {
    return;
  }
  const { workspaceRoot } = workspaceContext;

  const requestedPath = extractSendPath(normalized.text);
  if (!requestedPath) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "用法: `/send <当前项目下的相对文件路径>`",
    });
    return;
  }

  const resolvedTarget = await resolveWorkspaceSendTarget(workspaceRoot, requestedPath);
  if (resolvedTarget.errorText) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: resolvedTarget.errorText,
    });
    return;
  }

  let fileStats;
  try {
    fileStats = await fs.promises.stat(resolvedTarget.filePath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      await runtime.sendInfoCardMessage({
        chatId: normalized.chatId,
        replyToMessageId: normalized.messageId,
        text: `文件不存在: ${resolvedTarget.displayPath}`,
      });
      return;
    }
    throw error;
  }

  if (!fileStats.isFile()) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: `只支持发送文件，不支持目录: ${resolvedTarget.displayPath}`,
    });
    return;
  }

  if (fileStats.size <= 0) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: `文件为空，无法发送: ${resolvedTarget.displayPath}`,
    });
    return;
  }

  const attachmentKind = classifyLocalAttachment(resolvedTarget.filePath);
  const maxUploadBytes = attachmentKind === "image"
    ? MAX_FEISHU_UPLOAD_IMAGE_BYTES
    : MAX_FEISHU_UPLOAD_FILE_BYTES;
  const uploadLimitLabel = attachmentKind === "image" ? "10MB" : "30MB";
  if (fileStats.size > maxUploadBytes) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: `文件过大，飞书当前只支持发送 ${uploadLimitLabel} 以内${attachmentKind === "image" ? "图片" : "文件"}: ${resolvedTarget.displayPath}`,
    });
    return;
  }

  try {
    const fileBuffer = await fs.promises.readFile(resolvedTarget.filePath);
    const fileType = inferFeishuFileType(resolvedTarget.filePath);
    const isAudio = attachmentKind === "audio";
    const duration = isAudio ? await probeAudioDurationMs(resolvedTarget.filePath) : null;
    await runtime.sendLocalAttachmentToFeishu({
      kind: attachmentKind,
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      fileName: path.basename(resolvedTarget.filePath),
      fileBuffer,
      fileType,
      msgType: isAudio ? "audio" : "file",
      duration,
    });
    console.log(`[codex-im] attachment/send ok kind=${attachmentKind} durationMs=${duration || "-"} workspace=${workspaceRoot} path=${resolvedTarget.displayPath}`);
  } catch (error) {
    console.warn(
      `[codex-im] attachment/send failed workspace=${workspaceRoot} path=${resolvedTarget.displayPath}: ${error.message}`
    );
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: formatFailureText("发送附件失败", error),
    });
  }
}

async function handleModelCommand(runtime, normalized) {
  const workspaceContext = await resolveCodexSettingWorkspaceContext(runtime, normalized);
  if (!workspaceContext) {
    return;
  }
  const { bindingKey, workspaceRoot } = workspaceContext;

  const rawModel = extractModelValue(normalized.text);
  const routePrefix = runtime.config?.codexProviders?.openai?.chatgpt
    ? runtime.config.modelGateway?.prefix : "";
  if (!rawModel) {
    const current = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
    const params = routePrefix && !current?.model
      ? { ...current, model: runtime.config.defaultCodexModel } : current;
    const availableModelsResult = await loadAvailableModels(runtime, {
      forceRefresh: false,
    });
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: runtime.buildModelInfoText(workspaceRoot, params, { ...availableModelsResult, routePrefix }),
    });
    return;
  }

  const modelUpdateDirective = parseUpdateDirective(rawModel);
  if (modelUpdateDirective) {
    const availableModelsResult = await loadAvailableModels(runtime, {
      forceRefresh: true,
    });
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: runtime.buildModelListText(workspaceRoot, { ...availableModelsResult, routePrefix }, {
        refreshed: true,
      }),
    });
    return;
  }

  const availableModelsResult = await loadAvailableModelsForSetting(runtime, normalized, {
    settingType: "model",
  });
  if (!availableModelsResult) {
    return;
  }

  // A shortened name may refer to multiple channels or to the independent rescue provider.
  const resolvedModel = runtime.config?.modelGateway
    ? availableModelsResult.models.find((item) => item.model === rawModel.trim())?.model
    : resolveRequestedModel(availableModelsResult.models, rawModel);
  if (!resolvedModel) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: runtime.buildModelValidationErrorText(workspaceRoot, rawModel, availableModelsResult.models),
    });
    return;
  }

  const current = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
  // 换模型后旧的推理强度可能新模型不支持（opencode 免费 deepseek 只有 low/high/max，
  // magpie 网关模型没有 variant）：只保留新模型声明支持的强度，否则清空，
  // 免得界面显示一个发出去会被后端忽略的强度。
  const resolvedEntry = availableModelsResult.models.find((item) => item.model === resolvedModel);
  const nextEffort = runtime.config?.modelGateway || Array.isArray(resolvedEntry?.supportedReasoningEfforts)
    ? resolveRequestedEffort(resolvedEntry, current.effort || "")
    : (current.effort || "");
  const params = { model: resolvedModel, effort: nextEffort };
  let fresh = false;
  if (runtime.config?.modelGateway) {
    const { queueWorkspaceThreadOperation, createWorkspaceThread } = require("../thread/thread-service");
    const updated = await queueWorkspaceThreadOperation(runtime, bindingKey, workspaceRoot, async () => {
      const id = runtime.sessionStore.getBinding(bindingKey)?.threadIdByWorkspaceRoot?.[workspaceRoot];
      if (id && runtime.activeTurnIdByThreadId?.has(id)) return false;
      const prior = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
      const previous = prior.model || runtime.config.defaultCodexModel;
      fresh = Boolean(id && previous.split("/")[0] !== resolvedModel.split("/")[0]);
      if (fresh) {
        await createWorkspaceThread(runtime, { bindingKey, workspaceRoot, normalized, params });
      } else {
        runtime.sessionStore.setCodexParamsForWorkspace(bindingKey, workspaceRoot, params);
      }
      return true;
    });
    if (!updated) {
      return runtime.sendInfoCardMessage({ chatId: normalized.chatId, replyToMessageId: normalized.messageId,
        text: "当前回合还在运行，模型未改动。请在结束后切换。" });
    }
  } else {
    runtime.sessionStore.setCodexParamsForWorkspace(bindingKey, workspaceRoot, params);
  }
  await runtime.showStatusPanel(normalized, {
    replyToMessageId: normalized.messageId,
    updateMessageId: normalized.updateMessageId || (normalized.fromCard ? normalized.messageId : ""),
    noticeText: `已设置模型：${routeLabel(resolvedModel, runtime.config)}${fresh ? "（已为新供应商创建独立线程）" : ""}`,
  });
}

async function handleEffortCommand(runtime, normalized) {
  const workspaceContext = await resolveCodexSettingWorkspaceContext(runtime, normalized);
  if (!workspaceContext) {
    return;
  }
  const { bindingKey, workspaceRoot } = workspaceContext;

  const rawEffort = extractEffortValue(normalized.text);
  if (!rawEffort) {
    const current = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
    const availableModelsResult = await loadAvailableModels(runtime, {
      forceRefresh: false,
    });
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: runtime.buildEffortInfoText(workspaceRoot, current, availableModelsResult),
    });
    return;
  }

  const availableModelsResult = await loadAvailableModelsForSetting(runtime, normalized, {
    settingType: "effort",
  });
  if (!availableModelsResult) {
    return;
  }

  const current = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
  const effectiveModel = resolveEffectiveModelForEffort(availableModelsResult.models, current.model);
  if (!effectiveModel) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "当前无法确定模型，请先执行 `/model` 并设置模型后再设置推理强度。",
    });
    return;
  }

  const resolvedEffort = resolveRequestedEffort(effectiveModel, rawEffort);
  if (!resolvedEffort) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: runtime.buildEffortValidationErrorText(workspaceRoot, effectiveModel, rawEffort),
    });
    return;
  }

  runtime.sessionStore.setCodexParamsForWorkspace(bindingKey, workspaceRoot, {
    model: current.model || "",
    effort: resolvedEffort,
  });
  await runtime.showStatusPanel(normalized, {
    replyToMessageId: normalized.messageId,
    updateMessageId: normalized.updateMessageId || (normalized.fromCard ? normalized.messageId : ""),
    noticeText: `已设置推理强度：${resolvedEffort}`,
  });
}

async function handleWorkspacesCommand(runtime, normalized, { replyToMessageId } = {}) {
  const bindingKey = runtime.sessionStore.buildBindingKey(normalized);
  const binding = runtime.sessionStore.getBinding(bindingKey) || {};
  const items = runtime.listBoundWorkspaces(binding);
  const replyTarget = runtime.resolveReplyToMessageId(normalized, replyToMessageId);
  if (!items.length) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyTarget,
      text: "当前会话还没有已绑定项目。先发送 `/bind /绝对路径`。",
    });
    return;
  }

  await runtime.sendInteractiveCard({
    chatId: normalized.chatId,
    replyToMessageId: replyTarget,
    card: runtime.buildWorkspaceBindingsCard(items),
  });
}

async function showThreadPicker(runtime, normalized, { replyToMessageId, updateMessageId = "" } = {}) {
  const replyTarget = runtime.resolveReplyToMessageId(normalized, replyToMessageId);
  const { bindingKey, workspaceRoot } = runtime.getBindingContext(normalized);
  if (!workspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyTarget,
      text: "当前会话还未绑定项目。先发送 `/bind /绝对路径`。",
    });
    return;
  }

  const threads = await runtime.refreshWorkspaceThreads(bindingKey, workspaceRoot, normalized);
  const currentThreadId = runtime.resolveThreadIdForBinding(bindingKey, workspaceRoot) || threads[0]?.id || "";
  if (!threads.length) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyTarget,
      text: `当前项目：\`${workspaceRoot}\`\n\n还没有可切换的历史线程。`,
    });
    return;
  }

  await upsertPanelCard(runtime, {
    chatId: normalized.chatId,
    replyToMessageId: replyTarget,
    updateMessageId: updateMessageId || normalized.updateMessageId || "",
    card: runtime.buildThreadPickerCard({
      workspaceRoot,
      threads,
      currentThreadId,
      threadKey: normalized.threadKey !== normalized.messageId ? normalized.threadKey : "",
    }),
  });
}

async function handleRemoveCommand(runtime, normalized) {
  const workspaceRoot = extractRemoveWorkspacePath(normalized.text);
  if (!workspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "用法: `/remove /绝对路径`",
    });
    return;
  }

  if (!isAbsoluteWorkspacePath(workspaceRoot)) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "路径必须是绝对路径。",
    });
    return;
  }

  await removeWorkspaceByPath(runtime, normalized, workspaceRoot, {
    replyToMessageId: normalized.messageId,
  });
}

async function switchWorkspaceByPath(runtime, normalized, workspaceRoot, { replyToMessageId } = {}) {
  const targetWorkspaceRoot = normalizeWorkspacePath(workspaceRoot);
  if (!targetWorkspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyToMessageId || normalized.messageId,
      text: "目标项目无效，请刷新后重试。",
    });
    return;
  }

  const { bindingKey } = runtime.getBindingContext(normalized);
  const currentWorkspaceRoot = runtime.resolveWorkspaceRootForBinding(bindingKey);
  if (currentWorkspaceRoot && currentWorkspaceRoot === targetWorkspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyToMessageId || normalized.messageId,
      text: "已经是当前项目，无需切换。",
    });
    return;
  }

  const binding = runtime.sessionStore.getBinding(bindingKey) || {};
  const items = runtime.listBoundWorkspaces(binding);
  if (!items.some((item) => item.workspaceRoot === targetWorkspaceRoot)) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyToMessageId || normalized.messageId,
      text: "该项目未绑定到当前会话，请先执行 `/bind /绝对路径`。",
    });
    return;
  }

  runtime.sessionStore.setActiveWorkspaceRoot(bindingKey, targetWorkspaceRoot);
  await runtime.resolveWorkspaceThreadState({
    bindingKey,
    workspaceRoot: targetWorkspaceRoot,
    normalized,
    autoSelectThread: true,
  });

  await handleWorkspacesCommand(runtime, normalized, {
    replyToMessageId: replyToMessageId || normalized.messageId,
  });
}

async function removeWorkspaceByPath(runtime, normalized, workspaceRoot, { replyToMessageId } = {}) {
  const targetWorkspaceRoot = normalizeWorkspacePath(workspaceRoot);
  if (!targetWorkspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyToMessageId || normalized.messageId,
      text: "目标项目无效，请刷新后重试。",
    });
    return;
  }

  const { bindingKey } = runtime.getBindingContext(normalized);
  const currentWorkspaceRoot = runtime.resolveWorkspaceRootForBinding(bindingKey);
  if (currentWorkspaceRoot && currentWorkspaceRoot === targetWorkspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyToMessageId || normalized.messageId,
      text: "当前项目不支持移除，请先切换到其他项目。",
    });
    return;
  }

  const binding = runtime.sessionStore.getBinding(bindingKey) || {};
  const items = runtime.listBoundWorkspaces(binding);
  if (!items.some((item) => item.workspaceRoot === targetWorkspaceRoot)) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyToMessageId || normalized.messageId,
      text: "该项目未绑定到当前会话，无需移除。",
    });
    return;
  }

  runtime.sessionStore.removeWorkspace(bindingKey, targetWorkspaceRoot);
  await handleWorkspacesCommand(runtime, normalized, {
    replyToMessageId: replyToMessageId || normalized.messageId,
  });
}

module.exports = {
  bindWorkspaceFromForm,
  handleBindCommand,
  handleEffortCommand,
  handleHelpCommand,
  handleMessageCommand,
  handleModelCommand,
  handleRemoveCommand,
  handleSendCommand,
  handleUnknownCommand,
  handleWhereCommand,
  handleWorkspacesCommand,
  removeWorkspaceByPath,
  sendWelcomeCard,
  resolveWorkspaceContext,
  showStatusPanel,
  showThreadPicker,
  loadAvailableModels,
  reconcileWorkspaceModelSelections,
  switchWorkspaceByPath,
  validateDefaultCodexParamsConfig,
};

async function resolveWorkspaceSendTarget(workspaceRoot, requestedPath) {
  const normalizedInput = normalizeWorkspacePath(requestedPath);
  if (!normalizedInput) {
    return { errorText: "用法: `/send <当前项目下的相对文件路径>`" };
  }
  if (isAbsoluteWorkspacePath(normalizedInput)) {
    return { errorText: "只支持当前项目下的相对路径，不支持绝对路径。" };
  }

  const candidatePath = path.resolve(workspaceRoot, requestedPath);
  const normalizedResolvedPath = normalizeWorkspacePath(candidatePath);
  if (!pathMatchesWorkspaceRoot(normalizedResolvedPath, workspaceRoot)) {
    return { errorText: "文件路径超出了当前项目根目录。" };
  }

  let filePath;
  try {
    filePath = await resolveRealPathWithinWorkspace(workspaceRoot, candidatePath);
  } catch (error) {
    if (error?.code === "ERR_WORKSPACE_PATH_ESCAPE") {
      return { errorText: "文件路径最终指向当前项目目录之外，已拒绝发送。" };
    }
    if (error?.code === "ENOENT") {
      return {
        filePath: candidatePath,
        displayPath: normalizeWorkspacePath(path.relative(workspaceRoot, candidatePath)) || path.basename(candidatePath),
      };
    }
    throw error;
  }

  return {
    filePath,
    displayPath: normalizeWorkspacePath(path.relative(workspaceRoot, candidatePath)) || path.basename(candidatePath),
  };
}

function parseUpdateDirective(value) {
  const normalized = String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (normalized === "update") {
    return { forceRefresh: true };
  }
  return null;
}

function applyDefaultCodexParamsOnBind(runtime, bindingKey, workspaceRoot) {
  const current = runtime.sessionStore.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
  if (current.model || current.effort) {
    return;
  }

  const availableCatalog = policyCatalog(runtime.sessionStore, runtime.config);
  const availableModels = Array.isArray(availableCatalog?.models) ? availableCatalog.models : [];
  const validatedDefaults = validateDefaultCodexParamsConfig(runtime, availableModels);
  const defaultModel = validatedDefaults.model;
  const defaultEffort = validatedDefaults.effort;
  if (!defaultModel && !defaultEffort) {
    return;
  }

  runtime.sessionStore.setCodexParamsForWorkspace(bindingKey, workspaceRoot, {
    model: defaultModel,
    effort: defaultEffort,
  });
}

function validateDefaultCodexParamsConfig(runtime, modelsInput) {
  const models = Array.isArray(modelsInput) ? modelsInput : [];
  const rawModel = normalizeText(runtime.config.defaultCodexModel);
  const rawEffort = normalizeEffort(runtime.config.defaultCodexEffort);
  const result = { model: "", effort: "" };
  if (!rawModel && !rawEffort) {
    return result;
  }
  if (!models.length) {
    return result;
  }

  if (rawModel) {
    result.model = runtime.config?.modelGateway
      ? (models.some((item) => item.model === rawModel) ? rawModel : "")
      : resolveRequestedModel(models, rawModel);
  }

  if (rawEffort) {
    const effectiveModel = resolveEffectiveModelForEffort(models, result.model || rawModel);
    if (effectiveModel) {
      result.effort = resolveRequestedEffort(effectiveModel, rawEffort);
    }
  }

  return result;
}

/**
 * 用刚拉到的目录给所有已绑定工作区里存着的死模型换新。
 *
 * Magpie 是模型真源，模型中心改了 id 之后，会话里存的旧 id（比如退役的
 * `magpie/group/codex`、`group/role-claude`）如果继续原样发出去，下一轮就会
 * 404。这里在每次目录刷新后统一对一遍：能按裸名/别名匹配的就换成新 id，
 * 匹配不到就退回后端默认模型，保证“magpie 改了模型，桥自己跟上”。
 */
function reconcileWorkspaceModelSelections(runtime, modelsInput) {
  // A catalogue update must never change the user's fixed provider or model.
  const gateway = runtime.config?.modelGateway;
  const models = Array.isArray(modelsInput) ? modelsInput : [];
  if (!models.length) {
    return { updated: 0, bindings: 0 };
  }
  const store = runtime.sessionStore;
  if (typeof store?.listBindings !== "function") {
    return { updated: 0, bindings: 0 };
  }
  const defaults = validateDefaultCodexParamsConfig(runtime, models);
  const backendDefault = defaults.model
    || models.find((item) => item?.isDefault)?.model
    || models[0]?.model
    || "";
  let updated = 0;
  let bindings = 0;
  for (const binding of store.listBindings()) {
    const paramsMap = binding?.codexParamsByWorkspaceRoot;
    if (!paramsMap || typeof paramsMap !== "object") {
      continue;
    }
    let touchedBinding = false;
    for (const workspaceRoot of Object.keys(paramsMap)) {
      const current = store.getCodexParamsForWorkspace(binding.bindingKey, workspaceRoot);
      if (!current.model) {
        continue;
      }
      if (gateway) {
        const target = gateway.legacy?.[current.model];
        if (target && models.some((item) => item.model === target)) {
          store.setCodexParamsForWorkspace(binding.bindingKey, workspaceRoot, { ...current, model: target });
          updated += 1;
          touchedBinding = true;
        }
        continue;
      }
      const resolvedModel = resolveRequestedModel(models, current.model);
      const modelEntry = resolvedModel
        ? models.find((item) => item.model === resolvedModel || item.id === resolvedModel)
        : null;
      if (!resolvedModel) {
        if (!backendDefault) {
          continue; // 目录和默认都不可用时保持原值，避免反而清空用户选择
        }
        store.setCodexParamsForWorkspace(binding.bindingKey, workspaceRoot, {
          model: backendDefault,
          effort: resolveRequestedEffort(
            models.find((item) => item.model === backendDefault || item.id === backendDefault),
            current.effort
          ),
        });
        updated += 1;
        touchedBinding = true;
        continue;
      }
      const effortStillValid = !current.effort
        || resolveRequestedEffort(modelEntry, current.effort);
      if (resolvedModel !== current.model || !effortStillValid) {
        // 规范化 id（如 `magpie/group/claude` → `group/claude`），并清掉新模型
        // 不再支持的推理强度
        store.setCodexParamsForWorkspace(binding.bindingKey, workspaceRoot, {
          model: resolvedModel,
          effort: effortStillValid ? current.effort : "",
        });
        updated += 1;
        touchedBinding = true;
      }
    }
    if (touchedBinding) {
      bindings += 1;
    }
  }
  return { updated, bindings };
}

async function resolveCodexSettingWorkspaceContext(runtime, normalized) {
  return resolveWorkspaceContext(runtime, normalized, {
    replyToMessageId: normalized.messageId,
    missingWorkspaceText: "当前会话还未绑定项目。先发送 `/bind /绝对路径`。",
  });
}

function normalizeEffort(value) {
  return String(value || "").trim().toLowerCase();
}

async function loadAvailableModelsForSetting(runtime, normalized, { settingType }) {
  const availableModelsResult = await loadAvailableModels(runtime, {
    forceRefresh: false,
  });
  if (!availableModelsResult.error) {
    return availableModelsResult;
  }
  const isEffort = settingType === "effort";
  const actionLabel = isEffort ? "推理强度" : "模型";
  const listCommand = isEffort ? "/effort" : "/model";
  await runtime.sendInfoCardMessage({
    chatId: normalized.chatId,
    replyToMessageId: normalized.messageId,
    text: [
      `无法设置${actionLabel}：${availableModelsResult.error}`,
      "",
      `请先执行 \`${listCommand}\`，确认可用${actionLabel}后重试。`,
    ].join("\n"),
  });
  return null;
}

async function loadAvailableModels(runtime, { forceRefresh = false } = {}) {
  const cached = policyCatalog(runtime.sessionStore, runtime.config);
  const ttlMs = Number(runtime.config?.modelCatalogTtlMs ?? 5 * 60 * 1000);
  const cacheAgeMs = cached?.updatedAt
    ? Date.now() - Date.parse(cached.updatedAt)
    : Number.POSITIVE_INFINITY;
  // TTL 内直接用缓存；过期（或 forceRefresh / TTL=0）走实时拉取，
  // 拉取失败仍回退到旧缓存，避免网络抖动把模型列表清空。
  if (!forceRefresh && cached?.models?.length && Number.isFinite(cacheAgeMs) && cacheAgeMs < ttlMs) {
    return {
      models: cached.models,
      error: "",
      source: "cache",
      updatedAt: cached.updatedAt || "",
    };
  }

  // 并发去重：短时间内多次打开面板/切换模型只发一次模型查询，
  // 其余等待同一结果，避免把后端打出一串重复请求。
  const inFlightKey = "__modelCatalogRefreshInFlight";
  if (runtime[inFlightKey]) {
    return runtime[inFlightKey];
  }
  const refreshPromise = refreshAvailableModelCatalog(runtime, { forceRefresh, cached })
    .finally(() => {
      if (runtime[inFlightKey] === refreshPromise) {
        delete runtime[inFlightKey];
      }
    });
  runtime[inFlightKey] = refreshPromise;
  return refreshPromise;
}

async function refreshAvailableModelCatalog(runtime, { forceRefresh, cached }) {
  try {
    const timeoutMs = Number(runtime.config?.modelCatalogTimeoutMs || 10000);
    let timeoutHandle = null;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutHandle = setTimeout(
        () => reject(new Error(`model/list timed out after ${timeoutMs}ms`)),
        timeoutMs
      );
    });
    let response;
    try {
      response = await Promise.race([runtime.codex.listModels(), timeoutPromise]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
    const models = extractModelCatalogFromListResponse(response, cached?.models);
    if (!models.length) {
      if (cached?.models?.length) {
        return {
          models: cached.models,
          error: "",
          source: "cache",
          updatedAt: cached.updatedAt || "",
          warning: "后端未返回模型列表，已回退本地缓存。",
        };
      }
      return {
        models: [],
        error: "后端未返回可用模型列表。",
        source: forceRefresh ? "refresh" : "live",
        updatedAt: "",
      };
    }
    const saved = runtime.sessionStore.setAvailableModelCatalog(models);
    // Magpie 改了模型后，会话里留着的旧模型 id 要当场换成新目录里的，否则
    // 下一次发消息就会因为“模型不在目录里”被后端拒掉。
    try {
      const reconciled = reconcileWorkspaceModelSelections(runtime, models);
      if (reconciled.updated) {
        console.log(
          `[codex-im] reconciled ${reconciled.updated} workspace model selection(s) `
          + `across ${reconciled.bindings} binding(s) against the refreshed catalog`
        );
      }
    } catch (error) {
      console.warn(`[codex-im] workspace model reconciliation failed: ${error.message}`);
    }
    return {
      models,
      error: "",
      source: forceRefresh ? "refresh" : "live",
      updatedAt: saved?.updatedAt || new Date().toISOString(),
    };
  } catch (error) {
    if (cached?.models?.length) {
      return {
        models: cached.models,
        error: "",
        source: "cache",
        updatedAt: cached.updatedAt || "",
        warning: `拉取失败，已回退本地缓存：${error?.message || "未知错误"}`,
      };
    }
    return {
      models: [],
      error: error?.message || "获取模型列表失败。",
      source: forceRefresh ? "refresh" : "live",
      updatedAt: "",
    };
  }
}

function resolveRequestedModel(models, rawInput) {
  const matched = findModelByQuery(models, rawInput);
  return matched?.model || matched?.id || "";
}

function resolveRequestedEffort(modelEntry, rawEffort) {
  if (!modelEntry) {
    return "";
  }
  const query = normalizeEffort(rawEffort);
  if (!query) {
    return "";
  }
  const availableEfforts = listModelEfforts(modelEntry, { withDefaultFallback: true });
  for (const effort of availableEfforts) {
    if (normalizeEffort(effort) === query) {
      return effort;
    }
  }
  return "";
}

function routeLabel(model, config) {
  if (!config?.codexProviders?.openai?.chatgpt) return model;
  if (model.startsWith("openai/")) {
    const name = model.slice(7).replace(/^gpt-([0-9.]+)-([a-z])/, (_, version, initial) =>
      `${version} ${initial.toUpperCase()}`);
    return `官方 · ${name}`;
  }
  const prefix = config.modelGateway?.prefix;
  if (prefix && model.startsWith(`${prefix}/`)) {
    const gateway = prefix === "magpie" ? "Magpie" : prefix;
    return `${gateway} · ${model.slice(prefix.length + 1)}`;
  }
  return model;
}

function buildModelSelectOptions(models, config) {
  if (!Array.isArray(models) || !models.length) {
    return [];
  }
  return models
    .map((item) => normalizeText(item?.model))
    .filter(Boolean)
    .sort((a, b) => {
      if (!config?.codexProviders?.openai?.chatgpt) return 0;
      const rank = (id) => id === config.defaultCodexModel ? 0 : id.startsWith("openai/") ? 1 : 2;
      return rank(a) - rank(b);
    })
    .slice(0, 100)
    .map((model) => ({
      label: routeLabel(model, config),
      value: model,
    }));
}

function buildEffortSelectOptions(models, currentModel) {
  const effectiveModel = resolveEffectiveModelForEffort(models, currentModel);
  if (!effectiveModel) {
    return [];
  }
  const supported = listModelEfforts(effectiveModel, { withDefaultFallback: true });
  const options = [];
  const seen = new Set();
  for (const effort of supported) {
    const normalized = normalizeText(effort);
    if (!normalized) {
      continue;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    options.push({
      label: normalized,
      value: normalized,
    });
  }
  return options.slice(0, 20);
}

function listModelEfforts(modelEntry, { withDefaultFallback = false } = {}) {
  const supported = Array.isArray(modelEntry?.supportedReasoningEfforts)
    ? modelEntry.supportedReasoningEfforts
    : [];
  if (supported.length) {
    return supported;
  }
  if (!withDefaultFallback) {
    return [];
  }
  const defaultEffort = normalizeText(modelEntry?.defaultReasoningEffort);
  return defaultEffort ? [defaultEffort] : [];
}
