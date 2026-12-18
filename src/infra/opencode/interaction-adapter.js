// OpenCode's native requests are scoped to a session and its project directory.
const { formatQuestionAnswer } = require("../../domain/interaction/interaction-store");

function openCodeInteraction(client, { threadId, turnId, kind, request }) {
  if (!["permission", "question"].includes(kind) || request?.sessionID !== threadId
    || typeof request.id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(request.id)) return;
  const common = {
    backend: "opencode", backendInstance: "opencode:" + kind, threadId, turnId,
    nativeSessionId: threadId, nativeRequestId: request.id,
  };
  const send = (action, body) => client.replyToInteraction({
    threadId, turnId, kind, requestId: request.id, action, body,
  });
  const reject = () => kind === "question" ? send("reject") : send("reply", { reply: "reject" });
  if (kind === "permission") {
    const { permission, patterns } = request;
    // Never grant a clipped or missing scope. Do not echo tool metadata or 'always' patterns.
    if (typeof permission !== "string" || !permission.trim() || !Array.isArray(patterns) || !patterns.length
      || patterns.some(p => typeof p !== "string" || !p.trim())) return { refuse: reject };
    const detail = "权限：" + permission + "\n本次范围：\n" + patterns.join("\n");
    if (detail.length > 3000) return { refuse: reject };
    return { ...common, type: "permission", title: "OpenCode · 操作确认", detail,
      decisions: [{ id: "once", label: "同意本次" }, { id: "reject", label: "拒绝" }],
      respond: answer => answer.decision === "once" ? send("reply", { reply: "once" }) : reject(),
    };
  }
  if (!Array.isArray(request.questions) || !request.questions.length || request.questions.some(q =>
    typeof q?.question !== "string" || !q.question.trim() || q.question.length > 2000 || q.isSecret || q.secret
    || !Array.isArray(q.options) || (!q.options.length && q.custom === false)
    || q.options.some(o => typeof o?.label !== "string" || !o.label.trim() || o.label.length > 200))) {
    return { refuse: reject };
  }
  const questions = request.questions.map((q, i) => ({
    id: "q" + i, prompt: q.question, multiple: q.multiple === true, allowCustom: q.custom !== false,
    options: q.options.map((o, j) => ({ id: "opt" + j, label: o.label, description: o.description })),
  }));
  return { ...common, type: "questionnaire", title: "OpenCode · 请回答", allowReject: true, questions,
    respond(answer) {
      if (answer.decision === "reject") return reject();
      const answers = answer.answers.map((a, i) => {
        const q = questions[i];
        if (!q.multiple) return [formatQuestionAnswer(q, a)];
        const labels = a.selected.map(id => q.options.find(o => o.id === id).label);
        if (a.text) labels.push(a.text);
        return labels;
      });
      return send("reply", { answers });
    },
  };
}

module.exports = { openCodeInteraction };
