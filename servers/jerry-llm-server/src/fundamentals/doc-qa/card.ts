/**
 * fundamentals/doc-qa/card.ts
 *
 * 【注册】doc-qa AgentCard（方案第⑦项）。
 * 开关门控与 research / eval-ops 卡同机制：不注册则 Supervisor 决策枚举不含 doc-qa，
 * prompt.ts 质检分支天然不可达。
 */

import { config } from '../config.js';
import { registerAgent } from '../supervisor/agent-registry.js';

export const DOC_QA_AGENT_CARD = {
  id: 'doc-qa',
  name: '入库质检专家',
  description:
    '文档入库质量质检：用户想检查某篇文档的入库质量、排查"为什么这篇文档检索不出来"、' +
    '查看分块/图片处理有没有缺陷时选择。会自动采集分块与图片数据，用规则检查结构/内容/媒体缺陷' +
    '并给出修复建议（约 1 次 LLM 调用，几乎不花钱）。普通的文档内容问答、检索不要选本 Agent。',
  toolNames: [
    'search_knowledge_base',
    'list_knowledge_base',
    'document_ops',
  ],
  systemPromptSuffix:
    '\n\n你当前承担文档质检任务，请如实引用质检发现项与评分，不得编造缺陷。',
  handoffTo: ['document'],
} as const;

if (config.docQaAgentEnabled) {
  registerAgent({
    id: DOC_QA_AGENT_CARD.id,
    name: DOC_QA_AGENT_CARD.name,
    description: DOC_QA_AGENT_CARD.description,
    toolNames: DOC_QA_AGENT_CARD.toolNames,
    systemPromptSuffix: DOC_QA_AGENT_CARD.systemPromptSuffix,
    handoffTo: DOC_QA_AGENT_CARD.handoffTo,
  });
}
