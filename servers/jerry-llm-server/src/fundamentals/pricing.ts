/**
 * fundamentals/pricing.ts
 *
 * 【成本台账】模型单价表与成本估算（P0-4）。
 *
 * 用途：AgentUsageLedgerService 在请求完成时按 token 数估算成本（人民币/元），
 * 支撑"按 Agent 分账"。
 *
 * 注意：这里的单价是**估算值**（元 / 1M tokens），用于成本趋势与归属分析，
 * 不是精确账单。官方调价或换成真实计费口径时，只需改本文件，不影响调用方。
 */

export interface ModelPricing {
  /** 输入（prompt）单价，单位：元 / 100 万 tokens */
  inputPer1M: number;
  /** 输出（completion）单价，单位：元 / 100 万 tokens */
  outputPer1M: number;
}

/** 已知模型估算单价（元 / 1M tokens） */
const PRICING: Record<string, ModelPricing> = {
  'deepseek:deepseek-v4-flash': { inputPer1M: 0.5, outputPer1M: 1 },
  'deepseek:deepseek-v4-pro': { inputPer1M: 2, outputPer1M: 4 },
  'zhipu:glm-5.3-flash': { inputPer1M: 0.5, outputPer1M: 1 },
  'zhipu:glm-5.3': { inputPer1M: 4, outputPer1M: 8 },
};

/** 未登记模型的兜底单价（偏保守，避免低估成本） */
const DEFAULT_PRICING: ModelPricing = { inputPer1M: 1, outputPer1M: 2 };

/** 获取某模型的估算单价；本地 ollama 视为零成本 */
export function getModelPricing(modelId: string): ModelPricing {
  if (PRICING[modelId]) return PRICING[modelId];
  if (modelId.startsWith('ollama:')) return { inputPer1M: 0, outputPer1M: 0 };
  return DEFAULT_PRICING;
}

/**
 * 估算一次调用的成本（元），保留 6 位小数（与 agent_usage_ledger.estimatedCostCny 精度一致）。
 */
export function estimateCostCny(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const pricing = getModelPricing(modelId);
  const input = Number.isFinite(inputTokens) ? Math.max(0, inputTokens) : 0;
  const output = Number.isFinite(outputTokens) ? Math.max(0, outputTokens) : 0;
  const cost =
    (input / 1_000_000) * pricing.inputPer1M +
    (output / 1_000_000) * pricing.outputPer1M;
  return Math.round(cost * 1_000_000) / 1_000_000;
}
