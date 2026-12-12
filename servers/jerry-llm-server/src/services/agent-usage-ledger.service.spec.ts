/**
 * services/agent-usage-ledger.service.spec.ts
 *
 * 验证 P0-4 成本台账写入行为：
 *   1. totalTokens = input + output
 *   2. 按定价表估算成本（元）
 *   3. agentId 缺省回落 general
 *   4. 显式 agentId/agentName 透传
 *   5. 本地 ollama 模型成本为 0
 */

jest.mock('../fundamentals/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { AgentUsageLedgerService } from './agent-usage-ledger.service.js';
import { AgentUsageLedger } from '../entities/agent-usage-ledger.entity.js';
import type { Repository } from 'typeorm';

type LedgerRepoMock = { create: jest.Mock; save: jest.Mock };

function makeRepo(): LedgerRepoMock {
  return {
    create: jest.fn((data: Partial<AgentUsageLedger>) => data),
    save: jest.fn(async (data: Partial<AgentUsageLedger>) => data),
  };
}

function makeService(repo: LedgerRepoMock): AgentUsageLedgerService {
  return new AgentUsageLedgerService(
    repo as unknown as Repository<AgentUsageLedger>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('AgentUsageLedgerService.record', () => {
  it('计算 totalTokens 与估算成本，并默认归到 general', async () => {
    const repo = makeRepo();
    const service = makeService(repo);

    await service.record({
      userId: 'u1',
      sessionId: 's1',
      // 不传 agentId
      modelId: 'deepseek:deepseek-v4-flash',
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      responseTimeMs: 1234,
    });

    const row = repo.create.mock.calls[0][0] as Partial<AgentUsageLedger>;
    expect(row.agentId).toBe('general');
    expect(row.inputTokens).toBe(1_000_000);
    expect(row.outputTokens).toBe(500_000);
    expect(row.totalTokens).toBe(1_500_000);
    // deepseek-v4-flash：输入 0.5 元/1M，输出 1 元/1M
    // 1M*0.5 + 0.5M*1 = 1.0 元
    expect(row.estimatedCostCny).toBe('1.000000');
    expect(row.userId).toBe('u1');
    expect(row.sessionId).toBe('s1');
  });

  it('显式 agentId / agentName 原样落库', async () => {
    const repo = makeRepo();
    const service = makeService(repo);

    await service.record({
      userId: 'u1',
      agentId: 'research',
      agentName: '深度研究专家',
      modelId: 'deepseek:deepseek-v4-pro',
      inputTokens: 1000,
      outputTokens: 2000,
    });

    const row = repo.create.mock.calls[0][0] as Partial<AgentUsageLedger>;
    expect(row.agentId).toBe('research');
    expect(row.agentName).toBe('深度研究专家');
    expect(row.totalTokens).toBe(3000);
  });

  it('本地 ollama 模型成本为 0', async () => {
    const repo = makeRepo();
    const service = makeService(repo);

    await service.record({
      modelId: 'ollama:qwen3.5-2b',
      inputTokens: 100_000,
      outputTokens: 100_000,
    });

    const row = repo.create.mock.calls[0][0] as Partial<AgentUsageLedger>;
    expect(Number(row.estimatedCostCny)).toBe(0);
  });

  it('负数 / 非法 token 归零，不会产生负成本', async () => {
    const repo = makeRepo();
    const service = makeService(repo);

    await service.record({
      modelId: 'deepseek:deepseek-v4-flash',
      inputTokens: -100,
      outputTokens: Number.NaN,
    });

    const row = repo.create.mock.calls[0][0] as Partial<AgentUsageLedger>;
    expect(row.inputTokens).toBe(0);
    expect(row.outputTokens).toBe(0);
    expect(row.totalTokens).toBe(0);
    expect(Number(row.estimatedCostCny)).toBe(0);
  });
});
