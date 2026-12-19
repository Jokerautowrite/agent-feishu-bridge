"use strict";

const MAX_TEXT_RUN_LENGTH = 2000;
const MAX_BLOCKS_PER_BATCH = 50;
const MAX_TITLE_LENGTH = 200;

const CODE_LANGUAGE_MAP = Object.freeze({
  plain: 1,
  plaintext: 1,
  text: 1,
  txt: 1,
  bash: 7,
  sh: 7,
  shell: 60,
  css: 12,
  go: 22,
  golang: 22,
  html: 24,
  htm: 24,
  json: 28,
  jsonc: 28,
  js: 30,
  javascript: 30,
  jsx: 30,
  mjs: 30,
  cjs: 30,
  md: 39,
  markdown: 39,
  py: 49,
  python: 49,
  python3: 49,
  rust: 53,
  rs: 53,
  sql: 56,
  ts: 63,
  typescript: 63,
  tsx: 63,
  xml: 66,
  yaml: 67,
  yml: 67,
});

const INLINE_TOKEN_RE = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*\n]+?)\*\*|`([^`\n]+)`/g;
const HEADING_RE = /^(#{1,3})\s+(.*)$/;
const CODE_FENCE_OPEN_RE = /^\s*```([A-Za-z0-9_+#.-]*)\s*$/;
const CODE_FENCE_CLOSE_RE = /^\s*```\s*$/;
const HORIZONTAL_RULE_RE = /^\s*(?:---+|___+|\*\*\*+)\s*$/;
const UNORDERED_LIST_RE = /^\s*[-*]\s+(.*)$/;
const ORDERED_LIST_RE = /^\s*\d+\.\s+(.*)$/;
const BLOCKQUOTE_RE = /^\s*>\s?(.*)$/;

function mapCodeLanguage(lang) {
  const key = String(lang || "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(CODE_LANGUAGE_MAP, key)
    ? CODE_LANGUAGE_MAP[key]
    : 1;
}

function splitLongText(text, maxLen = MAX_TEXT_RUN_LENGTH) {
  const value = typeof text === "string" ? text : "";
  if (value.length === 0) {
    return [];
  }
  if (value.length <= maxLen) {
    return [value];
  }
  const chunks = [];
  let index = 0;
  while (index < value.length) {
    let end = Math.min(index + maxLen, value.length);
    if (end < value.length) {
      const code = value.charCodeAt(end - 1);
      // Avoid splitting a UTF-16 surrogate pair across two text_run elements.
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1;
      }
    }
    if (end <= index) {
      end = Math.min(index + 2, value.length);
    }
    chunks.push(value.slice(index, end));
    index = end;
  }
  return chunks;
}

function cloneTextElementStyle(style) {
  if (!style) {
    return null;
  }
  const copy = {};
  if (style.bold) {
    copy.bold = true;
  }
  if (style.inline_code) {
    copy.inline_code = true;
  }
  if (style.link && style.link.url) {
    copy.link = { url: style.link.url };
  }
  return Object.keys(copy).length > 0 ? copy : null;
}

function pushTextRuns(elements, content, style = null) {
  const chunks = splitLongText(content, MAX_TEXT_RUN_LENGTH);
  for (const chunk of chunks) {
    if (chunk.length === 0) {
      continue;
    }
    const textRun = { content: chunk };
    const clonedStyle = cloneTextElementStyle(style);
    if (clonedStyle) {
      textRun.text_element_style = clonedStyle;
    }
    elements.push({ text_run: textRun });
  }
}

function parseInlineElements(text) {
  const input = typeof text === "string" ? text : "";
  if (input.length === 0) {
    return [];
  }
  const elements = [];
  INLINE_TOKEN_RE.lastIndex = 0;
  let lastIndex = 0;
  let match;
  while ((match = INLINE_TOKEN_RE.exec(input)) !== null) {
    if (match.index > lastIndex) {
      pushTextRuns(elements, input.slice(lastIndex, match.index));
    }
    if (match[1] !== undefined && match[2] !== undefined) {
      pushTextRuns(elements, match[1], { link: { url: match[2] } });
    } else if (match[3] !== undefined) {
      pushTextRuns(elements, match[3], { bold: true });
    } else if (match[4] !== undefined) {
      pushTextRuns(elements, match[4], { inline_code: true });
    }
    lastIndex = INLINE_TOKEN_RE.lastIndex;
  }
  if (lastIndex < input.length) {
    pushTextRuns(elements, input.slice(lastIndex));
  }
  return elements;
}

function isBlockStartLine(line) {
  return (
    CODE_FENCE_OPEN_RE.test(line) ||
    HEADING_RE.test(line) ||
    HORIZONTAL_RULE_RE.test(line) ||
    UNORDERED_LIST_RE.test(line) ||
    ORDERED_LIST_RE.test(line) ||
    BLOCKQUOTE_RE.test(line)
  );
}

function markdownToDocxBlocks(markdown) {
  const normalized = String(markdown || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  if (normalized.trim().length === 0) {
    return [];
  }

  const lines = normalized.split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    const fenceMatch = line.match(CODE_FENCE_OPEN_RE);
    if (fenceMatch) {
      const language = mapCodeLanguage(fenceMatch[1]);
      const codeLines = [];
      i += 1;
      while (i < lines.length && !CODE_FENCE_CLOSE_RE.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && CODE_FENCE_CLOSE_RE.test(lines[i])) {
        i += 1;
      }
      const codeContent = codeLines.join("\n");
      if (codeContent.length > 0) {
        const elements = [];
        pushTextRuns(elements, codeContent);
        blocks.push({
          block_type: 14,
          code: {
            style: { language },
            elements,
          },
        });
      }
      continue;
    }

    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = headingMatch[2].trim();
      const elements = parseInlineElements(content);
      if (elements.length > 0) {
        const fieldName = level === 1 ? "heading1" : level === 2 ? "heading2" : "heading3";
        blocks.push({
          block_type: level + 2,
          [fieldName]: { elements },
        });
      }
      i += 1;
      continue;
    }

    if (HORIZONTAL_RULE_RE.test(line)) {
      blocks.push({
        block_type: 22,
        divider: {},
      });
      i += 1;
      continue;
    }

    const unorderedMatch = line.match(UNORDERED_LIST_RE);
    if (unorderedMatch) {
      const elements = parseInlineElements(unorderedMatch[1].trim());
      if (elements.length > 0) {
        blocks.push({
          block_type: 12,
          bullet: { elements },
        });
      }
      i += 1;
      continue;
    }

    const orderedMatch = line.match(ORDERED_LIST_RE);
    if (orderedMatch) {
      const elements = parseInlineElements(orderedMatch[1].trim());
      if (elements.length > 0) {
        blocks.push({
          block_type: 13,
          ordered: { elements },
        });
      }
      i += 1;
      continue;
    }

    const quoteMatch = line.match(BLOCKQUOTE_RE);
    if (quoteMatch) {
      const elements = parseInlineElements(quoteMatch[1].trim());
      if (elements.length > 0) {
        blocks.push({
          block_type: 15,
          quote: { elements },
        });
      }
      i += 1;
      continue;
    }

    const paragraphLines = [line.trim()];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim().length > 0 &&
      !isBlockStartLine(lines[i])
    ) {
      paragraphLines.push(lines[i].trim());
      i += 1;
    }
    const paragraphText = paragraphLines.join("\n").trim();
    const elements = parseInlineElements(paragraphText);
    if (elements.length > 0) {
      blocks.push({
        block_type: 2,
        text: { elements },
      });
    }
  }

  return blocks;
}

async function grantPermissionBestEffort(feishuAdapter, encodedDocId, memberType, memberId, perm) {
  try {
    const response = await feishuAdapter.request({
      url: `/open-apis/drive/v1/permissions/${encodedDocId}/members?type=docx&need_notification=false`,
      method: "POST",
      data: {
        member_type: memberType,
        member_id: memberId,
        perm,
      },
    });
    if (!response || Number(response.code) !== 0) {
      console.warn(
        `[docx-export] permission grant failed for ${memberType} (${memberId}): code=${response?.code} msg=${response?.msg || "unknown"}`
      );
    }
  } catch (error) {
    console.warn(
      `[docx-export] permission grant error for ${memberType} (${memberId}): ${error?.message || error}`
    );
  }
}

async function exportMarkdownToFeishuDocx(
  feishuAdapter,
  { title, markdown, chatId = "", openId = "", maxBlocksPerBatch = MAX_BLOCKS_PER_BATCH } = {}
) {
  if (!feishuAdapter || typeof feishuAdapter.request !== "function") {
    throw new Error("exportMarkdownToFeishuDocx requires a feishuAdapter with request()");
  }

  const cleanTitle = String(title || "").trim().slice(0, MAX_TITLE_LENGTH) || "Untitled Document";
  const parsedBatchSize = Math.floor(Number(maxBlocksPerBatch));
  const batchSize = Number.isFinite(parsedBatchSize) && parsedBatchSize > 0
    ? Math.min(MAX_BLOCKS_PER_BATCH, parsedBatchSize)
    : MAX_BLOCKS_PER_BATCH;
  const blocks = markdownToDocxBlocks(markdown);

  const createResponse = await feishuAdapter.request({
    url: "/open-apis/docx/v1/documents",
    method: "POST",
    data: { title: cleanTitle },
  });
  if (!createResponse || Number(createResponse.code) !== 0) {
    throw new Error(
      `Feishu docx create failed (code=${createResponse?.code}, msg=${createResponse?.msg || "unknown"})`
    );
  }
  const documentId =
    createResponse?.data?.document?.document_id ||
    createResponse?.data?.document_id ||
    "";
  if (!documentId || typeof documentId !== "string") {
    throw new Error("Feishu docx create succeeded without returning document_id");
  }

  const encodedDocId = encodeURIComponent(documentId);
  for (let offset = 0; offset < blocks.length; offset += batchSize) {
    const batch = blocks.slice(offset, offset + batchSize);
    const appendResponse = await feishuAdapter.request({
      url: `/open-apis/docx/v1/documents/${encodedDocId}/blocks/${encodedDocId}/children`,
      method: "POST",
      data: {
        children: batch,
        index: -1,
      },
    });
    if (!appendResponse || Number(appendResponse.code) !== 0) {
      throw new Error(
        `Feishu docx append blocks failed at offset ${offset} (code=${appendResponse?.code}, msg=${appendResponse?.msg || "unknown"})`
      );
    }
  }

  const cleanOpenId = String(openId || "").trim();
  const cleanChatId = String(chatId || "").trim();
  if (cleanOpenId) {
    await grantPermissionBestEffort(feishuAdapter, encodedDocId, "openid", cleanOpenId, "full_access");
  }
  if (cleanChatId) {
    await grantPermissionBestEffort(feishuAdapter, encodedDocId, "openchat", cleanChatId, "view");
  }

  return {
    documentId,
    url: `https://feishu.cn/docx/${documentId}`,
    title: cleanTitle,
    blockCount: blocks.length,
  };
}

module.exports = {
  markdownToDocxBlocks,
  exportMarkdownToFeishuDocx,
};
