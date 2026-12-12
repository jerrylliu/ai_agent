/**
 * fundamentals/doc-qa/index.ts
 *
 * 【出口】文档质检 Agent 对外暴露面（方案第⑦项）。
 * import card.ts 触发 AgentCard 注册时序（开关门控在 card.ts 内）。
 */

export { runDocQaAgent } from './runner.js';
export { DocQaError } from './errors.js';
export { DOC_QA_AGENT_CARD } from './card.js';
export { setDocQaDataSource, collectDocQaData, listDocIdsForQa } from './collector.js';
export {
  runStructureChecker,
  runContentChecker,
  runMediaChecker,
} from './checkers.js';
export { buildReportMarkdown } from './graph.js';

// 注册时序：import 即执行 card.ts 的门控注册
import './card.js';
