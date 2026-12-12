/**
 * fundamentals/orchestrator/errors.ts
 *
 * 【错误边界】多轮编排的可识别异常。
 * runner 捕获后交由 prompt.ts 统一走"重置内容 → 回落 FC 主链路"，
 * 与 ResearchAgentError 同一处理方式（编排失败不应让用户看到空白回答）。
 */
export class OrchestratorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrchestratorError';
  }
}
