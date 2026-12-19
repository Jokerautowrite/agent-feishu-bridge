#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const {
  splitMarkdownWithNativeTables,
  parseMarkdownTableBlock,
} = require("../src/presentation/card/markdown-table");

function testNormalTableStructure() {
  const input = [
    "| Name | Status | Note |",
    "| --- | --- | --- |",
    "| Task A | **Done** | `ok` |",
    "| Task B | *Running* | [docs](https://example.com) |",
  ].join("\n");

  const table = parseMarkdownTableBlock(input);
  assert.ok(table);
  assert.deepStrictEqual(table, {
    tag: "table",
    page_size: 2,
    row_height: "low",
    header_style: {
      text_align: "left",
      text_size: "normal",
      background_style: "grey",
      text_color: "default",
      bold: true,
      lines: 1,
    },
    columns: [
      { name: "c0", display_name: "Name", data_type: "lark_md", width: "auto", horizontal_align: "left" },
      { name: "c1", display_name: "Status", data_type: "lark_md", width: "auto", horizontal_align: "left" },
      { name: "c2", display_name: "Note", data_type: "lark_md", width: "auto", horizontal_align: "left" },
    ],
    rows: [
      { c0: "Task A", c1: "**Done**", c2: "`ok`" },
      { c0: "Task B", c1: "*Running*", c2: "[docs](https://example.com)" },
    ],
  });
}

function testAlignmentsAndNoOuterPipes() {
  const input = [
    "Default | Left | Center | Right",
    "--- | :--- | :---: | ---: |",
  ].join("\n");
  // Mismatched column count in separator should be rejected.
  assert.strictEqual(parseMarkdownTableBlock(input), null);

  const valid = [
    "Default | Left | Center | Right",
    "--- | :--- | :---: | ---:",
    "a | b | c | d",
  ].join("\n");

  const table = parseMarkdownTableBlock(valid);
  assert.ok(table);
  assert.deepStrictEqual(
    table.columns.map((c) => c.horizontal_align),
    ["left", "left", "center", "right"]
  );
  assert.deepStrictEqual(table.rows, [{ c0: "a", c1: "b", c2: "c", c3: "d" }]);
}

function testEscapedPipesAndBackslashes() {
  const input = [
    "| Expr \\| Alt | Path | Tail |",
    "| --- | --- | --- |",
    "| a \\| b | C:\\\\|d | end \\|",
  ].join("\n");
  // Middle cell splits on unescaped pipe after \\ -> 4 columns, mismatch!
  assert.strictEqual(parseMarkdownTableBlock(input), null);

  const valid = [
    "| Expr \\| Alt | Value | Tail |",
    "| --- | --- | --- |",
    "| a \\| b | foo \\\\| bar \\| baz |",
    "| ~~old~~ | **bold** \\| `code` | x |",
  ].join("\n");
  const validTable = parseMarkdownTableBlock(valid);
  assert.ok(validTable);
  assert.deepStrictEqual(validTable.rows, [
    { c0: "a | b", c1: "foo \\\\", c2: "bar | baz" },
    { c0: "~~old~~", c1: "**bold** | `code`", c2: "x" },
  ]);

  const clean = [
    "| Expr \\| Alt | Value | Tail |",
    "| --- | --- | --- |",
    "| a \\| b | C:\\\\ | end \\|",
    "| ~~old~~ | **bold** \\| `code` | ok |",
  ].join("\n");
  const table = parseMarkdownTableBlock(clean);
  assert.ok(table);
  assert.deepStrictEqual(
    table.columns.map((c) => c.display_name),
    ["Expr | Alt", "Value", "Tail"]
  );
  assert.deepStrictEqual(table.rows, [
    { c0: "a | b", c1: "C:\\\\", c2: "end |" },
    { c0: "~~old~~", c1: "**bold** | `code`", c2: "ok" },
  ]);
}

function testFencedCodeBlocksMustNotConvert() {
  const backtickBlock = [
    "Example:",
    "```markdown",
    "| Col1 | Col2 |",
    "| --- | --- |",
    "| a | b |",
    "```",
  ].join("\n");

  const segs1 = splitMarkdownWithNativeTables(backtickBlock);
  assert.strictEqual(segs1.length, 1);
  assert.strictEqual(segs1[0].type, "markdown");
  assert.strictEqual(segs1[0].content, backtickBlock);

  const tildeBlock = [
    "~~~md",
    "| Col1 | Col2 |",
    "| --- | --- |",
    "| a | b |",
    "~~~",
  ].join("\n");

  const segs2 = splitMarkdownWithNativeTables(tildeBlock);
  assert.strictEqual(segs2.length, 1);
  assert.strictEqual(segs2[0].type, "markdown");
  assert.strictEqual(segs2[0].content, tildeBlock);

  const nestedFence = [
    "````md",
    "```",
    "| Col1 | Col2 |",
    "| --- | --- |",
    "| a | b |",
    "```",
    "````",
    "",
    "| Real | Table |",
    "| --- | --- |",
    "| 1 | 2 |",
  ].join("\n");

  const segs3 = splitMarkdownWithNativeTables(nestedFence);
  assert.strictEqual(segs3.length, 2);
  assert.strictEqual(segs3[0].type, "markdown");
  assert.match(segs3[0].content, /\| Col1 \| Col2 \|/);
  assert.strictEqual(segs3[1].type, "table");
  assert.deepStrictEqual(segs3[1].element.rows, [{ c0: "1", c1: "2" }]);
}

function testLimitsFallback() {
  // Exceeds maxRows (25 default)
  const tooManyRows = [
    "| Id | Val |",
    "| --- | --- |",
    ...Array.from({ length: 26 }, (_, i) => `| ${i + 1} | v${i + 1} |`),
  ].join("\n");
  assert.strictEqual(parseMarkdownTableBlock(tooManyRows), null);
  const rowSegs = splitMarkdownWithNativeTables(tooManyRows);
  assert.strictEqual(rowSegs.length, 1);
  assert.strictEqual(rowSegs[0].type, "markdown");
  assert.strictEqual(rowSegs[0].content, tooManyRows);

  // Exactly 25 rows succeeds and caps page_size at 10
  const maxRowsOk = [
    "| Id | Val |",
    "| --- | --- |",
    ...Array.from({ length: 25 }, (_, i) => `| ${i + 1} | v${i + 1} |`),
  ].join("\n");
  const maxRowsTable = parseMarkdownTableBlock(maxRowsOk);
  assert.ok(maxRowsTable);
  assert.strictEqual(maxRowsTable.rows.length, 25);
  assert.strictEqual(maxRowsTable.page_size, 10);

  // Exceeds maxCols (6 default)
  const sevenCols = [
    "| c0 | c1 | c2 | c3 | c4 | c5 | c6 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| 0 | 1 | 2 | 3 | 4 | 5 | 6 |",
  ].join("\n");
  assert.strictEqual(parseMarkdownTableBlock(sevenCols), null);
  assert.ok(parseMarkdownTableBlock(sevenCols, { maxCols: 7 }));

  // Exceeds maxCellChars (240 default)
  const longCell = "x".repeat(241);
  const cellTooLong = [
    "| Key | Val |",
    "| --- | --- |",
    `| a | ${longCell} |`,
  ].join("\n");
  assert.strictEqual(parseMarkdownTableBlock(cellTooLong), null);
  assert.ok(parseMarkdownTableBlock(cellTooLong, { maxCellChars: 241 }));

  // Exceeds maxTables (3 default)
  const fourTables = [1, 2, 3, 4]
    .map((n) => [`Table ${n}:`, "", `| K${n} | V${n} |`, "| --- | --- |", `| a${n} | b${n} |`].join("\n"))
    .join("\n\n");
  const segs = splitMarkdownWithNativeTables(fourTables);
  const tableSegs = segs.filter((s) => s.type === "table");
  assert.strictEqual(tableSegs.length, 3);
  const lastSeg = segs[segs.length - 1];
  assert.strictEqual(lastSeg.type, "markdown");
  assert.match(lastSeg.content, /\| K4 \| V4 \|/);

  // Custom maxTables=1 and maxTables=0
  const oneTable = splitMarkdownWithNativeTables(fourTables, { maxTables: 1 });
  assert.strictEqual(oneTable.filter((s) => s.type === "table").length, 1);
  const zeroTables = splitMarkdownWithNativeTables(fourTables, { maxTables: 0 });
  assert.strictEqual(zeroTables.length, 1);
  assert.strictEqual(zeroTables[0].type, "markdown");
}

function testMixedProseAndTablesAndMalformed() {
  const input = [
    "Intro paragraph.",
    "",
    "| Item | Count |",
    "| :--- | ---: |",
    "| Apple | 3 |",
    "| Pear | 5 |",
    "",
    "Middle text with malformed table:",
    "| H1 | H2 |",
    "| not | sep |",
    "| 1 | 2 |",
    "",
    "Header without data rows:",
    "| Only | Header |",
    "| --- | --- |",
    "",
    "| Lang | Note |",
    "| :---: | --- |",
    "| JS | **CommonJS** |",
    "```js",
    "const x = 1;",
    "```",
    "Outro.",
  ].join("\n");

  const segs = splitMarkdownWithNativeTables(input);
  assert.strictEqual(segs.length, 5);
  assert.strictEqual(segs[0].type, "markdown");
  assert.strictEqual(segs[0].content, "Intro paragraph.");
  assert.strictEqual(segs[1].type, "table");
  assert.strictEqual(segs[1].element.page_size, 2);
  assert.deepStrictEqual(segs[1].element.columns.map((c) => c.horizontal_align), ["left", "right"]);
  assert.strictEqual(segs[2].type, "markdown");
  assert.match(segs[2].content, /malformed table:/);
  assert.match(segs[2].content, /Header without data rows:/);
  assert.strictEqual(segs[3].type, "table");
  assert.deepStrictEqual(segs[3].element.rows, [{ c0: "JS", c1: "**CommonJS**" }]);
  assert.strictEqual(segs[4].type, "markdown");
  assert.strictEqual(segs[4].content, "```js\nconst x = 1;\n```\nOutro.");
}

function testEdgeCases() {
  assert.deepStrictEqual(splitMarkdownWithNativeTables(""), []);
  assert.strictEqual(parseMarkdownTableBlock(""), null);
  assert.strictEqual(parseMarkdownTableBlock(null), null);

  const crlf = "| A | B |\r\n| --- | --- |\r\n| 1 | 2 |\r\n";
  const segs = splitMarkdownWithNativeTables(crlf);
  assert.strictEqual(segs.length, 1);
  assert.strictEqual(segs[0].type, "table");
  assert.deepStrictEqual(segs[0].element.rows, [{ c0: "1", c1: "2" }]);

  // Blockquoted table should stay as markdown
  const quoted = [
    "> | A | B |",
    "> | --- | --- |",
    "> | 1 | 2 |",
  ].join("\n");
  const quotedSegs = splitMarkdownWithNativeTables(quoted);
  assert.strictEqual(quotedSegs.length, 1);
  assert.strictEqual(quotedSegs[0].type, "markdown");
  assert.strictEqual(quotedSegs[0].content, quoted);
}

testNormalTableStructure();
testAlignmentsAndNoOuterPipes();
testEscapedPipesAndBackslashes();
testFencedCodeBlocksMustNotConvert();
testLimitsFallback();
testMixedProseAndTablesAndMalformed();
testEdgeCases();

console.log("card markdown table fixtures ok");
