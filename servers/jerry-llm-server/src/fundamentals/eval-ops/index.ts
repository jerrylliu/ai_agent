/**
 * fundamentals/eval-ops/index.ts
 *
 * 【出口】评测运维 Agent 对外暴露面（方案第⑥项）。
 * import card.ts 触发 AgentCard 注册时序（开关门控在 card.ts 内）。
 */

export { runEvalOpsAgent } from './runner.js';
export { EvalOpsError } from './errors.js';
export { EVAL_OPS_AGENT_CARD } from './card.js';

// 注册时序：import 即执行 card.ts 的门控注册
import './card.js';
