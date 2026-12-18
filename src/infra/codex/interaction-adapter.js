const { formatQuestionAnswer } = require("../../domain/interaction/interaction-store");

// Translate only native server requests. A string in the assistant reply is never a permission.
const kinds = new Map([
  ["item/commandExecution/requestApproval", "执行命令"],
  ["item/fileChange/requestApproval", "修改文件"],
  ["item/permissions/requestApproval", "申请本轮权限"],
  ["item/tool/requestUserInput", "请选择方案"],
]);

function nativeInteraction(runtime, message) {
  const { id, method, params: p } = message;
  if (!kinds.has(method) || id == null) return;
  const common = {
    threadId: p.threadId, turnId: p.turnId, nativeSessionId: p.threadId, nativeRequestId: String(id),
    backend: "codex", backendInstance: message.bridgeProvider || "codex", title: kinds.get(method),
  };
  // Retain the originating RPC client: numeric request ids can overlap across providers.
  const target = message.bridgeClient || runtime.codex;
  const reply = async payload => {
    await target.sendResponse(id, payload);
    return { status: "submitted" };
  };
  if (method === "item/tool/requestUserInput") {
    if (!p.questions?.length || p.questions.some(q => q.isSecret)) {
      return { refuse: () => reply({ answers: {} }) };
    }
    const questions = p.questions.map((q, i) => ({
      id: "q" + i, prompt: q.question, multiple: false, allowCustom: q.isOther || !q.options?.length,
      options: (q.options || []).map((o, j) => ({ id: "opt" + j, label: o.label, description: o.description })),
    }));
    return { ...common, type: "questionnaire", questions, allowReject: true,
      respond: answer => reply({ answers: answer.answers ? Object.fromEntries(answer.answers.map((a, i) => [
        p.questions[i].id, { answers: [formatQuestionAnswer(questions[i], a)] },
      ])) : {} }),
    };
  }
  const grant = method === "item/permissions/requestApproval";
  const permissions = Object.fromEntries(Object.entries(p.permissions || {}).filter(([k, v]) => v && ["network", "fileSystem"].includes(k)));
  const available = p.availableDecisions || ["accept", "decline"];
  const decline = available.includes("decline") ? "decline" : "cancel";
  const detail = [p.reason, p.kind === "writeStdin" ? "向运行中的命令写入输入" : "",
    p.grantRoot && ("申请会话写入范围：" + p.grantRoot), p.cwd && ("位置：" + p.cwd),
    p.command && ("命令：" + p.command),
    p.networkApprovalContext && JSON.stringify(p.networkApprovalContext),
    grant ? JSON.stringify(permissions) : p.additionalPermissions && JSON.stringify(p.additionalPermissions),
  ].filter(Boolean).join("\n") || common.title;
  const decisions = [{ id: "reject", label: decline === "cancel" ? "取消本轮" : "拒绝" }];
  if (available.includes("accept") && detail.length <= 2900 && !(grant && !Object.keys(permissions).length)) {
    decisions.unshift({ id: "once", label: grant ? "仅本轮允许" : "同意本次" });
  }
  return { ...common, type: "permission", decisions,
    detail: detail.length > 2900 ? "请求过长，无法完整展示，请拒绝并要求拆分。" : detail,
    respond: answer => reply(grant ? { permissions: answer.decision === "once" ? permissions : {}, scope: "turn" }
      : { decision: answer.decision === "once" ? "accept" : decline }),
  };
}
module.exports = { nativeInteraction, kinds };
