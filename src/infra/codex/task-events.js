function cleanStep(step) {
  return String(step || "").replace(/[\r\n\s]+/g, " ").replace(/[<>*_~\[\]()#|\\]/g, " ").trim().slice(0, 60);
}

const KNOWN_TOOL_LABELS = {
  shell: "执行命令",
  read: "查看文件", read_file: "查看文件", view_file: "查看文件",
  view_file_outline: "查看文件结构", view_code_item: "查看代码定义",
  grep: "搜索代码", grep_search: "搜索代码",
  glob: "查找文件", find_by_name: "查找文件",
  list: "查看目录", list_dir: "查看目录", ls: "查看目录",
  edit: "修改文件", edit_file: "修改文件", apply_patch: "修改文件",
  replace_file_content: "修改文件", multi_replace_file_content: "修改文件", sed_file: "修改文件",
  notebookedit: "修改笔记", notebook_edit: "修改笔记",
  write: "写入文件", write_file: "写入文件", write_to_file: "写入文件",
  task: "协调子任务", agent: "协调子任务", invoke_subagent: "协调子任务",
  todowrite: "更新计划", todo_write: "更新计划",
  webfetch: "查看网页", web_fetch: "查看网页", read_url_content: "查看网页",
  websearch: "搜索网页", web_search: "搜索网页", search_web: "搜索网页",
  question: "询问你的选择", ask_question: "询问你的选择", askuserquestion: "询问你的选择",
  skill: "读取技能说明",
};

function taskUpdate({ method, params = {} }, backend) {
  if (method === "turn/plan/updated" && Array.isArray(params.plan)) {
    return { plan: params.plan.map(s => ({ step: cleanStep(s?.step), status: s?.status })).filter(s => s.step) };
  }
  if (method !== "item/started" && method !== "item/completed") return;
  const item = params.item || {};
  const end = method === "item/completed";
  const labels = { webSearch: "搜索网页", mcpToolCall: "查询外部服务", fileChange: "修改文件", collabAgentToolCall: "协调子任务" };
  let label = labels[item.type];
  if (item.type === "mcpToolCall") {
    const toolKey = String(item.name || item.toolName || "").trim().toLowerCase();
    if (toolKey && Object.hasOwn(KNOWN_TOOL_LABELS, toolKey)) label = KNOWN_TOOL_LABELS[toolKey];
  }
  if (item.type === "commandExecution" || item.type === "localShellCall") {
    const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
    const command = String(item.command || "").replace(/^\S*(?:bash|sh|zsh)\s+-\w*c\s+['"]?/, "");
    label = actions.length && actions.every(a => a.type === "read") ? "查看文件"
      : actions.length && actions.every(a => a.type === "search" || a.type === "listFiles") ? "查找文件和代码"
      : /^(?:(?:npm|pnpm|yarn|cargo|go) (?:run )?test|pytest|python3? -m pytest|node (?:--test|scripts\/test-))\b/.test(command) ? "运行测试"
      : /^(?:ls|rg|find|git (?:log|diff|status))\b/.test(command) ? "查看项目和改动"
      : /^(?:cat|head|tail|sed)\b/.test(command) ? "查看文件" : "执行本地操作";
  }
  if (typeof label !== "string") return;
  const failed = ["failed", "declined", "cancelled"].includes(item.status) || (Number.isInteger(item.exitCode) && item.exitCode !== 0);
  const suffix = !end ? "进行中" : failed ? "未成功" : "已结束";
  return { activity: label + " · " + suffix };
}

module.exports = { taskUpdate };
