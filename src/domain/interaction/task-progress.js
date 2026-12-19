// All backends use the same small view model. No extra model turn or persisted prompt.
function privateTasks(runtime, chatId, chatType = runtime.resolveChatType?.(chatId)) {
  return (runtime.backend === "codex" || runtime.backend === "opencode") && chatType === "p2p";
}

// Layout only: these backends keep their own task handling, approvals and attachments.
function compactPrivateCard(runtime, entry) {
  return ["claude", "codex", "opencode", "chuang", "chuang-os", "antigravity", "gemini"].includes(runtime.backend)
    ? runtime.resolveChatType?.(entry.chatId) === "p2p"
    : privateTasks(runtime, entry.chatId);
}

function trackProgress(runtime, key, update) {
  if (!key || !update) return false;
  const runs = runtime.taskProgressByRunKey ||= new Map();
  const progress = runs.get(key) || { plan: [], recent: [] };
  if (update.plan) progress.plan = update.plan;
  if (update.activity && update.activity !== progress.recent.at(-1)) {
    progress.recent.push(update.activity);
    if (progress.recent.length > 5) progress.recent.shift();
  }
  runs.set(key, progress);
  if (runs.size > 256) runs.delete(runs.keys().next().value);
  return true;
}

function progressView(runtime, key, entry) {
  if (!compactPrivateCard(runtime, entry)) return undefined;
  const { plan = [], recent = [] } = runtime.taskProgressByRunKey?.get(key) || {};
  const live = entry.state === "streaming";
  const waiting = live && runtime.interactions?.hasWaiting(entry.threadId, entry.turnId);
  if (!waiting && !plan.length && !recent.length) {
    // Existing adapters can supply a trace before structured progress is available.
    const trace = runtime.toolTraceByRunKey?.get(key)?.slice(-3);
    if (!trace?.length) return null;
    return { title: "任务进展 · 最近动态", content: trace.join("\n"), expanded: false };
  }
  const active = plan.find(s => s.status === "inProgress");
  const done = plan.filter(s => s.status === "completed").length;
  const summary = waiting ? "等待你处理下方卡片" : live ? active?.step || recent.at(-1) || "已收到计划"
    : entry.state === "failed" ? "本轮中断" : plan.length ? "计划记录" : "最近动态";
  const title = "任务进展" + (plan.length ? " · " + done + "/" + plan.length : "") + " · " + summary;
  const first = Math.max(0, Math.min(plan.length - 8, plan.indexOf(active) - 2));
  const lines = plan.slice(first, first + 8).map(s => (s.status === "completed" ? "✓ " : s.status === "inProgress" && live ? "→ " : "○ ") + s.step);
  if (plan.length > 8) lines.push("这里只显示其中 8 项");
  if (recent.length) lines.push(...recent.slice(-3).map(s => "· " + s));
  if (!lines.length) lines.push("请在单独的交互卡中选择。 ");
  return { title, content: lines.join("\n"), expanded: live && !waiting && !plan.length };
}

module.exports = { privateTasks, compactPrivateCard, trackProgress, progressView };
