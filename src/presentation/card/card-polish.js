"use strict";

const MAX_MODEL_TAG_LENGTH = 22;
const MAX_HEADER_TAGS = 3;
const HIGH_CONTEXT_THRESHOLD_PCT = 70;
const READ_ONLY_ACCESS_MODES = new Set(["group-readonly", "bot-relay"]);

const STREAMING_CONFIG = Object.freeze({
  print_frequency_ms: Object.freeze({
    default: 50,
    android: 50,
    ios: 50,
    pc: 50,
  }),
  print_step: Object.freeze({
    default: 2,
    android: 2,
    ios: 2,
    pc: 2,
  }),
  print_strategy: "fast",
});

/**
 * Strip provider prefixes (e.g. "magpie/5yuan/", "openai/") and trim to <=22 chars.
 */
function formatShortModelTag(model) {
  if (typeof model !== "string") {
    return "";
  }
  const cleaned = model.trim().replace(/\/+$/, "");
  if (!cleaned) {
    return "";
  }
  const segments = cleaned.split("/").map((part) => part.trim()).filter(Boolean);
  const shortName = segments.length > 0 ? segments[segments.length - 1] : cleaned;
  if (shortName.length <= MAX_MODEL_TAG_LENGTH) {
    return shortName;
  }
  const truncated = shortName
    .slice(0, MAX_MODEL_TAG_LENGTH - 1)
    .replace(/[-_.\s]+$/, "");
  return `${truncated || shortName.slice(0, MAX_MODEL_TAG_LENGTH - 1)}…`;
}

function createTextTag(content, color) {
  return {
    tag: "text_tag",
    text: {
      tag: "plain_text",
      content,
    },
    color,
  };
}

/**
 * Build up to 3 Feishu Card JSON 2.0 header text_tag objects.
 */
function buildHeaderTags({
  model = "",
  effort = "",
  cachePct = null,
  accessMode = "",
} = {}) {
  const tags = [];
  const modelTag = formatShortModelTag(model);
  const effortText = typeof effort === "string" ? effort.trim() : "";
  const normalizedAccessMode = typeof accessMode === "string"
    ? accessMode.trim().toLowerCase()
    : "";
  const isReadOnly = READ_ONLY_ACCESS_MODES.has(normalizedAccessMode);
  let readOnlyAdded = false;

  if (modelTag) {
    tags.push(createTextTag(modelTag, "blue"));
  }

  if (effortText) {
    tags.push(createTextTag(effortText, "purple"));
  } else if (isReadOnly) {
    tags.push(createTextTag("只读", "orange"));
    readOnlyAdded = true;
  }

  if (typeof cachePct === "number" && Number.isFinite(cachePct) && cachePct > 0) {
    tags.push(createTextTag(`缓存 ${Math.round(cachePct)}%`, "green"));
  } else if (isReadOnly && !readOnlyAdded) {
    tags.push(createTextTag("只读", "orange"));
  }

  return tags.slice(0, MAX_HEADER_TAGS);
}

/**
 * Build a valid Feishu Card JSON 2.0 header object.
 */
function buildCardKitHeader({
  title = "",
  subtitle = "",
  template = "indigo",
  tags = [],
} = {}) {
  const subtitleText = typeof subtitle === "string" ? subtitle.trim() : "";
  const validTags = Array.isArray(tags) ? tags.filter(Boolean).slice(0, MAX_HEADER_TAGS) : [];
  const resolvedTemplate = typeof template === "string" && template.trim()
    ? template.trim()
    : "indigo";

  return {
    title: {
      tag: "plain_text",
      content: String(title ?? ""),
    },
    template: resolvedTemplate,
    ...(subtitleText ? { subtitle: { tag: "plain_text", content: subtitleText } } : {}),
    ...(validTags.length ? { text_tag_list: validTags } : {}),
  };
}

/**
 * Build compact completed-turn action bar:
 * - p2p: single column_set of small buttons
 * - group: single column_set with one right-aligned overflow menu
 */
function buildCompletedActionBar({
  threadId = "",
  turnId = "",
  chatType = "p2p",
  contextPct = 0,
  exportKey = "",
} = {}) {
  const normalizedThreadId = typeof threadId === "string" ? threadId : String(threadId ?? "");
  const normalizedTurnId = typeof turnId === "string" ? turnId : String(turnId ?? "");
  const normalizedExportKey = typeof exportKey === "string" ? exportKey.trim() : "";
  const isHighContext = typeof contextPct === "number"
    && Number.isFinite(contextPct)
    && contextPct >= HIGH_CONTEXT_THRESHOLD_PCT;

  const actions = [
    {
      label: "🔄 重试",
      type: "default",
      value: {
        kind: "panel",
        action: "retry_last",
        threadId: normalizedThreadId,
        requestId: normalizedTurnId,
      },
    },
    ...(normalizedExportKey
      ? [
          {
            label: "📄 存云文档",
            type: "default",
            value: {
              kind: "panel",
              action: "export_docx",
              threadId: normalizedThreadId,
              requestId: normalizedExportKey,
            },
          },
        ]
      : []),
    {
      label: "🆕 新线程",
      type: isHighContext ? "primary" : "default",
      value: {
        kind: "panel",
        action: "new_thread",
        threadId: normalizedThreadId,
      },
    },
    {
      label: "🎛️ 面板",
      type: "default",
      value: {
        kind: "panel",
        action: "status",
        threadId: normalizedThreadId,
      },
    },
  ];

  if (chatType === "group") {
    // Feishu Card JSON 2.0 expects string values on overflow menu options.
    const options = actions.map((item) => ({
      text: {
        tag: "plain_text",
        content: item.label,
      },
      value: JSON.stringify(item.value),
    }));

    return {
      tag: "column_set",
      flex_mode: "none",
      horizontal_spacing: "8px",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [],
        },
        {
          tag: "column",
          width: "auto",
          horizontal_align: "right",
          vertical_align: "center",
          elements: [
            {
              tag: "overflow",
              width: "default",
              options,
            },
          ],
        },
      ],
    };
  }

  return {
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "8px",
    columns: actions.map((item) => ({
      tag: "column",
      width: "auto",
      vertical_align: "center",
      elements: [
        {
          tag: "button",
          text: {
            tag: "plain_text",
            content: item.label,
          },
          size: "small",
          type: item.type,
          value: item.value,
        },
      ],
    })),
  };
}

/**
 * Build a Feishu Card JSON 2.0 confirm dialog payload.
 */
function buildConfirmDialog({ title = "", text = "" } = {}) {
  return {
    title: {
      tag: "plain_text",
      content: String(title ?? ""),
    },
    text: {
      tag: "plain_text",
      content: String(text ?? ""),
    },
  };
}

module.exports = {
  STREAMING_CONFIG,
  buildCardKitHeader,
  buildHeaderTags,
  buildCompletedActionBar,
  buildConfirmDialog,
  formatShortModelTag,
};
