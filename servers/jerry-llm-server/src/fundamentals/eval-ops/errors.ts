/**
 * fundamentals/eval-ops/errors.ts
 *
 * 【支撑层】评测运维 Agent 专用错误（方案第⑥项）。
 * 与 ResearchAgentError 同模式：prompt.ts 捕获后回落 FC 主链路。
 */
export class EvalOpsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvalOpsError';
  }
}
