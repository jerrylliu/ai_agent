/**
 * fundamentals/research-agent/errors.ts
 *
 * 【支撑层】研究 Agent 专用错误（方案第⑤项）。
 *
 * 与 FCFallbackError 同一设计模式：prompt.ts 捕获后降级回落 FC 主链路。
 * cancelled 标记区分"用户主动取消"（不回落，SSE 已关）与"执行失败"（回落）。
 */
export class ResearchAgentError extends Error {
  /** 是否为用户取消导致（客户端断开 / 确认拒绝后的清理路径） */
  readonly cancelled: boolean;

  constructor(message: string, options?: { cancelled?: boolean }) {
    super(message);
    this.name = 'ResearchAgentError';
    this.cancelled = options?.cancelled ?? false;
  }
}
