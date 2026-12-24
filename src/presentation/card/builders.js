
const { formatCardKitAssistantMarkdown, sanitizeAssistantMarkdown } = require("../../shared/assistant-markdown");
const { splitOutputForCollapsedDisplay } = require("../../shared/output-collapse");
const { normalizeText, resolveEffectiveModelForEffort } = require("../../shared/model-catalog");
const { buildConfirmDialog } = require("./card-polish");

// UI card builders extracted from feishu-bot runtime
function buildApprovalCard(approval, backend = "") {
  const agentName = resolveAgentMeta(backend).name;
  const requestType = approval?.method && approval.method.includes("command") ? "命令执行" : "敏感操作";
  const reasonText = formatApprovalReason(approval?.reason);
  const commandSummary = formatApprovalCommandSummary(approval?.command);
  const commandTarget = formatApprovalCommandTarget(approval?.command);
  const commandPreview = formatApprovalCommandPreview(approval?.command);
  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      width_mode: "fill",
      enable_forward: false,
      update_multi: true,
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: `**${escapeCardMarkdown(agentName)} 授权请求**`,
          text_size: "notation",
        },
        {
          tag: "markdown",
          content: [
            `请求类型：${requestType}`,
            reasonText ? `原因：${escapeCardMarkdown(reasonText)}` : "",
            commandSummary ? `操作摘要：${escapeCardMarkdown(commandSummary)}` : "",
            commandTarget ? `目标位置：${escapeCardMarkdown(commandTarget)}` : "",
            "请选择处理方式：",
          ].filter(Boolean).join("\n"),
          text_size: "normal",
        },
        ...buildApprovalCommandPreviewElements(commandPreview),
        {
          tag: "column_set",
          flex_mode: "none",
          columns: [
            {
              tag: "column",
              width: "weighted",
              weight: 1,
              elements: [
                {
                  tag: "button",
                  text: { tag: "plain_text", content: "本次允许" },
                  type: "primary",
                  value: {
                    kind: "approval",
                    decision: "approve",
                    scope: "once",
                    requestId: approval.requestId,
                    threadId: approval.threadId,
                  },
                },
              ],
            },
            {
              tag: "column",
              width: "weighted",
              weight: 1,
              elements: [
                {
                  tag: "button",
                  text: { tag: "plain_text", content: "自动允许" },
                  confirm: buildConfirmDialog({
                    title: "确认开启自动允许？",
                    text: "开启后，当前项目下相同类型的命令将自动放行，重启后仍保留。确定继续吗？",
                  }),
                  value: {
                    kind: "approval",
                    decision: "approve",
                    scope: "workspace",
                    requestId: approval.requestId,
                    threadId: approval.threadId,
                  },
                },
              ],
            },
            {
              tag: "column",
              width: "weighted",
              weight: 1,
              elements: [
                {
                  tag: "button",
                  text: { tag: "plain_text", content: "拒绝" },
                  type: "danger",
                  value: {
                    kind: "approval",
                    decision: "reject",
                    scope: "once",
                    requestId: approval.requestId,
                    threadId: approval.threadId,
                  },
                },
              ],
            },
          ],
        },
        {
          tag: "markdown",
          content: "`自动允许` 对当前项目生效，相同命令自动允许，重启后仍保留。",
          text_size: "notation",
        },
      ],
    },
  };
}

function buildApprovalCommandPreviewElements(commandPreview) {
  if (!commandPreview) {
    return [];
  }
  return [
    {
      tag: "collapsible_panel",
      expanded: false,
      header: {
        title: {
          tag: "plain_text",
          content: "查看命令预览",
        },
        icon: {
          tag: "standard_icon",
          token: "down-small-ccm_outlined",
          size: "16px 16px",
        },
        icon_position: "follow_text",
        icon_expanded_angle: -180,
      },
      border: { color: "grey", corner_radius: "5px" },
      padding: "8px 8px 8px 8px",
      elements: [
        {
          tag: "markdown",
          content: escapeCardMarkdown(commandPreview),
          text_size: "notation",
        },
      ],
    },
  ];
}

function buildAssistantReplyCard({ text, state, incomingText = "", elapsed = "", model = "", effort = "", toolTitle = "🔧 工具执行", toolText = "", thinkingText = "", cacheText = "", usageText = "", contextText = "", toolCountText = "", outputVisibleTailPercent = 10, thinkingPanelExpanded = false, backend = "" }) {
  const normalizedState = state || "streaming";
  const content = typeof text === "string" && text.trim()
    ? text.trim()
    : normalizedState === "failed"
      ? "这次没有顺利完成。"
      : normalizedState === "completed"
        ? "我已经处理好了。"
        : "我正在整理正式回复。";
  const intro = buildAssistantReplyIntro(incomingText);
  const resolvedToolText = typeof toolText === "string" && toolText.trim()
    ? toolText.trim()
    : normalizedState === "streaming"
      ? "这条消息已经被我接住了。"
      : normalizedState === "failed"
        ? "这次处理在运行阶段出了问题。"
        : "这次回复已经顺利走完。";
  const resolvedThinkingText = typeof thinkingText === "string" && thinkingText.trim()
    ? thinkingText.trim()
    : normalizedState === "streaming"
      ? "我在整理怎么更稳地回你。"
      : normalizedState === "failed"
        ? "我这次没把它收稳，所以先停在这里。"
        : "我已经把这次回复收好了。";
  const footerStatus =
    normalizedState === "failed" ? "未完成"
      : normalizedState === "completed" ? "已完成"
        : "正在回复";
  const footerStatusEmoji =
    normalizedState === "failed" ? "🔴"
      : normalizedState === "completed" ? "✅"
        : "🟡";
  const footerElements = buildAssistantReplyFooterElements({
    status: footerStatus,
    statusEmoji: footerStatusEmoji,
    elapsed,
    model,
    effort,
    cacheText,
    usageText,
    contextText,
    toolCountText,
  });
  const outputElements = buildLegacyOutputElements(content, normalizedState, outputVisibleTailPercent);

  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      title: {
        tag: "plain_text",
        content: resolveAgentMeta(backend).name,
      },
      template: "blue",
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: intro,
          text_size: "notation",
        },
        ...(toolText === null ? [] : [{
          tag: "collapsible_panel",
          expanded: false,
          header: {
            title: {
              tag: "plain_text",
              content: toolTitle,
            },
            icon: {
              tag: "standard_icon",
              token: "down-small-ccm_outlined",
              size: "16px 16px",
            },
            icon_position: "follow_text",
            icon_expanded_angle: -180,
          },
          border: { color: "grey", corner_radius: "5px" },
          padding: "8px 8px 8px 8px",
          elements: [
            {
              tag: "markdown",
              content: resolvedToolText,
              text_size: "notation",
            },
          ],
        }]),
        ...(thinkingText === null ? [] : [{
          tag: "collapsible_panel",
          expanded: Boolean(thinkingPanelExpanded),
          header: {
            title: {
              tag: "plain_text",
              content: normalizedState === "streaming" ? "💭 正在想" : normalizedState === "failed" ? "💭 思考中断" : "💭 思考完成",
            },
            icon: {
              tag: "standard_icon",
              token: "down-small-ccm_outlined",
              size: "16px 16px",
            },
            icon_position: "follow_text",
            icon_expanded_angle: -180,
          },
          border: { color: "grey", corner_radius: "5px" },
          padding: "8px 8px 8px 8px",
          elements: [
            {
              tag: "markdown",
              content: resolvedThinkingText,
              text_size: "notation",
            },
          ],
        }]),
        ...outputElements,
        ...footerElements,
      ],
    },
  };
}

function buildLegacyOutputElements(content, state, outputVisibleTailPercent) {
  const text = formatCardKitAssistantMarkdown(content);
  if (state !== "completed" || Array.from(text).length < 500) {
    return [{ tag: "div", text: { tag: "lark_md", content: text } }];
  }
  const safePercent = Number.isFinite(Number(outputVisibleTailPercent))
    ? Number(outputVisibleTailPercent)
    : 10;
  const { collapsedContent, visibleContent } = splitOutputForCollapsedDisplay(text, {
    visibleTailRatio: safePercent / 100,
  });
  if (!collapsedContent || !visibleContent) {
    return [{ tag: "div", text: { tag: "lark_md", content: text } }];
  }
  return [
    {
      tag: "collapsible_panel",
      expanded: false,
      header: {
        title: { tag: "plain_text", content: "📄 输出结果 · 展开全文" },
        icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" },
        icon_position: "follow_text",
        icon_expanded_angle: -180,
      },
      border: { color: "grey", corner_radius: "5px" },
      padding: "8px 8px 8px 8px",
      elements: [{
        tag: "column_set",
        flex_mode: "none",
        background_style: "grey",
        columns: [{
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [{ tag: "markdown", content: collapsedContent, text_size: "normal_v2" }],
        }],
      }],
    },
    { tag: "div", text: { tag: "lark_md", content: visibleContent } },
  ];
}

function buildAssistantReplyIntro(incomingText) {
  const clean = String(incomingText || "").replace(/\s+/g, " ").trim();
  if (!clean) {
    return "回复";
  }
  return `回复：${escapeCardMarkdown(clean.slice(0, 120))}`;
}

function buildAssistantReplyFooterElements({
  status = "已完成",
  statusEmoji = "✅",
  elapsed = "",
  model = "",
  effort = "",
  cacheText = "",
  usageText = "",
  contextText = "",
  toolCountText = "",
}) {
  const elements = [];
  const headline = [`${statusEmoji} ${escapeCardMarkdown(status)}`];
  if (model) {
    headline.push(escapeCardMarkdown(model));
  }
  if (effort) {
    headline.push(`强度 ${escapeCardMarkdown(effort)}`);
  }
  if (elapsed) {
    headline.push(`耗时 ${escapeCardMarkdown(elapsed)}`);
  }
  if (cacheText) headline.push(escapeCardMarkdown(cacheText));
  elements.push({
    tag: "div",
    text: { tag: "lark_md", content: headline.join(" · ") },
  });

  const usage = [];
  if (usageText) {
    usage.push(escapeCardMarkdown(usageText));
  }
  if (toolCountText) {
    usage.push(escapeCardMarkdown(toolCountText));
  }
  if (usage.length) {
    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: usage.join(" · ") },
    });
  }

  const ctx = parseContextTextForProgress(contextText);
  if (ctx) {
    const advisory = ctx.advisory ? ` · ${escapeCardMarkdown(ctx.advisory)}` : "";
    elements.push({
      tag: "div",
      text: {
        tag: "lark_md",
        content: `上下文 ${ctx.usedText}/${ctx.windowText} (${ctx.pct}%)${advisory}`,
      },
    });
  }
  return elements;
}

function parseContextTextForProgress(contextText) {
  const text = String(contextText || "").trim();
  const m = text.match(/^上下文\s+([0-9,.]+[kKmM]?)\/([0-9,.]+[kKmM]?)\s+\((\d+)%\)(?:\s*·\s*(.*))?$/);
  if (!m) {
    return null;
  }
  return {
    usedText: m[1],
    windowText: m[2],
    pct: Math.max(0, Math.min(100, Number(m[3]) || 0)),
    advisory: m[4] || "",
  };
}

function buildInfoCard(text, { kind = "info" } = {}) {
  const normalizedText = String(text || "").trim();
  const title = kind === "progress"
    ? "⏳ 处理中"
    : kind === "success"
      ? "✅ 已完成"
      : kind === "error"
        ? "❌ 处理失败"
        : "💬 提示";
  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: `**${title}**\n\n${normalizedText}`,
          text_size: "normal",
        },
      ],
    },
  };
}

function resolveAgentMeta(backend) {
  const normalized = String(backend || process.env.AGENT_BRIDGE_BACKEND || "codex").toLowerCase();
  const known = {
    codex: { name: "Codex", icon: "🤖" },
    opencode: { name: "OpenCode", icon: "⚡" },
    claude: { name: "Claude", icon: "🧠" },
    chuang: { name: "Chuang", icon: "🛰️" },
    "chuang-os": { name: "Chuang OS", icon: "🚀" },
    gemini: { name: "Gemini CLI", icon: "✦" },
    antigravity: { name: "Antigravity CLI", icon: "🚀" },
  };
  return known[normalized] || { name: normalized || "未知", icon: "❓", unknown: true };
}

function buildAgentLine(backend) {
  const meta = resolveAgentMeta(backend);
  if (meta.unknown) {
    return `**${meta.icon} 当前智能体**：未识别（标识：${escapeCardMarkdown(meta.name)}）\n仅支持 codex / opencode / claude / chuang / chuang-os / gemini / antigravity`;
  }
  return `**${meta.icon} 当前智能体**：${meta.name} 桥`;
}

function buildWelcomeCard({
  backend = "",
  projectsRoot = "~/projects",
  noticeText = "",
} = {}) {
  const elements = [];
  if (typeof noticeText === "string" && noticeText.trim()) {
    elements.push({
      tag: "markdown",
      content: `✅ ${escapeCardMarkdown(noticeText.trim())}`,
      text_size: "notation",
    });
  }

  elements.push(
    { tag: "markdown", content: buildAgentLine(backend), text_size: "normal" },
    {
      tag: "markdown",
      content: `尚未绑定项目。请直接发送：\n\`/bind ${escapeCardMarkdown(projectsRoot)}/项目文件夹\``,
      text_size: "normal",
    },
    {
      tag: "markdown",
      content: `📌 也可以只填写文件夹名，自动补全到 \`${escapeCardMarkdown(projectsRoot)}/文件夹名\``,
      text_size: "notation",
    },
    {
      tag: "markdown",
      content: "🧭 首次部署提示：看到此卡说明消息长连接已连通；若按钮、群聊或附件异常，请核对 README 顶部的“飞书应用必备配置”。",
      text_size: "notation",
    }
  );

  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
      summary: { content: "👋 欢迎使用" },
    },
    header: {
      title: { tag: "plain_text", content: "👋 欢迎使用 Agent Bridge 飞书桥" },
      template: "indigo",
    },
    body: { elements },
  };
}

function withCardThreadScope(card, threadKey) {
  if (!threadKey) return card;
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.value?.kind) node.value.threadKey = threadKey;
    for (const value of Object.values(node)) visit(value);
  };
  visit(card);
  return card;
}

function buildStatusPanelCard({
  workspaceRoot,
  codexParams,
  modelOptions,
  effortOptions,
  threadId,
  currentThread,
  recentThreads,
  totalThreadCount,
  status,
  noticeText = "",
  backend = "",
  quickCommandOptions = [],
  threadKey = "",
}) {
  const isRunning = status?.code === "running";
  const currentThreadStatusText = status?.code === "running"
    ? "🟡 运行中"
    : status?.code === "approval"
      ? "🟠 等待授权"
      : "";
  const shouldShowAllThreadsButton = Number(totalThreadCount || 0) > 3;
  const threadRows = [];
  const current = threadId ? (currentThread || { id: threadId }) : null;
  if (current) {
    threadRows.push({
      isCurrent: true,
      thread: current,
    });
  }
  for (const thread of (recentThreads || [])) {
    threadRows.push({
      isCurrent: false,
      thread,
    });
  }

  const elements = [];
  if (typeof noticeText === "string" && noticeText.trim()) {
    elements.push({
      tag: "markdown",
      content: `✅ ${escapeCardMarkdown(noticeText.trim())}`,
      text_size: "notation",
    });
  }

  elements.push({
    tag: "markdown",
    content: [
      buildAgentLine(backend),
      `**📁 当前项目**：\`${escapeCardMarkdown(workspaceRoot)}\``,
    ].join("\n"),
    text_size: "normal",
  });
  elements.push({
    tag: "column_set",
    flex_mode: "none",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "top",
        elements: [
          buildModelSelectElement(codexParams, modelOptions),
        ],
      },
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "top",
        elements: [
          buildEffortSelectElement(codexParams, effortOptions),
        ],
      },
    ],
  });

  const quickOptions = normalizeSelectOptions(quickCommandOptions);
  if (quickOptions.length) {
    elements.push({
      tag: "select_static",
      placeholder: { tag: "plain_text", content: "⚡ 快捷指令…" },
      options: quickOptions,
      value: buildPanelActionValue("quick_command"),
    });
  }
  elements.push({ tag: "hr" });

  if (threadRows.length) {
    elements.push({
      tag: "markdown",
      content: `**线程列表**（${threadRows.length}）`,
      text_size: "notation",
    });
    threadRows.forEach((row, index) => {
      if (index > 0) {
        elements.push({ tag: "hr" });
      }
      elements.push(buildThreadRow({
        thread: row.thread,
        isCurrent: row.isCurrent,
        currentThreadStatusText,
      }));
    });
  } else {
    elements.push({
      tag: "markdown",
      content: "**线程列表**\n暂无历史线程",
      text_size: "notation",
    });
  }

  const footerColumns = [];
  footerColumns.push(buildFooterButtonColumn({
    text: "➕ 新建线程",
    value: buildPanelActionValue("new_thread"),
    type: "primary",
  }));
  footerColumns.push(buildFooterButtonColumn({
    text: "📋 全部线程",
    value: buildPanelActionValue("open_threads"),
  }));
  if (footerColumns.length) {
    elements.push(
      { tag: "hr" },
      {
        tag: "column_set",
        flex_mode: "none",
        columns: footerColumns,
      }
    );
  }

  return withCardThreadScope({
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    body: {
      elements,
    },
  }, threadKey);
}

function buildThreadPickerCard({ workspaceRoot, threads, currentThreadId, threadKey = "" }) {
  const elements = [
    {
      tag: "markdown",
      content: `**当前项目**：\`${escapeCardMarkdown(workspaceRoot)}\``,
    },
    { tag: "hr" },
    {
      tag: "markdown",
      content: `**线程列表**（${Math.min(threads.length, 8)}）`,
      text_size: "notation",
    },
  ];

  threads.slice(0, 8).forEach((thread, index) => {
    if (index > 0) {
      elements.push({ tag: "hr" });
    }
    const isCurrent = thread.id === currentThreadId;
    elements.push(buildThreadRow({
      thread,
      isCurrent,
      currentThreadStatusText: "",
    }));
  });

  elements.push(
    { tag: "hr" },
    {
      tag: "button",
      text: { tag: "plain_text", content: "新建线程" },
      value: buildPanelActionValue("new_thread"),
    }
  );

  return withCardThreadScope({
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    body: {
      elements,
    },
  }, threadKey);
}

function buildHelpCardText() {
  const sections = [
    [
      "**直接对话**",
      "绑定项目后，直接发普通消息即可继续当前线程。",
    ],
    [
      "**绑定项目**",
      "`/bind 项目名`",
      "把当前会话绑定到本地项目，例如 `/bind chuang-agent` 会自动补全为 `~/projects/chuang-agent`；也可以写完整路径 `/bind /home/xxx/项目`。",
    ],
    [
      "**打开编排控制台**",
      "`/where`",
      "打开编排控制台：切换模型、推理强度、快捷指令、新建/查看线程。",
    ],
    [
      "**查看最近消息**",
      "`/message`",
      "查看当前线程最近几轮对话。",
    ],
    [
      "**查看可用历史线程**",
      "`/workspace`",
      "查看当前项目下的历史线程。",
    ],
    [
      "**新建线程**",
      "`/new`",
      "在当前项目下新建一条线程并切换过去。",
    ],
    [
      "**切换到指定线程**",
      "`/switch 线程ID`",
      "按线程 ID 切换线程。",
    ],
    [
      "**中断运行**",
      "`/stop`",
      "停止当前线程里正在执行的任务。",
    ],
    [
      "**设置模型**",
      "`/model`、`/model 模型名`",
      "查看或设置当前项目使用的模型。",
    ],
    [
      "**设置推理强度**",
      "`/effort`、`/effort 强度`",
      "查看或设置推理强度（低/中/高/极高）。",
    ],
    [
      "**Codex 持久目标（管理员私聊）**",
      "`/goal`、`/goal 目标`、`/goal pause`、`/goal resume`、`/goal clear confirm`",
      "目标只对当前 Codex 线程生效，与模型推理强度独立。",
    ],
    [
      "**发送项目内文件**",
      "`/send 文件路径`",
      "把当前项目里的文件发送到会话。",
    ],
    [
      "**移除会话项目绑定**",
      "`/remove 项目名`",
      "移除指定项目的绑定（不能移除当前项目）。",
    ],
    [
      "**审批请求**",
      "`/approve`、`/reject`",
      "处理智能体发起的审批请求（通常会以卡片形式弹出）。",
    ],
    [
      "**切换运行档**",
      "`/profile`、`/profile main`",
      "切换桥背后的运行档（高级用户）。",
    ],
  ];

  return [
    "**Agent Bridge 飞书桥使用说明**",
    sections.map((section) => section.join("\n")).join("\n\n"),
  ].join("\n\n");
}

function listBoundWorkspaces(binding) {
  const activeWorkspaceRoot = String(binding?.activeWorkspaceRoot || "").trim();
  const threadIdByWorkspaceRoot = binding?.threadIdByWorkspaceRoot
    && typeof binding.threadIdByWorkspaceRoot === "object"
    ? binding.threadIdByWorkspaceRoot
    : {};
  const workspaceRoots = new Set(Object.keys(threadIdByWorkspaceRoot));
  if (activeWorkspaceRoot) {
    workspaceRoots.add(activeWorkspaceRoot);
  }

  return [...workspaceRoots]
    .map((workspaceRoot) => String(workspaceRoot || "").trim())
    .filter(Boolean)
    .sort((left, right) => left.localeCompare(right))
    .map((workspaceRoot) => ({
      workspaceRoot,
      isActive: workspaceRoot === activeWorkspaceRoot,
      threadId: String(threadIdByWorkspaceRoot[workspaceRoot] || "").trim(),
    }));
}

function buildWorkspaceBindingsCard(items) {
  const elements = [
    {
      tag: "markdown",
      content: `**会话绑定项目**（${items.length}）`,
      text_size: "normal",
    },
  ];

  items.forEach((item, index) => {
    if (index > 0) {
      elements.push({ tag: "hr" });
    }
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 5,
          vertical_align: "top",
          elements: [
            {
              tag: "markdown",
              content: [
                `${item.isActive ? "🟢 当前项目" : "⚪ 已绑定项目"}`,
                `\`${escapeCardMarkdown(item.workspaceRoot)}\``,
                item.threadId ? "" : "线程：未关联",
              ].filter(Boolean).join("\n"),
              text_size: "notation",
            },
          ],
        },
        {
          tag: "column",
          width: "auto",
          vertical_align: "center",
          elements: item.isActive
            ? [
              {
                tag: "column_set",
                flex_mode: "none",
                columns: [
                  {
                    tag: "column",
                    width: "auto",
                    elements: [
                      {
                        tag: "button",
                        text: { tag: "plain_text", content: "线程列表" },
                        type: "primary",
                        value: buildWorkspaceActionValue("status", item.workspaceRoot),
                      },
                    ],
                  },
                  {
                    tag: "column",
                    width: "auto",
                    elements: [
                      {
                        tag: "button",
                        text: { tag: "plain_text", content: "当前" },
                        type: "default",
                        disabled: true,
                      },
                    ],
                  },
                ],
              },
            ]
            : [
              {
                tag: "column_set",
                flex_mode: "none",
                columns: [
                  {
                    tag: "column",
                    width: "auto",
                    elements: [
                      {
                        tag: "button",
                        text: { tag: "plain_text", content: "移除" },
                        type: "default",
                        value: buildWorkspaceActionValue("remove", item.workspaceRoot),
                      },
                    ],
                  },
                  {
                    tag: "column",
                    width: "auto",
                    elements: [
                      {
                        tag: "button",
                        text: { tag: "plain_text", content: "切换" },
                        type: "primary",
                        value: buildWorkspaceActionValue("switch", item.workspaceRoot),
                      },
                    ],
                  },
                ],
              },
            ],
        },
      ],
    });
  });

  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    body: {
      elements,
    },
  };
}

function buildThreadMessagesSummary({ workspaceRoot, thread, recentMessages, backend = "" }) {
  const agentName = resolveAgentMeta(backend).name;
  const sections = [
    `项目：\`${workspaceRoot}\``,
    `当前线程：${formatThreadLabel(thread)}`,
    "***",
    "**对话记录**",
  ];

  if (!Array.isArray(recentMessages) || recentMessages.length === 0) {
    sections.push("空");
    return sections.join("\n\n");
  }

  const normalizedTranscript = recentMessages.map((message) => (
    message.role === "user"
      ? `😄 **你**\n> ${sanitizeAssistantMarkdown(message.text).replace(/\n/g, "\n> ")}`
      : `🤖 <font color='blue'>**${escapeCardMarkdown(agentName)}**</font>\n> ${sanitizeAssistantMarkdown(message.text).replace(/\n/g, "\n> ")}`
  ));
  sections.push(normalizedTranscript.join("\n\n---\n\n"));
  return sections.join("\n\n");
}

function mergeReplyText(previousText, nextText) {
  if (!previousText) {
    return nextText;
  }
  if (!nextText) {
    return previousText;
  }
  if (previousText === nextText) {
    return previousText;
  }
  if (nextText.startsWith(previousText)) {
    return nextText;
  }
  if (previousText.endsWith(nextText)) {
    return previousText;
  }
  if (previousText.startsWith(nextText)) {
    return previousText;
  }

  const maxOverlap = Math.min(previousText.length, nextText.length);
  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    if (previousText.slice(-overlap) === nextText.slice(0, overlap)) {
      return previousText + nextText.slice(overlap);
    }
  }

  return previousText + nextText;
}


function buildApprovalResolvedCard(approval, backend = "") {
  const agentName = resolveAgentMeta(backend).name;
  const resolutionLabel = approval.resolution === "approved" ? "已批准" : "已拒绝";
  const colorText = approval.resolution === "approved" ? "green" : "red";
  const reasonText = formatApprovalReason(approval?.reason);
  const commandSummary = formatApprovalCommandSummary(approval?.command);
  const commandTarget = formatApprovalCommandTarget(approval?.command);
  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      enable_forward: true,
      update_multi: true,
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: `**${escapeCardMarkdown(agentName)} 授权请求 <font color='${colorText}'>${resolutionLabel}</font>**`,
          text_size: "notation",
        },
        {
          tag: "markdown",
          content: [
            reasonText ? `原因：${escapeCardMarkdown(reasonText)}` : "",
            commandSummary ? `操作摘要：${escapeCardMarkdown(commandSummary)}` : "",
            commandTarget ? `目标位置：${escapeCardMarkdown(commandTarget)}` : "",
          ].filter(Boolean).join("\n"),
          text_size: "normal",
        },
      ],
    },
  };
}

function formatApprovalReason(reason) {
  const normalized = compactApprovalText(reason);
  if (!normalized) {
    return "";
  }
  if (/run\s+this\s+command/i.test(normalized)) {
    return "执行这条命令需要授权";
  }
  return truncateApprovalText(normalized, 140);
}

function formatApprovalCommandSummary(command) {
  const normalized = compactApprovalText(command);
  if (!normalized) {
    return "";
  }
  if (/\bcat\s*>/.test(normalized) || /<<\s*['"]?EOF['"]?/.test(normalized)) {
    return "写入本地文件";
  }
  if (/\b(perl|sed)\b.*\b(-i|-0pi)\b/.test(normalized)) {
    return "修改本地文件内容";
  }
  if (/\bmv\b/.test(normalized)) {
    return "移动或重命名文件";
  }
  if (/\brm\b/.test(normalized)) {
    return "删除文件或目录";
  }
  if (/\/bin\/(?:zsh|bash|sh)\s+-lc/.test(normalized)) {
    return "执行本地 shell 命令";
  }
  return truncateApprovalText(normalized, 90);
}

function formatApprovalCommandTarget(command) {
  const normalized = normalizeApprovalCommand(command);
  if (!normalized) {
    return "";
  }
  const dirMatch = normalized.match(/(?:^|[\s;])dir=\\?"([^"\n]+)\\?"/);
  if (dirMatch?.[1]) {
    return formatApprovalTargetDisplay(dirMatch[1]);
  }
  const fileMatch = normalized.match(/(?:^|[\s;])file=\\?"([^"\n]+)\\?"/);
  if (fileMatch?.[1]) {
    return formatApprovalTargetDisplay(fileMatch[1]);
  }
  const absoluteMatch = normalized.match(/\/Users\/[^"'\n]+/);
  if (absoluteMatch?.[0]) {
    return formatApprovalTargetDisplay(absoluteMatch[0]);
  }
  return "";
}

function formatApprovalCommandPreview(command) {
  const normalized = compactApprovalText(command);
  if (!normalized) {
    return "";
  }
  return truncateApprovalText(normalized, 160);
}

function normalizeApprovalCommand(command) {
  return typeof command === "string" ? command.trim() : "";
}

function compactApprovalText(value) {
  return normalizeApprovalCommand(value)
    .replace(/\\"/g, "\"")
    .replace(/\\'/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanApprovalPath(value) {
  return String(value || "")
    .replace(/\\"/g, "\"")
    .replace(/\\+$/g, "")
    .trim();
}

function formatApprovalTargetDisplay(value) {
  const cleaned = cleanApprovalPath(value);
  return truncateApprovalText(cleaned, 160);
}

function truncateApprovalText(value, maxLength) {
  const normalized = String(value || "").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd()}...`;
}

function formatThreadLabel(thread) {
  if (!thread) {
    return "";
  }

  const title = typeof thread.title === "string" ? thread.title.trim() : "";
  if (!title) {
    return "未命名线程";
  }
  return truncateDisplayText(title, 50);
}

function formatThreadIdLine(thread) {
  const threadId = normalizeIdentifier(thread?.id);
  if (!threadId) {
    return "";
  }
  return `线程ID：\`${escapeCardMarkdown(threadId)}\``;
}

function buildThreadRow({ thread, isCurrent = false, currentThreadStatusText = "" }) {
  const title = escapeCardMarkdown(formatThreadLabel(thread));
  const preview = escapeCardMarkdown(summarizeThreadPreview(thread));
  const threadIdLine = formatThreadIdLine(thread);
  const statusLine = isCurrent && currentThreadStatusText
    ? `状态：${escapeCardMarkdown(currentThreadStatusText)}`
    : "";
  const actionText = isCurrent ? "当前" : "切换";
  const actionType = isCurrent ? "default" : "primary";

  return {
    tag: "column_set",
    flex_mode: "none",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "center",
        elements: [
          {
            tag: "markdown",
            content: [
              `**${title}**`,
              preview,
              threadIdLine,
              statusLine,
            ].filter(Boolean).join("\n"),
            text_size: "notation",
          },
        ],
      },
      {
        tag: "column",
        width: "auto",
        vertical_align: "center",
        elements: [
          {
            tag: "button",
            text: { tag: "plain_text", content: actionText },
            type: actionType,
            value: buildThreadActionValue("switch", normalizeIdentifier(thread?.id)),
          },
        ],
      },
    ],
  };
}

function truncateDisplayText(text, maxLength) {
  const input = String(text || "");
  const chars = Array.from(input);
  if (!Number.isFinite(maxLength) || maxLength <= 0 || chars.length <= maxLength) {
    return input;
  }
  return `${chars.slice(0, maxLength).join("")}...`;
}

function buildPanelActionValue(action) {
  return {
    kind: "panel",
    action,
  };
}

function buildFooterButtonColumn({ text, value, type = "", actionType = "" }) {
  const button = {
    tag: "button",
    text: { tag: "plain_text", content: text },
    value,
  };
  if (type) {
    button.type = type;
  }
  if (actionType) {
    button.action_type = actionType;
  }
  return {
    tag: "column",
    width: "auto",
    elements: [button],
  };
}

function buildFormSubmitButton({ name, text, value, type = "" }) {
  const button = {
    tag: "button",
    name,
    action_type: "form_submit",
    text: { tag: "plain_text", content: text },
    value,
  };
  if (type) {
    button.type = type;
  }
  return button;
}

function buildModelSelectElement(codexParams, modelOptions) {
  const rawOptions = [];
  const seen = new Set();
  for (const option of Array.isArray(modelOptions) ? modelOptions : []) {
    const label = String(option?.label || option?.value || "").trim();
    const value = String(option.value || "").trim();
    if (!label || !value || seen.has(value)) {
      continue;
    }
    seen.add(value);
    rawOptions.push({ label, value });
  }
  const options = normalizeSelectOptions(rawOptions);
  const selectedValue = String(codexParams?.model || "").trim();
  const initialOption = findOptionByValue(options, selectedValue);
  return {
    tag: "select_static",
    placeholder: {
      tag: "plain_text",
      content: `选择模型（当前：${initialOption?.text?.content || formatCodexParam(codexParams?.model)}）`,
    },
    options,
    initial_option: initialOption?.value || undefined,
    value: buildPanelActionValue("set_model"),
  };
}

function buildEffortSelectElement(codexParams, effortOptions) {
  const options = normalizeSelectOptions(effortOptions);
  if (!options.length) {
    return {
      tag: "markdown",
      content: "当前模型没有可用推理强度",
      text_size: "notation",
    };
  }
  const selectedValue = String(codexParams?.effort || "").trim();
  const initialOption = findOptionByValue(options, selectedValue);
  return {
    tag: "select_static",
    placeholder: {
      tag: "plain_text",
      content: `选择推理强度（当前：${formatCodexParam(codexParams?.effort)}）`,
    },
    options,
    initial_option: initialOption?.value || undefined,
    value: buildPanelActionValue("set_effort"),
  };
}

function normalizeSelectOptions(input) {
  if (!Array.isArray(input)) {
    return [];
  }
  const options = [];
  for (const item of input) {
    const label = truncateDisplayText(String(item?.label || item?.value || "").trim(), 60);
    const value = String(item?.value || "").trim();
    if (!label || !value) {
      continue;
    }
    options.push({
      text: { tag: "plain_text", content: label },
      value,
    });
  }
  return options.slice(0, 100);
}

function findOptionByValue(options, selectedValue) {
  const normalized = String(selectedValue || "").trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  return options.find((option) => String(option?.value || "").trim().toLowerCase() === normalized) || null;
}

function buildThreadActionValue(action, threadId) {
  return {
    kind: "thread",
    action,
    threadId,
  };
}

function buildWorkspaceActionValue(action, workspaceRoot) {
  return {
    kind: "workspace",
    action,
    workspaceRoot,
  };
}

function summarizeThreadPreview(thread) {
  const updated = formatRelativeTimestamp(thread?.updatedAt);
  return updated ? `更新时间：${updated}` : "更新时间：未知";
}

function formatRelativeTimestamp(value) {
  const timestamp = Number(value || 0);
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return "";
  }
  const seconds = Math.max(0, Math.floor(Date.now() / 1000 - timestamp));
  if (seconds < 60) {
    return `${seconds} 秒前`;
  }
  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)} 分钟前`;
  }
  if (seconds < 86400) {
    return `${Math.floor(seconds / 3600)} 小时前`;
  }
  return `${Math.floor(seconds / 86400)} 天前`;
}

function buildCardToast(text) {
  return buildCardResponse({ toast: text });
}

function buildCardResponse({ toast, card }) {
  const response = {};
  if (toast) {
    response.toast = {
      type: "info",
      content: toast,
    };
  }
  if (card) {
    response.card = {
      type: "raw",
      data: card,
    };
  }
  return response;
}


function escapeCardMarkdown(text) {
  const input = String(text || "");
  return input
    .replace(/\\/g, "\\\\")
    .replace(/([`*_{}\[\]()#+.!|>~])/g, "\\$1");
}

function normalizeIdentifier(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function formatCodexParam(value) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || "默认";
}

function buildModelInfoText(workspaceRoot, current, availableModelsResult) {
  const model = current?.model || "默认";
  const effort = current?.effort || "默认";
  const modelLines = buildAvailableModelLines(availableModelsResult, { limit: 60, moreHint: "/model update" });
  const canLoadModels = !availableModelsResult?.error;
  return [
    `当前项目：\`${workspaceRoot}\``,
    `模型：${model}`,
    `推理强度：${effort}`,
    "",
    ...modelLines,
    "",
    "用法：",
    "`/model`",
    "`/model update`",
    "`/model <modelId>`",
    canLoadModels ? "" : "提示：当前无法拉取模型列表，设置模型会被拒绝。",
  ].join("\n");
}

function buildEffortInfoText(workspaceRoot, current, availableModelsResult) {
  const model = current?.model || "默认";
  const effort = current?.effort || "默认";
  const effectiveModel = resolveEffectiveModelForEffort(
    availableModelsResult?.models || [],
    current?.model || ""
  );
  const effortLines = buildAvailableEffortLines(effectiveModel, availableModelsResult);
  return [
    `当前项目：\`${workspaceRoot}\``,
    `模型：${model}`,
    `推理强度：${effort}`,
    "",
    ...effortLines,
    "",
    "用法：",
    "`/effort`",
    "`/model update`",
    "`/effort <low|medium|high|xhigh|max|ultra>`",
  ].join("\n");
}

function buildModelListText(workspaceRoot, availableModelsResult, { refreshed = false } = {}) {
  const cacheMeta = buildCacheMetaLine(availableModelsResult, { refreshed });
  const lines = [
    `当前项目：\`${workspaceRoot}\``,
    cacheMeta,
    "",
    "**可用模型**",
  ];
  lines.push(...buildAvailableModelLines(availableModelsResult, { limit: 60 }));
  lines.push("", "用法：", "`/model update`", "`/model <modelId>`");
  return lines.join("\n");
}

function buildModelValidationErrorText(workspaceRoot, rawModel, models) {
  const suggestions = suggestModels(models, rawModel, 3);
  const lines = [
    `当前项目：\`${workspaceRoot}\``,
    "",
    `未找到可用模型：\`${normalizeText(rawModel)}\``,
  ];
  if (suggestions.length) {
    lines.push("", "你可能想设置：");
    for (const item of suggestions) {
      lines.push(`- \`${item.model}\``);
    }
  }
  lines.push("", "请执行 `/model` 查看可用模型。");
  return lines.join("\n");
}

function buildEffortListText(workspaceRoot, current, availableModelsResult, { refreshed = false } = {}) {
  const effectiveModel = resolveEffectiveModelForEffort(
    availableModelsResult?.models || [],
    current?.model || ""
  );
  const cacheMeta = buildCacheMetaLine(availableModelsResult, { refreshed });
  const lines = [
    `当前项目：\`${workspaceRoot}\``,
    cacheMeta,
    `当前模型：\`${effectiveModel?.model || current?.model || "默认"}\``,
    "",
    "**可用推理强度**",
    ...buildAvailableEffortLines(effectiveModel, availableModelsResult),
    "",
    "用法：",
    "`/effort`",
    "`/model update`",
    "`/effort <low|medium|high|xhigh|max|ultra>`",
  ];
  return lines.join("\n");
}

function buildEffortValidationErrorText(workspaceRoot, modelEntry, rawEffort) {
  const supportedLines = buildAvailableEffortLines(modelEntry, { models: [modelEntry], error: "" });
  return [
    `当前项目：\`${workspaceRoot}\``,
    `当前模型：\`${modelEntry?.model || "未知"}\``,
    "",
    `该模型不支持推理强度：\`${normalizeText(rawEffort)}\``,
    "",
    "可用推理强度：",
    ...supportedLines,
    "",
    "请执行 `/effort` 查看可用推理强度。",
  ].join("\n");
}

function buildAvailableModelLines(availableModelsResult, { limit = 10, moreHint = "/model update" } = {}) {
  if (availableModelsResult?.error) {
    return [`获取可用模型失败：${availableModelsResult.error}`];
  }
  const models = Array.isArray(availableModelsResult?.models) ? availableModelsResult.models : [];
  if (!models.length) {
    return ["暂无可用模型。"];
  }

  const lines = [`共 ${models.length} 个模型：`];
  const prefix = availableModelsResult.routePrefix;
  const display = models.slice(0, Math.max(1, limit));
  if (prefix) {
    // Keep canonical IDs copyable for /model. Group only this bot's actual routes.
    const gateway = prefix === "magpie" ? "Magpie" : prefix;
    const groups = new Map([["OpenAI 官方", []], [gateway, []], ["独立直连", []]]);
    for (const item of display) {
      const group = item.model.startsWith("openai/") ? "OpenAI 官方"
        : item.model.startsWith(`${prefix}/`) ? gateway : "独立直连";
      groups.get(group).push(item);
    }
    for (const [title, entries] of groups) {
      if (!entries.length) continue;
      lines.push("", `**${title}**`);
      for (const item of entries) lines.push(`- \`${item.model}\`${item.isDefault ? "（默认）" : ""}`);
    }
  } else {
    for (const item of display) lines.push(`- \`${item.model}\``);
  }
  if (models.length > display.length) {
    lines.push(`- ... 还有 ${models.length - display.length} 个，执行 \`${moreHint}\` 查看全部`);
  }
  return lines;
}

function buildAvailableEffortLines(effectiveModel, availableModelsResult) {
  if (availableModelsResult?.error) {
    return [`获取可用推理强度失败：${availableModelsResult.error}`];
  }
  if (!effectiveModel) {
    return ["暂无可用推理强度（未解析到可用模型）。"];
  }
  const supported = Array.isArray(effectiveModel.supportedReasoningEfforts)
    ? effectiveModel.supportedReasoningEfforts
    : [];
  if (supported.length) {
    return supported.map((effort) => `- \`${effort}\``);
  }
  const defaultEffort = normalizeText(effectiveModel.defaultReasoningEffort);
  if (defaultEffort) {
    return [`- \`${defaultEffort}\``];
  }
  return ["该模型未声明可用推理强度。"];
}

function buildCacheMetaLine(availableModelsResult, { refreshed = false } = {}) {
  const source = availableModelsResult?.source || "";
  const updatedAt = normalizeText(availableModelsResult?.updatedAt);
  const warning = normalizeText(availableModelsResult?.warning);
  let sourceLabel = "来源：未知";
  if (source === "cache") {
    sourceLabel = "来源：本地缓存";
  } else if (source === "live") {
    sourceLabel = "来源：实时拉取";
  } else if (source === "refresh") {
    sourceLabel = "来源：强制刷新";
  }
  const timeLabel = updatedAt ? `，更新时间：${updatedAt}` : "";
  const refreshLabel = refreshed ? "（已执行刷新）" : "";
  const warningLabel = warning ? `\n提示：${warning}` : "";
  return `${sourceLabel}${timeLabel}${refreshLabel}${warningLabel}`;
}

function suggestModels(models, rawInput, limit = 3) {
  const query = normalizeText(rawInput).toLowerCase();
  if (!query) {
    return models.slice(0, limit);
  }
  const startsWith = [];
  const includes = [];
  for (const item of models) {
    const model = normalizeText(item.model).toLowerCase();
    const id = normalizeText(item.id).toLowerCase();
    if (model.startsWith(query) || id.startsWith(query)) {
      startsWith.push(item);
      continue;
    }
    if (model.includes(query) || id.includes(query)) {
      includes.push(item);
    }
  }
  const merged = [...startsWith, ...includes];
  if (merged.length >= limit) {
    return merged.slice(0, limit);
  }
  const seen = new Set(merged.map((item) => normalizeText(item.model).toLowerCase()));
  for (const item of models) {
    const key = normalizeText(item.model).toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    merged.push(item);
    seen.add(key);
    if (merged.length >= limit) {
      break;
    }
  }
  return merged;
}

module.exports = {
  buildApprovalCard,
  buildApprovalResolvedCard,
  buildAssistantReplyCard,
  buildCardResponse,
  buildCardToast,
  buildHelpCardText,
  buildInfoCard,
  buildModelInfoText,
  buildModelListText,
  buildModelValidationErrorText,
  buildStatusPanelCard,
  buildEffortInfoText,
  buildEffortListText,
  buildEffortValidationErrorText,
  buildThreadMessagesSummary,
  buildThreadPickerCard,
  buildWorkspaceBindingsCard,
  buildWelcomeCard,
  resolveAgentMeta,
  listBoundWorkspaces,
  buildAssistantReplyFooterElements,
  parseContextTextForProgress,
  mergeReplyText,
};
