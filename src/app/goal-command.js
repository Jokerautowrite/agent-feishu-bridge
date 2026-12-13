const { isWorkspaceAllowed } = require("../shared/workspace-paths");
const { queueWorkspaceThreadOperation } = require("../domain/thread/thread-service");

const STATUS = {
  active: "运行中", paused: "已暂停", blocked: "受阻", complete: "已完成",
  usageLimited: "用量受限", budgetLimited: "预算用尽",
};
const USAGE = "`/goal` 查看 · `/goal 目标` 开启 · `/goal pause` 暂停续跑 · `/goal resume` 恢复 · `/goal clear confirm` 清除目标";

async function handleGoalCommand(runtime, normalized) {
  const { chatId, chatType, senderOpenId, messageId } = normalized;
  const reply = (text) => runtime.sendInfoCardMessage({ chatId, replyToMessageId: messageId, text });
  if (runtime.backend !== "codex") return reply("持久目标只支持 Codex 后端。");
  if (chatType !== "p2p" || !chatId || !messageId || !senderOpenId || ![
    ...(runtime.config.adminOpenIds || []), ...(runtime.config.superAdminOpenIds || []),
  ].includes(senderOpenId)) return reply("持久目标只允许管理员在机器人私聊中操作。");

  const arg = normalized.text.trim().replace(/^\/(?:codex\s+)?goal\b\s*/i, "");
  const action = arg.toLowerCase();
  const control = ["", "status", "pause", "resume", "clear confirm"];
  const objective = control.includes(action) || /^(?:status|pause|resume|clear|help|set$)(?:\s|$)/i.test(arg)
    ? "" : arg.replace(/^set\s+/i, "");
  if (action === "help") return reply(USAGE);
  if (action === "clear") return reply("清除会移除当前目标及其计数，不删除聊天。确认请发 `/goal clear confirm`。");
  if (!objective && !control.includes(action)) return reply(USAGE);
  if (objective?.length > 2000) return reply("目标请控制在 2000 字符内。");

  const { bindingKey, workspaceRoot, threadId } = runtime.getCurrentThreadContext(normalized);
  if (!threadId || !workspaceRoot || !isWorkspaceAllowed(workspaceRoot, runtime.config.workspaceAllowlist)) {
    return reply("当前会话没有可操作的 Codex 线程。请先绑定工作区并建立会话。");
  }
  const text = await queueWorkspaceThreadOperation(runtime, bindingKey, workspaceRoot, async () => {
    const selected = runtime.getCurrentThreadContext(normalized);
    if (selected.threadId !== threadId || selected.workspaceRoot !== workspaceRoot) return "当前线程已切换，请重新发送命令。";
    const routes = runtime.goalReplyContextByThreadId ||= new Map();
    const previous = routes.get(threadId);
    const pending = runtime.pendingChatContextByThreadId?.get(threadId);
    if ([previous, pending].some(ctx => ctx?.chatId && ctx.chatId !== chatId)) {
      return "该线程正在另一个会话中使用，请回原私聊操作。";
    }
    if (!previous && routes.size >= 100) return "当前持久目标过多，请先完成已有目标。";
    // Resuming the thread may itself produce the first automatic turn.
    const route = previous || { chatId, threadKey: normalized.threadKey };
    routes.set(threadId, route);
    let keepRoute = Boolean(previous);
    try {
      const { model } = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
      await runtime.ensureThreadResumed(threadId, model);
      const rpc = (operation, fields) => runtime.codex.sendRequest(`thread/goal/${operation}`, { threadId, ...fields });
      const { result } = await rpc("get");
      if (!result || !Object.hasOwn(result, "goal") || (result.goal && result.goal.threadId !== threadId)) {
        throw new Error("Unexpected goal response");
      }
      const current = result.goal;
      keepRoute = Boolean(current && current.status !== "complete");
      if (!arg || action === "status") return describe(current);
      if (objective && current && current.status !== "complete") {
        return `${describe(current)}\n当前目标未结案，不会覆盖。可以恢复它，或明确清除后再建新目标。`;
      }
      if (!objective && !current) return describe(null);
      if (action === "clear confirm") {
        const cleared = await rpc("clear", { origin: "user" });
        if (cleared.result?.cleared !== true) throw new Error("Clear not confirmed");
        routes.delete(threadId);
        return "当前线程的持久目标已清除，聊天记录保留。";
      }
      if (action === "pause" && current.status !== "active") return describe(current);
      if (action === "resume" && !["paused", "blocked"].includes(current.status)) return describe(current);

      const status = action === "pause" ? "paused" : "active";
      const updated = await rpc("set", { status, origin: "user", ...(objective ? { objective } : {}) });
      const goal = updated.result?.goal;
      if (goal?.threadId !== threadId || goal.status !== status) throw new Error("Goal update not confirmed");
      keepRoute = true;
      return status === "paused" ? `${describe(goal)}。已启动的这一轮可能仍会结束；要立即停止可发 /stop。` : describe(goal);
    } catch {
      return "未能确认持久目标状态。请发 `/goal` 核对；若仍失败，请检查 Codex 服务是否支持 Goals。";
    } finally {
      if (!keepRoute && routes.get(threadId) === route) routes.delete(threadId);
    }
  });
  return reply(text);
}

function describe(goal) {
  if (!goal) return `当前线程没有持久目标。\n${USAGE}`;
  return `持久目标：${STATUS[goal.status] || "状态未知"}`;
}

module.exports = { handleGoalCommand };
