/**
 * fundamentals/kb-ops/index.ts
 *
 * 知识库运维 Agent 模块出口（方案第⑧项）。
 * import 本模块即触发 AgentCard 注册（开关门控在 card.ts 内部判断）。
 */

export { runKbOpsAgent, type RunKbOpsAgentParams } from './runner.js';
export { buildKbOpsGraphCompiled, buildReportMarkdown } from './graph.js';
export { assessKbOps } from './assessor.js';
export {
  collectKbOpsData,
  setKbOpsDataSource,
  getDataSource,
} from './collector.js';
export { setKbOpsFixerServices, executeWhitelistedFixes, type KbOpsFixerServices } from './fixers.js';
export { KbOpsError } from './errors.js';
export { KB_OPS_AGENT_CARD } from './card.js';
export type {
  KbOpsFinding,
  KbOpsCollected,
  KbFixResult,
  KbOpsStateType,
  KbDimension,
} from './state.js';

// 注册副作用：开启开关时把 kb-ops 卡写进 Supervisor 注册表
import './card.js';
