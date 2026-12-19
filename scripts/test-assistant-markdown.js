#!/usr/bin/env node

const assert = require("node:assert/strict");
const {
  formatCardKitAssistantMarkdown,
  splitAssistantReplyForDisplay,
} = require("../src/shared/assistant-markdown");

function testThinkTagsAreRemoved() {
  const output = formatCardKitAssistantMarkdown("<think>private draft</think>Visible answer");
  assert.strictEqual(output, "private draftVisible answer");
  assert.doesNotMatch(output, /<\/?think>/);
}

function testFinalAnswerCanBeSeparatedWithGenericMarker() {
  const input = [
    "I am checking the repository and collecting public-safe context.",
    "",
    "结论是：",
    "",
    "- Main answer only",
    "- Process stays outside the final body",
  ].join("\n");

  const output = splitAssistantReplyForDisplay(input);
  assert.match(output.answerText, /^结论是：/);
  assert.doesNotMatch(output.answerText, /checking the repository/);
  assert.match(output.preAnswerText, /collecting public-safe context/);
}

function testCardKitSpacingForListsAndHeadings() {
  const input = [
    "## 处理结果",
    "1. one",
    "2. two",
    "   - child a",
    "   - child b",
    "3. three",
    "",
    "**注意：**",
    "next paragraph",
  ].join("\n");

  const output = formatCardKitAssistantMarkdown(input);
  assert.match(output, /##### 处理结果\n\n1\. one/);
  assert.match(output, /1\. one\n\n2\. two/);
  assert.match(output, /2\. two\n   - child a/);
  assert.match(output, /   - child a\n\n   - child b/);
  assert.match(output, /   - child b\n\n3\. three/);
  assert.match(output, /\*\*注意：\*\*\n\nnext paragraph/);
}

function testCardKitSpacingKeepsCodeAndTablesIntact() {
  const input = [
    "## 配置",
    "```bash",
    "echo one",
    "echo two",
    "```",
    "| key | value |",
    "| --- | --- |",
    "| a | 1 |",
    "after table",
  ].join("\n");

  const output = formatCardKitAssistantMarkdown(input);
  assert.match(output, /```bash\necho one\necho two\n```/);
  assert.match(output, /\| key \| value \|/);
  assert.match(output, /\| a \| 1 \|\n\nafter table/);
}

testThinkTagsAreRemoved();
testFinalAnswerCanBeSeparatedWithGenericMarker();
testCardKitSpacingForListsAndHeadings();
function testLocalFileLinksDegradeToInlineCode() {
  const input = "检查 [deep.txt](file:///tmp/deep.txt) 和 [`a.js`](file:///work/a.js)，参考 [官网](https://example.com/doc)。";
  const output = formatCardKitAssistantMarkdown(input);
  assert.ok(output.includes("`deep.txt`"), output);
  assert.ok(output.includes("`a.js`"), output);
  assert.ok(!output.includes("file:///"), output);
  assert.ok(output.includes("[官网](https://example.com/doc)"), output);
}

testCardKitSpacingKeepsCodeAndTablesIntact();
testLocalFileLinksDegradeToInlineCode();
console.log("assistant markdown fixtures ok");
