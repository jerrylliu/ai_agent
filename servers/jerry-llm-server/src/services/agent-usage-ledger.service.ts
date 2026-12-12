import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AgentUsageLedger } from '../entities/agent-usage-ledger.entity.js';
import { logger } from '../fundamentals/logger.js';
import { estimateCostCny } from '../fundamentals/pricing.js';

/** 写台账的入参（一次请求完成时由 AppService 上抛的用量转换而来） */
export interface AgentUsageLedgerEntry {
  userId?: string;
  sessionId?: string;
  /** Agent 归属；缺省回落 general（兼容未接入归因的旧路径） */
  agentId?: string;
  agentName?: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  responseTimeMs?: number;
}

/** 按 Agent 分账的单行结果 */
export interface AgentUsageBreakdownRow {
  agentId: string;
  agentName: string | null;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** 估算成本（元） */
  estimatedCostCny: number;
  avgResponseTimeMs: number;
}

export interface AgentUsageBreakdown {
  days: number;
  from: string;
  totals: {
    calls: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostCny: number;
  };
  agents: AgentUsageBreakdownRow[];
}

/** 把数据库聚合返回值（多为字符串）安全转成数字 */
function toNum(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Agent 成本台账服务（P0-4）。
 *
 * - record：请求完成时写一行，按 agentId 归因 token 与估算成本
 * - getBreakdown：按 Agent 聚合统计（调用次数 / token / 成本 / 平均耗时）
 */
@Injectable()
export class AgentUsageLedgerService {
  constructor(
    @InjectRepository(AgentUsageLedger)
    private readonly repository: Repository<AgentUsageLedger>,
  ) {}

  /**
   * 记录一条 Agent 用量台账。
   *
   * 失败向上抛出，由调用方（AppService 的 fire-and-forget 回调）记日志，
   * 不阻断主流程。
   */
  async record(entry: AgentUsageLedgerEntry): Promise<AgentUsageLedger> {
    const inputTokens = Number.isFinite(entry.inputTokens)
      ? Math.max(0, Math.trunc(entry.inputTokens))
      : 0;
    const outputTokens = Number.isFinite(entry.outputTokens)
      ? Math.max(0, Math.trunc(entry.outputTokens))
      : 0;
    const totalTokens = inputTokens + outputTokens;
    const agentId = entry.agentId || 'general';
    const estimatedCostCny = estimateCostCny(
      entry.modelId,
      inputTokens,
      outputTokens,
    );

    const row = this.repository.create({
      userId: entry.userId || 'default',
      sessionId: entry.sessionId ?? null,
      agentId,
      agentName: entry.agentName ?? null,
      modelId: entry.modelId,
      inputTokens,
      outputTokens,
      totalTokens,
      estimatedCostCny: estimatedCostCny.toFixed(6),
      responseTimeMs: entry.responseTimeMs ?? null,
    });

    const saved = await this.repository.save(row);
    logger.debug('Agent 成本台账已记录', {
      module: 'AgentUsageLedgerService',
      agentId,
      modelId: entry.modelId,
      inputTokens,
      outputTokens,
      estimatedCostCny,
    });
    return saved;
  }

  /**
   * 按 Agent 聚合分账。
   *
   * @param params.userId 可选，按用户过滤（为空则全量）
   * @param params.days   统计最近天数，默认 7，范围 [1, 365]
   * @param params.agentId 可选，只看某个 Agent
   */
  async getBreakdown(
    params: {
      userId?: string;
      days?: number;
      agentId?: string;
    } = {},
  ): Promise<AgentUsageBreakdown> {
    const days =
      typeof params.days === 'number' && params.days > 0
        ? Math.min(365, Math.trunc(params.days))
        : 7;
    const from = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const qb = this.repository
      .createQueryBuilder('l')
      .select('l.agentId', 'agentId')
      .addSelect('MAX(l.agentName)', 'agentName')
      .addSelect('COUNT(*)', 'calls')
      .addSelect('COALESCE(SUM(l.inputTokens), 0)', 'inputTokens')
      .addSelect('COALESCE(SUM(l.outputTokens), 0)', 'outputTokens')
      .addSelect('COALESCE(SUM(l.totalTokens), 0)', 'totalTokens')
      .addSelect('COALESCE(SUM(l.estimatedCostCny), 0)', 'estimatedCostCny')
      .addSelect('COALESCE(AVG(l.responseTimeMs), 0)', 'avgResponseTimeMs')
      .where('l.createdAt >= :from', { from })
      .groupBy('l.agentId')
      .orderBy('totalTokens', 'DESC');

    if (params.userId) {
      qb.andWhere('l.userId = :userId', { userId: params.userId });
    }
    if (params.agentId) {
      qb.andWhere('l.agentId = :agentId', { agentId: params.agentId });
    }

    const raw = await qb.getRawMany<Record<string, unknown>>();

    const agents: AgentUsageBreakdownRow[] = raw.map((r) => ({
      agentId: String(r.agentId ?? 'unknown'),
      agentName: r.agentName ? String(r.agentName) : null,
      calls: toNum(r.calls),
      inputTokens: toNum(r.inputTokens),
      outputTokens: toNum(r.outputTokens),
      totalTokens: toNum(r.totalTokens),
      estimatedCostCny:
        Math.round(toNum(r.estimatedCostCny) * 1_000_000) / 1_000_000,
      avgResponseTimeMs: Math.round(toNum(r.avgResponseTimeMs)),
    }));

    const totals = agents.reduce(
      (acc, a) => {
        acc.calls += a.calls;
        acc.inputTokens += a.inputTokens;
        acc.outputTokens += a.outputTokens;
        acc.totalTokens += a.totalTokens;
        acc.estimatedCostCny += a.estimatedCostCny;
        return acc;
      },
      {
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostCny: 0,
      },
    );
    totals.estimatedCostCny =
      Math.round(totals.estimatedCostCny * 1_000_000) / 1_000_000;

    return {
      days,
      from: from.toISOString(),
      totals,
      agents,
    };
  }
}
