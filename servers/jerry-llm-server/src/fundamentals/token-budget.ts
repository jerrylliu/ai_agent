/**
 * fundamentals/token-budget.ts
 *
 * 【支撑层】Token 预算与历史裁剪（纯函数）。
 *
 * 职责：
 *   - estimateTokens / estimateTokensFromMessages：字符串与 LangChain 消息的粗略 token 估算
 *     （中文每 1.5 字 ≈ 1 token；英文/数字/符号每 4 字符 ≈ 1 token）。
 *     真实计费请用厂商 tokenizer，本函数仅用于上下文窗口预算（误差可接受）。
 *   - computeTotalBudgetForModel / computeHistoryBudget：按模型上下文窗口计算历史消息预算
 *   - sliceHistoryByRounds：按轮次切片历史消息（1轮 = user + assistant），保留最近 N 轮
 *
 * 关联：fundamentals/fc-loop.ts / rag-mode.ts（调用方）、model-provider.ts（模型能力查询）。
 */

import {
  getCurrentModelId,
  getModelCapabilities,
  buildModelConfig,
} from './model-provider.js';

/**
 * 估算字符串占用的 token 数（粗略，用于历史裁剪和预算计算）。
 * 经验值：中文每 1.5 字 ≈ 1 token；英文/数字/符号每 4 字符 ≈ 1 token。
 * 真实计费请用厂商提供的 tokenizer，本函数仅用于上下文窗口预算（误差可接受）。
 */
export function estimateTokens(text: string): number {
  const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const otherChars = text.length - chineseChars;
  return Math.ceil(chineseChars / 1.5 + otherChars / 4);
}
/**
 * 根据模型上下文窗口大小计算历史消息的 token 总预算
 * FC 模式下需要扣除工具 Schema 占用的 token
 */
export function computeTotalBudgetForModel(isFCMode: boolean): number {
  const modelId = getCurrentModelId();
  const caps = getModelCapabilities(modelId);
  const modelConfig = buildModelConfig(modelId, { isFCMode });
  const modelCtx = modelConfig.numCtx ?? caps.contextLength;
  const isSmallContext = caps.contextLength < 8192;
  // 预留 System Prompt + 工具 Schema + 输出空间
  const systemPromptTokens = isSmallContext ? 800 : 1500;
  const toolSchemaTokens = isFCMode ? (isSmallContext ? 600 : 1500) : 0;
  const outputReserve = isSmallContext ? 800 : 2000;
  const budget =
    modelCtx - systemPromptTokens - toolSchemaTokens - outputReserve;
  return Math.max(budget, 500); // 至少保留 500
}

export interface HistoryBudget {
  maxRounds: number; // 允许传入的历史轮数（1轮 = user + assistant）
  budgetUsed: number; // 已被知识库/图片占用的预算
  budgetRemaining: number; // 剩余可用于历史的预算
}

/**
 * 基于模型上下文计算可传入的历史轮数
 * 策略：保留最近 N 轮对话，更早的由摘要替代
 * 小上下文模型（<8192）：N=3 轮
 * 大上下文模型（≥8192）：N=5 轮
 */
export function computeHistoryBudget(params: {
  totalBudget: number;
  knowledgeContextLength: number;
  imageCount: number;
  history: Array<{ role: string; content: string }>;
}): HistoryBudget {
  const { totalBudget, knowledgeContextLength, imageCount } = params;

  let budgetUsed = 0;

  // 知识库结果占用预算
  if (knowledgeContextLength > 0) {
    budgetUsed += estimateTokens(knowledgeContextLength.toString());
  }

  // 图片占用预算（每张约 1000 tokens）
  budgetUsed += imageCount * 1000;

  const budgetRemaining = Math.max(0, totalBudget - budgetUsed);

  // 基于模型上下文决定保留轮数
  const modelId = getCurrentModelId();
  const caps = getModelCapabilities(modelId);
  const maxRounds = caps.contextLength < 8192 ? 3 : 5;

  return { maxRounds, budgetUsed, budgetRemaining };
}

/**
 * 按轮次切片历史消息
 * 1轮 = 1个 user 消息 + 紧随其后的 assistant 消息
 * 保留最近 maxRounds 轮，更早的由摘要替代
 */
export function sliceHistoryByRounds(
  history: Array<{ role: string; content: string; images?: string[] }>,
  maxRounds: number,
): Array<{ role: string; content: string; images?: string[] }> {
  if (!history || history.length === 0 || maxRounds <= 0) return [];

  // 从后往前数轮次
  let roundsFound = 0;
  let sliceStart = history.length;

  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'user') {
      roundsFound++;
      if (roundsFound > maxRounds) break;
      sliceStart = i;
    }
  }

  return history.slice(sliceStart);
}
/**
 * 把 LangChain Message 数组的 input 估算为 token 数。
 * 用于流式结束后回调 onUsageComplete 上报"输入 token 数"。
 * - 字符串内容直接走 estimateTokens
 * - 多模态数组内容（多模态消息）：text 部分按字符估，每张图片固定计 1000 tokens
 *   （这是 OpenAI / Anthropic 公开的 tile-based 图片计费下限的近似值）
 */
export function estimateTokensFromMessages(messages: Array<any>): number {
  let total = 0;
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      total += estimateTokens(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (typeof part === 'string') {
          total += estimateTokens(part);
        } else if (part.text) {
          total += estimateTokens(part.text);
        } else if (part.type === 'image_url') {
          total += 1000; // 图片约 1000 tokens
        }
      }
    }
  }
  return total;
}
