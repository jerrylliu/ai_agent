/**
 * fundamentals/kb-ops/errors.ts
 *
 * 知识库运维 Agent 专用错误类型（与 doc-qa / eval-ops 同模式）。
 */
export class KbOpsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KbOpsError';
  }
}
