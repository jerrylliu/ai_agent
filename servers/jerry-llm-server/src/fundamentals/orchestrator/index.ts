/**
 * fundamentals/orchestrator/index.ts
 *
 * 多轮多 Agent 编排（P2）统一出口。
 * 外部只依赖 runOrchestrator；图与纯函数导出供单测使用。
 */
export { runOrchestrator, type RunOrchestratorParams } from './runner.js';
export {
  buildOrchestratorGraph,
  planOrchestration,
  clampSteps,
  shouldContinueRound,
  MAX_PLAN_STEPS,
  MAX_NEXT_STEPS,
  type OrchestratorDeps,
  type OrchestratorStep,
} from './orchestrator-graph.js';
export { OrchestratorError } from './errors.js';
