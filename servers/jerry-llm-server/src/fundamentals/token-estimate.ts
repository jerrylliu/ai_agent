/**
 * fundamentals/token-estimate.ts
 *
 * 【支撑层】纯函数 token 估算（无任何模块依赖）。
 *
 * 为什么独立成文件：token-budget.ts 依赖 model-provider（LangChain 模型客户端、
 * Redis、crypto 等重依赖），而引用解析（citations.ts）只需要估算公式本身
 * 来产出 citation_map_token_ratio（plan 7.3）——若直接从 token-budget 引入会
 * 把整套模型客户端拖进纯函数模块与其单测。这里只保留换算公式，token-budget
 * 原样再导出，既有调用方（`estimateTokens from './token-budget'`）不受影响。
 */

/**
 * 估算字符串占用的 token 数（粗略，用于历史裁剪、预算计算与协议块占比指标）。
 * 经验值：中文每 1.5 字 ≈ 1 token；英文/数字/符号每 4 字符 ≈ 1 token。
 * 真实计费请用厂商提供的 tokenizer，本函数仅用于上下文窗口预算（误差可接受）。
 */
export function estimateTokens(text: string): number {
  const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const otherChars = text.length - chineseChars;
  return Math.ceil(chineseChars / 1.5 + otherChars / 4);
}
