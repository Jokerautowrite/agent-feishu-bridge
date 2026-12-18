const { privateTasks } = require("../interaction/task-progress");
// Only on an explicit delivery request. Never interpret an attachment preview as intent.
function withDeliveryHint(runtime, normalized, body) {
  if (!privateTasks(runtime, normalized.chatId, normalized.chatType)) return body;
  const text = String(normalized.text || "").split("[System note:", 1)[0];
  const wants = /(?:发给我|发我|传给我|传我|发过来|发回来|发到飞书|发一?份|发(?:张|个|段|图片|视频|文件|截图)|发送|回传|交付|send me|send to (?:feishu|lark))/i;
  const resource = /图|视频|文件|附件|截图|录屏|报告|表格|文档|压缩包|音频|\.(?:mp4|png|jpe?g|pdf|xlsx|docx|zip)|image|video|file|screenshot/i;
  if (/(?:不用|不要|别|不必).{0,4}(?:发|传)|怎么发|如何发/.test(text)) return body;
  if (!wants.test(text) || !(resource.test(text) || normalized.attachments?.length)) return body;
  const dir = runtime.config?.attachmentExportDir || "deliverables";
  return body + "\n\n[飞书附件提示：仅在用户明确要求发送时，把成品放在当前工作区 " + dir
    + "/，在最终回复另起一行写 [[codex-feishu-send:" + dir + "/实际文件名]]，每个文件一行。图片≤10MB，其他≤30MB；不要复述示例或发送私有缓存。]";
}
module.exports = { withDeliveryHint };
