const { randomUUID } = require("node:crypto");
const { InteractionStore, formatQuestionAnswer } = require("./interaction-store");
const { buildInteractionCard, readInteractionForm } = require("../../presentation/card/interaction-card");

function patch(runtime, entry) {
  if (!entry.messageId) return;
  // Preserve callback/ack ordering even when the first patch takes longer.
  entry.patch = (entry.patch || Promise.resolve()).then(() => runtime.requireFeishuAdapter().patchInteractiveCard({
    messageId: entry.messageId, card: buildInteractionCard(entry),
  })).catch(() => console.warn("[bridge] interaction update unavailable"));
}

function finish(runtime, entry, state) {
  if (!["pending", "submitting", "submitted", "unknown", "delivery_failed"].includes(entry.state)) return;
  clearTimeout(entry.timer);
  entry.state = state;
  if (state === "cancelled" || state === "expired") entry.result = "";
  entry.respond = null;
  patch(runtime, entry);
}

function closeInteractions(runtime, threadId, turnId) {
  for (const e of runtime.interactions?.entries.values() || []) {
    if (e.request.threadId === threadId && (!turnId || turnId === e.request.turnId)) finish(runtime, e, "cancelled");
  }
}

function resolveRequest(runtime, threadId, backendInstance, requestId, rejected, turnId) {
  for (const e of runtime.interactions?.entries.values() || []) {
    const r = e.request;
    if ((!turnId || turnId === r.turnId) && threadId === r.threadId && r.backendInstance === backendInstance && String(requestId) === r.nativeRequestId) {
      if (rejected != null && rejected !== e.rejected) e.result = "";
      finish(runtime, e, (rejected ?? e.rejected) ? "rejected" : "resolved");
    }
  }
}

function notice(runtime, context, text) {
  return runtime.sendInfoCardMessage({ chatId: context.chatId, replyToMessageId: context.messageId, text });
}

async function present(runtime, request, context) {
  if (request.refuse) {
    await request.refuse();
    return notice(runtime, context, "本次问题无法安全展示，已跳过。请勿在聊天中输入凭证。");
  }
  const store = runtime.interactions ||= new InteractionStore();
  const { respond, ...data } = request;
  const entry = store.register(data, context);
  if (entry.started) return;
  entry.started = true;
  entry.respond = respond;
  const decline = async () => {
    if (entry.state !== "pending" || request.preview) return;
    entry.rejected = true;
    entry.state = "submitting";
    try {
      await request.respond({ decision: "reject" });
      if (entry.state === "submitting") entry.state = "submitted";
    } catch { if (entry.state === "submitting") entry.state = "unknown"; }
  };
  entry.timer = setTimeout(async () => {
    await decline();
    finish(runtime, entry, "expired");
  }, store.ttlMs);
  entry.timer.unref?.();
  try {
    const receipt = await runtime.requireFeishuAdapter().sendInteractiveCard({ chatId: entry.chatId,
      replyToMessageId: entry.replyToMessageId, card: buildInteractionCard(entry) });
    store.markDelivered(entry.id, receipt?.data?.message_id);
    if (entry.state !== "pending") patch(runtime, entry);
  } catch {
    await decline();
    if (request.preview) finish(runtime, entry, "cancelled");
    await notice(runtime, context, "交互卡未能送达，没有授予权限。如任务仍在等待，请发 /stop。");
  }
}

async function submit(runtime, action, context) {
  const entry = runtime.interactions?.entries.get(action.interactionId);
  const r = entry?.request;
  if (!r || (!r.preview && (runtime.activeTurnIdByThreadId.get(r.threadId) !== r.turnId
    || runtime.settlingTurnByThreadId?.has(r.threadId)))) return "这张卡已失效";
  if (!(action.action === "answer" && r.type === "questionnaire") && action.action !== "decide") return "无效操作";
  if (entry.chatId !== context.chatId || entry.messageId !== context.messageId || !context.senderIds.includes(entry.senderId)) {
    return "请在原会话中使用自己的卡片";
  }
  const response = action.action === "answer" ? readInteractionForm(r, action.formValue) : { decision: action.decision };
  try {
    await runtime.interactions.submit(entry.id, context, response, async (_, answer) => {
      entry.rejected = answer.decision === "reject";
      entry.result = entry.rejected ? "你选择了拒绝" : answer.decision ? "你选择了同意" : "你已提交选择";
      if (r.preview) {
        if (answer.answers) entry.result = "你的选择：" + formatQuestionAnswer(r.questions[0], answer.answers[0]);
        return { status: entry.rejected ? "rejected" : "resolved" };
      }
      return entry.respond(answer);
    });
  } catch (error) {
    if (error.missingQuestion) return "第 " + error.missingQuestion + " 题还没有回答";
    return entry.state === "pending" ? "请检查选项和输入内容后重试" : "这张卡已处理或已失效";
  }
  if (["resolved", "rejected", "expired", "cancelled"].includes(entry.state)) {
    clearTimeout(entry.timer);
    entry.respond = null;
  }
  patch(runtime, entry);
  if (entry.state === "expired" || entry.state === "cancelled") return "这张卡已失效";
  return entry.state === "unknown" ? "回传未确认，请勿重复提交" : "已收到你的选择";
}

async function preview(runtime, context) {
  const id = randomUUID();
  const base = { preview: true, backend: "preview", backendInstance: "preview", nativeSessionId: id, threadId: id, turnId: id };
  await present(runtime, { ...base, type: "permission", title: "测试 · 操作确认", nativeRequestId: "confirm",
    detail: "仅测试按钮，不会执行操作或改变权限。", decisions: [{ id: "once", label: "同意本次" }, { id: "reject", label: "拒绝" }] }, context);
  await present(runtime, { ...base, type: "questionnaire", title: "测试 · 方案选择", nativeRequestId: "choose",
    questions: [{ id: "q0", prompt: "选择展示方式后可补充说明，也可直接写答案。仅回显，不改设置。", allowCustom: true,
      options: [{ id: "a", label: "精简" }, { id: "b", label: "详细" }] }] }, context);
}

module.exports = { present, submit, preview, resolveRequest, closeInteractions };
