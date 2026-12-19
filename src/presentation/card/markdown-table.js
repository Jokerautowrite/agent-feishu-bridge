"use strict";

const DEFAULT_OPTIONS = Object.freeze({
  maxTables: 3,
  maxCols: 6,
  maxRows: 25,
  maxCellChars: 240,
});

function resolveLimit(value, fallback) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return fallback;
}

function resolveOptions(options = {}) {
  const src = options && typeof options === "object" ? options : {};
  return {
    maxTables: resolveLimit(src.maxTables, DEFAULT_OPTIONS.maxTables),
    maxCols: resolveLimit(src.maxCols, DEFAULT_OPTIONS.maxCols),
    maxRows: resolveLimit(src.maxRows, DEFAULT_OPTIONS.maxRows),
    maxCellChars: resolveLimit(src.maxCellChars, DEFAULT_OPTIONS.maxCellChars),
  };
}

function matchFenceOpen(line) {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  const marker = match[1];
  // Per CommonMark, backtick fence info strings cannot contain backticks.
  if (marker[0] === "`" && line.slice(match[0].length).includes("`")) {
    return null;
  }
  return { char: marker[0], length: marker.length };
}

function isFenceClose(line, fence) {
  if (!fence) return false;
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  const marker = match[1];
  return marker[0] === fence.char && marker.length >= fence.length;
}

function splitTableRow(line) {
  if (typeof line !== "string") return null;
  const trimmed = line.trim();
  if (!trimmed) return null;

  const cells = [];
  let current = "";
  let unescapedPipeCount = 0;
  let firstIsPipe = false;
  let lastIsUnescapedPipe = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length) {
      const next = trimmed[i + 1];
      if (next === "|") {
        current += "|";
        lastIsUnescapedPipe = false;
        i += 1;
        continue;
      }
      if (next === "\\") {
        current += "\\\\";
        lastIsUnescapedPipe = false;
        i += 1;
        continue;
      }
    }
    if (ch === "|") {
      if (i === 0) firstIsPipe = true;
      lastIsUnescapedPipe = i === trimmed.length - 1;
      unescapedPipeCount += 1;
      cells.push(current);
      current = "";
      continue;
    }
    lastIsUnescapedPipe = false;
    current += ch;
  }
  cells.push(current);

  if (unescapedPipeCount === 0) return null;

  if (firstIsPipe) cells.shift();
  if (lastIsUnescapedPipe && cells.length > 0 && cells[cells.length - 1] === "") {
    cells.pop();
  }

  if (cells.length === 0) return null;
  return cells.map((cell) => cell.trim());
}

function parseSeparatorRow(line) {
  const cells = splitTableRow(line);
  if (!cells || cells.length === 0) return null;

  const alignments = [];
  for (const rawCell of cells) {
    const cell = rawCell.trim();
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const alignLeft = cell.startsWith(":");
    const alignRight = cell.endsWith(":");
    if (alignLeft && alignRight) {
      alignments.push("center");
    } else if (alignRight) {
      alignments.push("right");
    } else {
      alignments.push("left");
    }
  }
  return alignments;
}

function isBlockquoteLine(line) {
  return /^ {0,3}>/.test(line);
}

function buildNativeTableElement(headers, alignments, dataRows) {
  return {
    tag: "table",
    page_size: Math.min(dataRows.length, 10),
    row_height: "low",
    header_style: {
      text_align: "left",
      text_size: "normal",
      background_style: "grey",
      text_color: "default",
      bold: true,
      lines: 1,
    },
    columns: headers.map((header, i) => ({
      name: "c" + i,
      display_name: header,
      data_type: "lark_md",
      width: "auto",
      horizontal_align: alignments[i] || "left",
    })),
    rows: dataRows.map((row) =>
      Object.fromEntries(headers.map((_, i) => ["c" + i, row[i]]))
    ),
  };
}

function parseMarkdownTableBlock(blockText, options = {}) {
  if (typeof blockText !== "string") return null;
  const limits = resolveOptions(options);

  const lines = blockText.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();

  if (lines.length < 3) return null;
  for (const line of lines) {
    if (line.trim() === "") return null;
  }

  if (isBlockquoteLine(lines[0]) || isBlockquoteLine(lines[1])) {
    return null;
  }

  const headers = splitTableRow(lines[0]);
  if (!headers || headers.length === 0 || headers.length > limits.maxCols) {
    return null;
  }

  const alignments = parseSeparatorRow(lines[1]);
  if (!alignments || alignments.length !== headers.length) {
    return null;
  }

  const dataLines = lines.slice(2);
  if (dataLines.length === 0 || dataLines.length > limits.maxRows) {
    return null;
  }

  for (const header of headers) {
    if (header.length > limits.maxCellChars) return null;
  }

  const dataRows = [];
  for (const line of dataLines) {
    if (isBlockquoteLine(line)) return null;
    const row = splitTableRow(line);
    if (!row || row.length !== headers.length) return null;
    for (const cell of row) {
      if (cell.length > limits.maxCellChars) return null;
    }
    dataRows.push(row);
  }

  return buildNativeTableElement(headers, alignments, dataRows);
}

function flushMarkdownSegment(segments, buffer) {
  let start = 0;
  let end = buffer.length;
  while (start < end && buffer[start].trim() === "") start += 1;
  while (end > start && buffer[end - 1].trim() === "") end -= 1;
  if (start < end) {
    segments.push({
      type: "markdown",
      content: buffer.slice(start, end).join("\n"),
    });
  }
  buffer.length = 0;
}

function splitMarkdownWithNativeTables(markdown, options = {}) {
  if (typeof markdown !== "string" || markdown.length === 0) {
    return [];
  }

  const limits = resolveOptions(options);
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const segments = [];
  const markdownBuffer = [];
  let fence = null;
  let tableCount = 0;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (fence) {
      markdownBuffer.push(line);
      if (isFenceClose(line, fence)) {
        fence = null;
      }
      i += 1;
      continue;
    }

    const openFence = matchFenceOpen(line);
    if (openFence) {
      fence = openFence;
      markdownBuffer.push(line);
      i += 1;
      continue;
    }

    if (i + 2 < lines.length && !isBlockquoteLine(line) && !isBlockquoteLine(lines[i + 1])) {
      const headers = splitTableRow(line);
      const alignments = headers ? parseSeparatorRow(lines[i + 1]) : null;
      if (headers && alignments && headers.length === alignments.length) {
        let j = i + 2;
        while (
          j < lines.length &&
          lines[j].trim() !== "" &&
          !isBlockquoteLine(lines[j]) &&
          !matchFenceOpen(lines[j]) &&
          splitTableRow(lines[j]) !== null
        ) {
          j += 1;
        }

        if (j > i + 2) {
          const candidateLines = lines.slice(i, j);
          if (tableCount < limits.maxTables) {
            const element = parseMarkdownTableBlock(candidateLines.join("\n"), limits);
            if (element) {
              flushMarkdownSegment(segments, markdownBuffer);
              segments.push({ type: "table", element });
              tableCount += 1;
              i = j;
              continue;
            }
          }
          markdownBuffer.push(...candidateLines);
          i = j;
          continue;
        }
      }
    }

    markdownBuffer.push(line);
    i += 1;
  }

  flushMarkdownSegment(segments, markdownBuffer);
  return segments;
}

module.exports = {
  splitMarkdownWithNativeTables,
  parseMarkdownTableBlock,
};
