#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const {
  markdownToDocxBlocks,
  exportMarkdownToFeishuDocx,
} = require("../src/infra/feishu/docx-export");

function createMockAdapter(handler) {
  const calls = [];
  return {
    calls,
    async request(options) {
      calls.push(options);
      return handler(options, calls.length - 1);
    },
  };
}

function testHeadingsAndStructuralBlocks() {
  const md = [
    "# Heading One",
    "## Heading Two",
    "### Heading Three",
    "- Bullet dash",
    "* Bullet star",
    "1. First item",
    "2. Second item",
    "> Quoted line",
    "---",
    "Simple paragraph",
  ].join("\n");

  const blocks = markdownToDocxBlocks(md);
  assert.strictEqual(blocks.length, 10);

  assert.deepStrictEqual(blocks[0], {
    block_type: 3,
    heading1: { elements: [{ text_run: { content: "Heading One" } }] },
  });
  assert.deepStrictEqual(blocks[1], {
    block_type: 4,
    heading2: { elements: [{ text_run: { content: "Heading Two" } }] },
  });
  assert.deepStrictEqual(blocks[2], {
    block_type: 5,
    heading3: { elements: [{ text_run: { content: "Heading Three" } }] },
  });
  assert.deepStrictEqual(blocks[3], {
    block_type: 12,
    bullet: { elements: [{ text_run: { content: "Bullet dash" } }] },
  });
  assert.deepStrictEqual(blocks[4], {
    block_type: 12,
    bullet: { elements: [{ text_run: { content: "Bullet star" } }] },
  });
  assert.deepStrictEqual(blocks[5], {
    block_type: 13,
    ordered: { elements: [{ text_run: { content: "First item" } }] },
  });
  assert.deepStrictEqual(blocks[6], {
    block_type: 13,
    ordered: { elements: [{ text_run: { content: "Second item" } }] },
  });
  assert.deepStrictEqual(blocks[7], {
    block_type: 15,
    quote: { elements: [{ text_run: { content: "Quoted line" } }] },
  });
  assert.deepStrictEqual(blocks[8], {
    block_type: 22,
    divider: {},
  });
  assert.deepStrictEqual(blocks[9], {
    block_type: 2,
    text: { elements: [{ text_run: { content: "Simple paragraph" } }] },
  });
}

function testCodeBlockLanguageMappings() {
  const cases = [
    ["js", 30],
    ["ts", 63],
    ["py", 49],
    ["bash", 7],
    ["json", 28],
    ["sql", 56],
    ["go", 22],
    ["rust", 53],
    ["yaml", 67],
    ["html", 24],
    ["css", 12],
    ["md", 39],
    ["plain", 1],
    ["unknownlang", 1],
    ["", 1],
  ];

  for (const [lang, expected] of cases) {
    const md = `\`\`\`${lang}\nline 1\nline 2\n\`\`\``;
    const blocks = markdownToDocxBlocks(md);
    assert.strictEqual(blocks.length, 1, `expected 1 block for lang=${lang}`);
    assert.strictEqual(blocks[0].block_type, 14);
    assert.strictEqual(blocks[0].code.style.language, expected, `wrong enum for lang=${lang}`);
    assert.deepStrictEqual(blocks[0].code.elements, [
      { text_run: { content: "line 1\nline 2" } },
    ]);
  }
}

function testInlineFormatting() {
  const md = "Start **bold text**, then `inline_code()`, and [Docs](https://example.com/guide). Keep [bad](javascript:alert(1)).";
  const blocks = markdownToDocxBlocks(md);
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(blocks[0].block_type, 2);
  assert.deepStrictEqual(blocks[0].text.elements, [
    { text_run: { content: "Start " } },
    { text_run: { content: "bold text", text_element_style: { bold: true } } },
    { text_run: { content: ", then " } },
    { text_run: { content: "inline_code()", text_element_style: { inline_code: true } } },
    { text_run: { content: ", and " } },
    { text_run: { content: "Docs", text_element_style: { link: { url: "https://example.com/guide" } } } },
    { text_run: { content: ". Keep [bad](javascript:alert(1))." } },
  ]);
}

function testOversizedTextRunAndEmptyGuards() {
  assert.deepStrictEqual(markdownToDocxBlocks(""), []);
  assert.deepStrictEqual(markdownToDocxBlocks("   \n\n\t  "), []);
  assert.deepStrictEqual(markdownToDocxBlocks("```js\n```"), []);

  const longWithEmoji = "a".repeat(1999) + "😀" + "b".repeat(2500);
  const blocks = markdownToDocxBlocks(longWithEmoji);
  assert.strictEqual(blocks.length, 1);
  const elements = blocks[0].text.elements;
  assert.ok(elements.length >= 3, `expected >=3 chunks, got ${elements.length}`);
  for (const el of elements) {
    assert.ok(el.text_run.content.length > 0);
    assert.ok(el.text_run.content.length <= 2000);
  }
  assert.strictEqual(elements.map((e) => e.text_run.content).join(""), longWithEmoji);

  // Also ensure no lone surrogate was created at chunk boundaries.
  for (const el of elements) {
    const str = el.text_run.content;
    const last = str.charCodeAt(str.length - 1);
    const first = str.charCodeAt(0);
    assert.ok(!(last >= 0xd800 && last <= 0xdbff), "chunk ended with high surrogate");
    assert.ok(!(first >= 0xdc00 && first <= 0xdfff), "chunk started with low surrogate");
  }

  const longCode = "x".repeat(4500);
  const codeBlocks = markdownToDocxBlocks(`\`\`\`plain\n${longCode}\n\`\`\``);
  assert.strictEqual(codeBlocks.length, 1);
  assert.strictEqual(codeBlocks[0].code.elements.length, 3);
  assert.strictEqual(codeBlocks[0].code.elements[0].text_run.content.length, 2000);
  assert.strictEqual(codeBlocks[0].code.elements[1].text_run.content.length, 2000);
  assert.strictEqual(codeBlocks[0].code.elements[2].text_run.content.length, 500);
}

async function testExportBatchingAndPermissions() {
  const md = Array.from({ length: 125 }, (_, i) => `- item ${i + 1}`).join("\n");
  const adapter = createMockAdapter((options) => {
    if (options.url === "/open-apis/docx/v1/documents") {
      return { code: 0, data: { document: { document_id: "doc_123" } } };
    }
    return { code: 0, data: {} };
  });

  const result = await exportMarkdownToFeishuDocx(adapter, {
    title: "  Weekly Summary  ",
    markdown: md,
    openId: "ou_test_user",
    chatId: "oc_test_chat",
    maxBlocksPerBatch: 100, // should be clamped to 50
  });

  assert.deepStrictEqual(result, {
    documentId: "doc_123",
    url: "https://feishu.cn/docx/doc_123",
    title: "Weekly Summary",
    blockCount: 125,
  });

  assert.strictEqual(adapter.calls.length, 6);
  assert.deepStrictEqual(adapter.calls[0], {
    url: "/open-apis/docx/v1/documents",
    method: "POST",
    data: { title: "Weekly Summary" },
  });

  const batchSizes = adapter.calls.slice(1, 4).map((call) => {
    assert.strictEqual(
      call.url,
      "/open-apis/docx/v1/documents/doc_123/blocks/doc_123/children"
    );
    assert.strictEqual(call.method, "POST");
    assert.strictEqual(call.data.index, -1);
    return call.data.children.length;
  });
  assert.deepStrictEqual(batchSizes, [50, 50, 25]);

  assert.deepStrictEqual(adapter.calls[4], {
    url: "/open-apis/drive/v1/permissions/doc_123/members?type=docx&need_notification=false",
    method: "POST",
    data: {
      member_type: "openid",
      member_id: "ou_test_user",
      perm: "full_access",
    },
  });
  assert.deepStrictEqual(adapter.calls[5], {
    url: "/open-apis/drive/v1/permissions/doc_123/members?type=docx&need_notification=false",
    method: "POST",
    data: {
      member_type: "openchat",
      member_id: "oc_test_chat",
      perm: "view",
    },
  });
}

async function testPermissionFailureToleranceAndFallbackDocId() {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));

  try {
    const adapter = createMockAdapter((options) => {
      if (options.url === "/open-apis/docx/v1/documents") {
        // Fallback response shape without nested `document`.
        return { code: 0, data: { document_id: "doc_fallback_9" } };
      }
      if (options.url.includes("/drive/v1/permissions/")) {
        if (options.data.member_type === "openid") {
          throw new Error("network boom");
        }
        return { code: 1063001, msg: "no permission" };
      }
      return { code: 0, data: {} };
    });

    const result = await exportMarkdownToFeishuDocx(adapter, {
      title: "Report",
      markdown: "# Title\n\nBody",
      openId: "ou_user",
      chatId: "oc_chat",
    });

    assert.deepStrictEqual(result, {
      documentId: "doc_fallback_9",
      url: "https://feishu.cn/docx/doc_fallback_9",
      title: "Report",
      blockCount: 2,
    });
    assert.strictEqual(adapter.calls.length, 4);
    assert.strictEqual(warnings.length, 2);
    assert.match(warnings[0], /network boom/);
    assert.match(warnings[1], /1063001/);
  } finally {
    console.warn = originalWarn;
  }
}

async function testApiErrorsReject() {
  const createFailAdapter = createMockAdapter(() => ({ code: 999, msg: "bad title" }));
  await assert.rejects(
    () => exportMarkdownToFeishuDocx(createFailAdapter, { title: "Bad", markdown: "hello" }),
    /create failed.*999/
  );

  const appendFailAdapter = createMockAdapter((options) => {
    if (options.url === "/open-apis/docx/v1/documents") {
      return { code: 0, data: { document: { document_id: "doc_err" } } };
    }
    return { code: 1770001, msg: "invalid block" };
  });
  await assert.rejects(
    () => exportMarkdownToFeishuDocx(appendFailAdapter, { title: "Bad", markdown: "hello" }),
    /append blocks failed.*1770001/
  );
}

async function main() {
  testHeadingsAndStructuralBlocks();
  testCodeBlockLanguageMappings();
  testInlineFormatting();
  testOversizedTextRunAndEmptyGuards();
  await testExportBatchingAndPermissions();
  await testPermissionFailureToleranceAndFallbackDocId();
  await testApiErrorsReject();
  console.log("feishu docx export tests ok");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
