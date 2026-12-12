/**
 * fundamentals/doc-qa/errors.ts
 *
 * 【支撑层】质检 Agent 专用错误（方案第⑦项）。
 * 与 EvalOpsError / ResearchAgentError 同模式：prompt.ts 捕获后回落 FC 主链路。
 */
export class DocQaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocQaError';
  }
}
