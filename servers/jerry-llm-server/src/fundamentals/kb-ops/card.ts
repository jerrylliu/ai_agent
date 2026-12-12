/**
 * fundamentals/kb-ops/card.ts
 *
 * 【注册】kb-ops AgentCard（方案第⑧项）。
 * 开关门控与 doc-qa 卡同机制：不注册则 Supervisor 决策枚举不含 kb-ops，
 * prompt.ts 运维分支天然不可达。
 */

import { config } from '../config.js';
import { registerAgent } from '../supervisor/agent-registry.js';

export const KB_OPS_AGENT_CARD = {
  id: 'kb-ops',
  name: '知识库运维专家',
  description:
    '知识库全局巡检与运维：用户想巡检知识库健康状况、排查"同步为什么失败/检索为什么命中脏数据"、' +
    '清理孤岛向量、查看重复文档与 KG 抽取积压时选择。六维巡检（同步/孤块/重复/KG/链接/过期），' +
    '低风险项（同步重试/孤块清理/缺失分块重建）会自动修复（约 1 次 LLM 调用，几乎不花钱）。' +
    '单篇文档的质量质检请选 doc-qa，检索问答不要选本 Agent。',
  toolNames: [
    'search_knowledge_base',
    'list_knowledge_base',
    'knowledge_source_ops',
    'document_ops',
  ],
  systemPromptSuffix:
    '\n\n你当前承担知识库巡检任务，请如实引用巡检发现项与修复结果，不得编造发现。',
  handoffTo: ['document'],
} as const;

if (config.kbOpsAgentEnabled) {
  registerAgent({
    id: KB_OPS_AGENT_CARD.id,
    name: KB_OPS_AGENT_CARD.name,
    description: KB_OPS_AGENT_CARD.description,
    toolNames: KB_OPS_AGENT_CARD.toolNames,
    systemPromptSuffix: KB_OPS_AGENT_CARD.systemPromptSuffix,
    handoffTo: KB_OPS_AGENT_CARD.handoffTo,
  });
}
