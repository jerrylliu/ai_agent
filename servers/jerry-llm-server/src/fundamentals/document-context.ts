/**
 * fundamentals/document-context.ts —— 聊天直传文档上下文（指令-数据分离）
 *
 * 【为什么存在】
 *   旧实现把"用户话语 + 文档全文"在前端拼成一个 message 字符串发送，导致服务端
 *   所有判定类消费者（工具意图检测、Agent 路由、注入检测、动态工具选择、磁盘工具
 *   执行守卫）拿到的输入被文档内容污染：文档正文出现"磁盘""分析"等词就会误触发
 *   工具意图并注入确定性指令（生产案例 2026-12-07：提问文档架构图被误调
 *   suggest_disk_cleanup）。
 *
 * 【职责】
 *   1. 定义 ChatDocumentBlock 传输契约（前端 useChat → controller → prompt 层透传）；
 *   2. 提供唯一的"文档块 → 模型上下文文本"渲染函数，保证拼接格式全链路一致。
 *
 * 【口径】
 *   - 判定类输入 = 用户话语（promptText），禁止混入文档内容；
 *   - 文档内容只在消息拼装阶段通过 renderDocumentContext 追加到用户消息。
 */

/** 聊天直传文档块（与前端 api.ts 的 ChatDocumentBlock 结构保持一致） */
export interface ChatDocumentBlock {
  /** 文档文件名（渲染为【文档：xx】标题） */
  fileName: string;
  /** 提取后的文档全文本（可能带截断标记）；空串表示解析失败，回退为引用链接 */
  text: string;
  /** 是否被解析上限截断 */
  truncated?: boolean;
  /** 原始文件 URL（无文本时兜底引用） */
  fileUrl?: string;
}

/** 单个文档块的渲染上限：聊天直传超大文档由前端解析上限控制，这里兜底防御 */
const MAX_BLOCK_TEXT_CHARS = 200_000;

/**
 * 把文档块渲染为追加到用户消息后的上下文文本。
 *
 * 格式与旧实现（前端拼装）逐字节兼容：`【文档：文件名】\n正文`，
 * 空文本回退 `【文档：文件名】(url)`，保证模型侧行为与改造前一致。
 *
 * @param blocks 文档块数组；空/undefined 返回空串（无文档不追加任何内容）
 * @returns 以 "\n\n" 分隔的完整文档上下文；调用方直接拼在用户话语之后
 */
export function renderDocumentContext(
  blocks?: ChatDocumentBlock[],
): string {
  if (!blocks || blocks.length === 0) return '';
  const sections = blocks.map((block) => {
    const text = (block.text ?? '').slice(0, MAX_BLOCK_TEXT_CHARS);
    if (text) {
      return `【文档：${block.fileName}】\n${text}`;
    }
    return `【文档：${block.fileName}】(${block.fileUrl ?? ''})`;
  });
  return sections.join('\n\n');
}
