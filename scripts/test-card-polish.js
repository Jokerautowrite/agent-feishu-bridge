#!/usr/bin/env node
"use strict";

const assert = require("assert");
const {
  STREAMING_CONFIG,
  buildCardKitHeader,
  buildHeaderTags,
  buildCompletedActionBar,
  buildConfirmDialog,
  formatShortModelTag,
} = require("../src/presentation/card/card-polish");

// 1. STREAMING_CONFIG shape and immutability
assert.deepStrictEqual(STREAMING_CONFIG, {
  print_frequency_ms: { default: 50, android: 50, ios: 50, pc: 50 },
  print_step: { default: 2, android: 2, ios: 2, pc: 2 },
  print_strategy: "fast",
});
assert.strictEqual(Object.isFrozen(STREAMING_CONFIG), true, "STREAMING_CONFIG should be frozen");
assert.strictEqual(Object.isFrozen(STREAMING_CONFIG.print_frequency_ms), true, "print_frequency_ms should be frozen");
assert.strictEqual(Object.isFrozen(STREAMING_CONFIG.print_step), true, "print_step should be frozen");

// 2. formatShortModelTag
assert.strictEqual(formatShortModelTag("openai/gpt-5.4"), "gpt-5.4");
assert.strictEqual(formatShortModelTag("magpie/5yuan/claude-sonnet-4"), "claude-sonnet-4");
assert.strictEqual(formatShortModelTag("magpie/5yuan/gpt-5.4-mini/"), "gpt-5.4-mini");
assert.strictEqual(formatShortModelTag("  gemini-2.5-pro  "), "gemini-2.5-pro");
assert.strictEqual(formatShortModelTag(""), "");
assert.strictEqual(formatShortModelTag("///"), "");
assert.strictEqual(formatShortModelTag(null), "");
assert.strictEqual(formatShortModelTag(undefined), "");
const longModel = formatShortModelTag("provider/sub/very-long-model-name-exceeding-limit-v2");
assert.ok(longModel.length <= 22, `expected <=22 chars, got ${longModel.length}: ${longModel}`);
assert.ok(longModel.endsWith("…"), `expected ellipsis truncation, got: ${longModel}`);
assert.strictEqual(formatShortModelTag("a".repeat(22)), "a".repeat(22));
const over22 = formatShortModelTag("a".repeat(23));
assert.strictEqual(over22.length, 22);

// 3. buildHeaderTags
assert.deepStrictEqual(
  buildHeaderTags({ model: "openai/gpt-5.4", effort: "high", cachePct: 82.6 }),
  [
    { tag: "text_tag", text: { tag: "plain_text", content: "gpt-5.4" }, color: "blue" },
    { tag: "text_tag", text: { tag: "plain_text", content: "high" }, color: "purple" },
    { tag: "text_tag", text: { tag: "plain_text", content: "缓存 83%" }, color: "green" },
  ]
);

// Read-only replaces effort slot when effort is absent, and cache still fits in slot 3
assert.deepStrictEqual(
  buildHeaderTags({ model: "magpie/5yuan/gpt-5.4-mini", cachePct: 45.2, accessMode: "group-readonly" }),
  [
    { tag: "text_tag", text: { tag: "plain_text", content: "gpt-5.4-mini" }, color: "blue" },
    { tag: "text_tag", text: { tag: "plain_text", content: "只读" }, color: "orange" },
    { tag: "text_tag", text: { tag: "plain_text", content: "缓存 45%" }, color: "green" },
  ]
);

// Read-only appears in slot 3 if effort is present and cachePct is absent/zero
assert.deepStrictEqual(
  buildHeaderTags({ model: "openai/o3", effort: "medium", cachePct: 0, accessMode: "bot-relay" }),
  [
    { tag: "text_tag", text: { tag: "plain_text", content: "o3" }, color: "blue" },
    { tag: "text_tag", text: { tag: "plain_text", content: "medium" }, color: "purple" },
    { tag: "text_tag", text: { tag: "plain_text", content: "只读" }, color: "orange" },
  ]
);

// Read-only is NOT duplicated when both effort and cachePct are absent
assert.deepStrictEqual(
  buildHeaderTags({ model: "openai/o3", accessMode: "group-readonly" }),
  [
    { tag: "text_tag", text: { tag: "plain_text", content: "o3" }, color: "blue" },
    { tag: "text_tag", text: { tag: "plain_text", content: "只读" }, color: "orange" },
  ]
);

// Always capped at 3 tags even if all 4 inputs are set
const cappedTags = buildHeaderTags({
  model: "openai/gpt-5.4",
  effort: "high",
  cachePct: 90,
  accessMode: "group-readonly",
});
assert.strictEqual(cappedTags.length, 3);
assert.strictEqual(cappedTags[2].text.content, "缓存 90%");

// Invalid cachePct values are ignored
for (const badCache of [null, undefined, 0, -10, NaN, Infinity, -Infinity, "50"]) {
  const tags = buildHeaderTags({ model: "gpt-5", cachePct: badCache });
  assert.strictEqual(tags.length, 1, `bad cachePct ${String(badCache)} should not emit a tag`);
}

// Empty inputs return []
assert.deepStrictEqual(buildHeaderTags(), []);

// 4. buildCardKitHeader
assert.deepStrictEqual(
  buildCardKitHeader({ title: "任务完成" }),
  {
    title: { tag: "plain_text", content: "任务完成" },
    template: "indigo",
  }
);

const fourTags = [
  { tag: "text_tag", text: { tag: "plain_text", content: "1" }, color: "blue" },
  { tag: "text_tag", text: { tag: "plain_text", content: "2" }, color: "purple" },
  { tag: "text_tag", text: { tag: "plain_text", content: "3" }, color: "green" },
  { tag: "text_tag", text: { tag: "plain_text", content: "4" }, color: "orange" },
];
assert.deepStrictEqual(
  buildCardKitHeader({
    title: "执行中",
    subtitle: "  副标题  ",
    template: "blue",
    tags: fourTags,
  }),
  {
    title: { tag: "plain_text", content: "执行中" },
    template: "blue",
    subtitle: { tag: "plain_text", content: "副标题" },
    text_tag_list: fourTags.slice(0, 3),
  }
);

// 5. buildCompletedActionBar - p2p without exportKey & low context
const p2pLow = buildCompletedActionBar({
  threadId: "thr_1",
  turnId: "turn_1",
  chatType: "p2p",
  contextPct: 40,
});
assert.strictEqual(p2pLow.tag, "column_set");
assert.strictEqual(p2pLow.flex_mode, "none");
assert.strictEqual(p2pLow.horizontal_spacing, "8px");
assert.strictEqual(p2pLow.columns.length, 3);
const p2pLowButtons = p2pLow.columns.map((col) => col.elements[0]);
assert.deepStrictEqual(
  p2pLowButtons.map((b) => b.text.content),
  ["🔄 重试", "🆕 新线程", "🎛️ 面板"]
);
assert.ok(p2pLowButtons.every((b) => b.tag === "button" && b.size === "small"));
assert.deepStrictEqual(p2pLowButtons[0].value, {
  kind: "panel",
  action: "retry_last",
  threadId: "thr_1",
  requestId: "turn_1",
});
assert.strictEqual(p2pLowButtons[1].type, "default");
assert.deepStrictEqual(p2pLowButtons[1].value, {
  kind: "panel",
  action: "new_thread",
  threadId: "thr_1",
});
assert.deepStrictEqual(p2pLowButtons[2].value, {
  kind: "panel",
  action: "status",
  threadId: "thr_1",
});

// 6. buildCompletedActionBar - p2p with exportKey & high context (>= 70%)
const p2pHigh = buildCompletedActionBar({
  threadId: "thr_2",
  turnId: "turn_2",
  chatType: "p2p",
  contextPct: 70,
  exportKey: "exp_42",
});
assert.strictEqual(p2pHigh.columns.length, 4);
const p2pHighButtons = p2pHigh.columns.map((col) => col.elements[0]);
assert.deepStrictEqual(
  p2pHighButtons.map((b) => b.text.content),
  ["🔄 重试", "📄 存云文档", "🆕 新线程", "🎛️ 面板"]
);
assert.deepStrictEqual(p2pHighButtons[1].value, {
  kind: "panel",
  action: "export_docx",
  threadId: "thr_2",
  requestId: "exp_42",
});
assert.strictEqual(p2pHighButtons[2].type, "primary");

// 7. buildCompletedActionBar - group without exportKey
const groupNoExport = buildCompletedActionBar({
  threadId: "thr_g1",
  turnId: "turn_g1",
  chatType: "group",
  contextPct: 85,
});
assert.strictEqual(groupNoExport.tag, "column_set");
assert.strictEqual(groupNoExport.flex_mode, "none");
assert.strictEqual(groupNoExport.columns.length, 2);
assert.strictEqual(groupNoExport.columns[0].width, "weighted");
assert.deepStrictEqual(groupNoExport.columns[0].elements, []);
assert.strictEqual(groupNoExport.columns[1].horizontal_align, "right");
assert.strictEqual(groupNoExport.columns[1].elements.length, 1);
const groupOverflow = groupNoExport.columns[1].elements[0];
assert.strictEqual(groupOverflow.tag, "overflow");
assert.strictEqual(groupOverflow.options.length, 3);
assert.deepStrictEqual(
  groupOverflow.options.map((opt) => JSON.parse(opt.value)),
  [
    { kind: "panel", action: "retry_last", threadId: "thr_g1", requestId: "turn_g1" },
    { kind: "panel", action: "new_thread", threadId: "thr_g1" },
    { kind: "panel", action: "status", threadId: "thr_g1" },
  ]
);

// 8. buildCompletedActionBar - group with exportKey
const groupWithExport = buildCompletedActionBar({
  threadId: "thr_g2",
  turnId: "turn_g2",
  chatType: "group",
  exportKey: "exp_g2",
});
const groupExportOptions = groupWithExport.columns[1].elements[0].options;
assert.strictEqual(groupExportOptions.length, 4);
assert.strictEqual(groupExportOptions[1].text.content, "📄 存云文档");
assert.strictEqual(typeof groupExportOptions[1].value, "string");
assert.deepStrictEqual(JSON.parse(groupExportOptions[1].value), {
  kind: "panel",
  action: "export_docx",
  threadId: "thr_g2",
  requestId: "exp_g2",
});

// 9. buildConfirmDialog
assert.deepStrictEqual(
  buildConfirmDialog({ title: "确认重置", text: "将新建空白线程，是否继续？" }),
  {
    title: { tag: "plain_text", content: "确认重置" },
    text: { tag: "plain_text", content: "将新建空白线程，是否继续？" },
  }
);

console.log("test-card-polish: all assertions passed");
