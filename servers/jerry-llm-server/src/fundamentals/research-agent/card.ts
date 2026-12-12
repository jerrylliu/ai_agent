/**
 * fundamentals/research-agent/card.ts
 *
 * 【注册】research AgentCard（方案第⑤项）。
 *
 * 为什么用开关门控注册而不是无条件注册：
 *   Supervisor 的决策枚举来自注册表（listAgentIds）——AgentCard 不注册，
 *   Supervisor 就永远不会选 research，prompt.ts 的研究分支天然不可达。
 *   这与第④项"空注册表时决策枚举只剩 direct"的双保险是同一机制，
 *   RESEARCH_AGENT_ENABLED=false 时行为与第④项逐字节一致。
 *
 * 本文件被 prompt.ts 静态 import（经 index.ts），模块加载即完成注册时序。
 */

import { config } from '../config.js';
import { registerAgent } from '../supervisor/agent-registry.js';

// ==================== research AgentCard ====================

/**
 * description 是 Supervisor LLM 决策的直接依据，边界必须写清：
 * 什么情况选 research（调研/汇总/对比+报告）、什么情况不选（单点问答/寒暄）。
 */
export const RESEARCH_AGENT_CARD = {
  id: 'research',
  name: '深度研究专家',
  description:
    '深度研究与报告生成：用户想调研一个主题、汇总多份资料、对比多个方案，' +
    '并产出带引用来源的结构化报告时选择。会先拆解研究计划请用户确认，' +
    '再并行检索知识库与联网信息。简单事实问答、闲聊、单点查询不要选本 Agent。',
  // 研究图不走 FC 工具循环；此处白名单仅在"研究图失败回落 FC 主链路"时生效，
  // 让回落路径保持检索专家的合理工具集而非全量工具
  toolNames: [
    'search_knowledge_base',
    'list_knowledge_base',
    'search_web',
    'crawl_webpage',
  ],
  systemPromptSuffix:
    '\n\n你当前承担深度研究任务，请优先使用检索类工具收集资料，回答需标注信息来源。',
  handoffTo: ['analysis', 'document'],
} as const;

if (config.researchAgentEnabled) {
  registerAgent({
    id: RESEARCH_AGENT_CARD.id,
    name: RESEARCH_AGENT_CARD.name,
    description: RESEARCH_AGENT_CARD.description,
    toolNames: RESEARCH_AGENT_CARD.toolNames,
    systemPromptSuffix: RESEARCH_AGENT_CARD.systemPromptSuffix,
    handoffTo: RESEARCH_AGENT_CARD.handoffTo,
  });
}
