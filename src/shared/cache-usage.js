"use strict";

const count = (n) => Number.isSafeInteger(n) && n >= 0;

function validCounts(usage) {
  return count(usage?.inputTokens) && count(usage.cachedInputTokens)
    && usage.cachedInputTokens <= usage.inputTokens;
}

// Claude / OpenCode report uncached input, reads and writes separately.
function splitCacheUsage(input, read, write = 0) {
  if (![input, read, write].every(count)) return null;
  return { inputTokens: input + read + write, cachedInputTokens: read };
}

function turnCacheUsage(usage, previous, turnId) {
  if (!turnId) return null;
  // Adapters can supply a turn snapshot; Chuang's final `last` is also a snapshot.
  let counts = usage.turnCache ?? usage.last;

  // Codex `total` is thread-wide. Start with the first request's `last`, then
  // use deltas so repeated notifications and unequal tool steps count correctly.
  const now = usage.total;
  const before = previous?.total;
  if (validCounts(now) && validCounts(before)) {
    const delta = {
      inputTokens: now.inputTokens - before.inputTokens,
      cachedInputTokens: now.cachedInputTokens - before.cachedInputTokens,
    };
    const prior = previous.turnCache;
    // Context compaction can emit an empty `last` without changing the counters.
    if (!delta.inputTokens && !delta.cachedInputTokens) return prior?.turnId === turnId ? prior : null;
    if (prior?.turnId === turnId) {
      const step = validCounts(delta) ? delta : counts;
      if (!validCounts(step)) return null;
      counts = {
        inputTokens: prior.inputTokens + step.inputTokens,
        cachedInputTokens: prior.cachedInputTokens + step.cachedInputTokens,
      };
    }
  }
  if (!validCounts(counts) || !counts.inputTokens) return null;
  return { turnId, inputTokens: counts.inputTokens, cachedInputTokens: counts.cachedInputTokens };
}

module.exports = { splitCacheUsage, turnCacheUsage };
