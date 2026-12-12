/**
 * fundamentals/eval-ops/card.ts
 *
 * 【注册】eval-ops AgentCard（方案第⑥项）。
 * 开关门控与 research 卡同机制：不注册则 Supervisor 决策枚举不含 eval-ops，
 * prompt.ts 评测分支天然不可达。
 */

import { config } from '../config.js';
import { registerAgent } from '../supervisor/agent-registry.js';

export const EVAL_OPS_AGENT_CARD = {
  id: 'eval-ops',
  name: '评测运维专家',
  description:
    '评测运维与回归归因：用户想跑回归评测、对比检索效果是否退化、分析评测指标变化原因、' +
    '生成评测报告时选择。会自动选题、子进程执行 bench 评测（约 ¥1~3/次）、归因退化指标并出报告。' +
    '普通的检索问答、知识库查询不要选本 Agent。',
  // 评测图不走 FC 工具循环；回落 FC 主链路时保持检索类工具白名单
  toolNames: [
    'search_knowledge_base',
    'list_knowledge_base',
    'query_evaluation_stats',
  ],
  systemPromptSuffix:
    '\n\n你当前承担评测运维任务，请如实引用评测指标数据，不得编造数字。',
  handoffTo: ['analysis'],
} as const;

if (config.evalOpsAgentEnabled) {
  registerAgent({
    id: EVAL_OPS_AGENT_CARD.id,
    name: EVAL_OPS_AGENT_CARD.name,
    description: EVAL_OPS_AGENT_CARD.description,
    toolNames: EVAL_OPS_AGENT_CARD.toolNames,
    systemPromptSuffix: EVAL_OPS_AGENT_CARD.systemPromptSuffix,
    handoffTo: EVAL_OPS_AGENT_CARD.handoffTo,
  });
}
