/**
 * fundamentals/research-agent/index.ts
 *
 * 【出口】深度研究 Agent 对外暴露面（方案第⑤项）。
 *
 * 注意：必须 import card.ts 以触发 AgentCard 注册时序（开关门控在 card.ts 内），
 * prompt.ts 经本文件间接完成注册。
 */

export { runResearchAgent, resolveResearchConfirmation } from './runner.js';
export { ResearchAgentError } from './errors.js';
export { RESEARCH_AGENT_CARD } from './card.js';

// 注册时序：import 即执行 card.ts 的门控注册
import './card.js';
