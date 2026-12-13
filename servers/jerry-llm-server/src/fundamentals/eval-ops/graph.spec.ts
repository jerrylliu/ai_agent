/**
 * fundamentals/eval-ops/graph.spec.ts
 *
 * 评测运维图单测（方案第⑥项验收）。
 *
 * 测试策略（与 research-agent/graph.spec.ts 同模式）：
 *   - mock model-provider：按调用序返回结构化决策（case_selector/analyzer）与
 *     reporter 流，不真调 LLM
 *   - mock bench-runner：子进程层整体替换（不真跑 bench），验证图编排逻辑
 *   - mock sse-writer / logger：断言与静音
 *
 * 覆盖：
 *   1. 全链路：环境就绪 → 选题 → 执行 → 归因 → 报告 + 用量聚合
 *   2. 环境不 ready：runner 短路 → reporter 输出缺失说明（正常路径不抛错）
 *   3. 费用护栏：LLM 贪多（totalCases=50）被截断到 MAX_EVAL_CASES=20
 *   4. 选题幻觉题型 → EvalOpsError（validateAllocation 拦截）
 *   5. runner 子进程失败 → EvalOpsError（prompt.ts 回落 FC 主链路）
 *   6. AgentCard 开关门控：开关关不注册，开关开注册
 */

// ==================== Mock：LLM 与日志与 SSE ====================

const structuredOutputQueue: Array<Record<string, unknown>> = [];
let reporterStreamText = '';

jest.mock('../logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../model-provider.js', () => ({
  getCurrentModelId: jest.fn().mockReturnValue('deepseek:deepseek-v4-flash'),
  buildModelConfig: jest.fn().mockReturnValue({
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
  }),
  createRateLimitedLLM: jest.fn(() => ({
    withStructuredOutput: (_schema: unknown, _opts?: unknown) => ({
      invoke: jest.fn(async () => {
        const output = structuredOutputQueue.shift();
        if (!output) throw new Error('mock: structuredOutputQueue 已空');
        return {
          raw: { usage_metadata: { input_tokens: 100, output_tokens: 50 } },
          parsed: output,
        };
      }),
    }),
    stream: jest.fn(async () => {
      const chunks = reporterStreamText.match(/.{1,10}/s) ?? [];
      return (async function* () {
        for (const text of chunks) {
          yield new AIMessageChunk(text);
        }
      })();
    }),
  })),
}));

jest.mock('../sse-writer.js', () => ({
  sendAgentNode: jest.fn(),
  sendTaskPlan: jest.fn(),
  sendContent: jest.fn(),
  startHeartbeat: jest.fn().mockReturnValue(null),
  stopHeartbeat: jest.fn(),
  sendAgentStatus: jest.fn(),
}));

/** bench-runner 整体 mock：图编排测试不真跑子进程 */
const mockRunBench = jest.fn();
const mockCheckPrereq = jest.fn();
const mockValidateAllocation = jest.fn().mockReturnValue([]);

jest.mock('./bench-runner.js', () => ({
  runBenchEvaluation: (...args: unknown[]) => mockRunBench(...args),
  checkBenchPrerequisites: () => mockCheckPrereq(),
  getQuestionPoolStats: jest.fn().mockReturnValue({
    total: 500,
    byType: { basic: 175, semantic: 150, multihop: 175 },
    path: 'D:\\ragatest\\questions.jsonl',
  }),
  validateAllocation: (plan: unknown) => mockValidateAllocation(plan),
  ERB_DATA_DIR_DEFAULT: 'D:\\ragatest',
}));

import { buildEvalOpsGraph } from './graph.js';
import { runEvalOpsAgent } from './runner.js';
import { EvalOpsError } from './errors.js';
import { MAX_EVAL_CASES } from './state.js';
import { clearAgents } from '../supervisor/agent-registry.js';
import { AIMessageChunk } from '@langchain/core/messages';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const sseMock = jest.requireMock('../sse-writer.js') as {
  sendAgentNode: jest.Mock;
  sendContent: jest.Mock;
};

/** 生成带真实落盘 gate-data 的 runBench mock 返回值（runner 节点会 readFileSync） */
function makeMockRunResult(): {
  expAnswersPath: string;
  baselineSubsetPath: string;
  gateDataPath: string;
  pairedCount: number;
  verdict: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'eval-ops-spec-'));
  const gateDataPath = join(dir, 'retrieval-gate-data.json');
  writeFileSync(
    gateDataPath,
    JSON.stringify({ pairing: { paired: 10 }, metrics: {}, verdict: { decision: 'reject' } }),
    'utf-8',
  );
  return {
    expAnswersPath: join(dir, 'answers-exp.jsonl'),
    baselineSubsetPath: join(dir, 'baseline-subset.jsonl'),
    gateDataPath,
    pairedCount: 10,
    verdict: 'reject',
  };
}

// ==================== 用例 ====================

describe('EvalOps 图', () => {
  beforeEach(() => {
    structuredOutputQueue.length = 0;
    reporterStreamText = '';
    mockRunBench.mockReset();
    mockCheckPrereq.mockReset();
    mockValidateAllocation.mockReset().mockReturnValue([]);
    for (const fn of Object.values(sseMock)) fn.mockClear?.();
  });

  it('全链路：环境就绪 → 选题 → 子进程执行 → 归因 → 流式报告 + 用量聚合', async () => {
    mockCheckPrereq.mockReturnValue({
      ready: true,
      missing: [],
      configSnapshot: { evalOpsAgentEnabled: true },
    });
    structuredOutputQueue.push(
      // case_selector：10 题（basic×5 semantic×5）
      { typeAllocation: { basic: 5, semantic: 5 }, totalCases: 10, reason: '常规回归' },
      // analyzer：1 项退化
      {
        verdictSummary: 'Recall@3 退化 3 个百分点',
        degradedMetrics: [{ name: 'Recall@3', delta: -0.03, baseline: 0.8, experiment: 0.77 }],
        patterns: ['退化集中在 semantic 题'],
        hypotheses: ['疑似 rerank 权重变更'],
        riskLevel: 'medium',
      },
    );
    reporterStreamText = '# 评测报告\nRecall@3 退化。';
    mockRunBench.mockResolvedValue(makeMockRunResult());

    const usageList: Array<{ inputTokens: number; outputTokens: number }> = [];
    const result = await runEvalOpsAgent({
      userRequest: '跑一轮回归评测',
      userId: 'default',
      onUsageComplete: (u) => usageList.push(u),
    });

    expect(String(result.content)).toContain('# 评测报告');
    // runBench 收到的 plan 已通过校验
    expect(mockRunBench).toHaveBeenCalledTimes(1);
    const benchCall = mockRunBench.mock.calls[0][0] as { plan: { totalCases: number } };
    expect(benchCall.plan.totalCases).toBe(10);
    // 用量：case_selector 100/50 + analyzer 100/50（reporter chunk 无 usage_metadata）
    expect(usageList.length).toBe(1);
    expect(usageList[0].inputTokens).toBe(200);
    expect(usageList[0].outputTokens).toBe(100);
    // SSE：5 个节点 start/end + reporter 流式 content
    expect(sseMock.sendAgentNode.mock.calls.length).toBeGreaterThanOrEqual(8);
  });

  it('环境不 ready：runner 短路，reporter 输出缺失说明（不抛错）', async () => {
    mockCheckPrereq.mockReturnValue({
      ready: false,
      missing: ['bench 题库目录不存在: D:\\ragatest'],
      configSnapshot: {},
    });

    const result = await runEvalOpsAgent({ userRequest: '跑评测', userId: 'default' });
    expect(String(result.content)).toContain('未能执行');
    expect(String(result.content)).toContain('bench 题库目录不存在');
    // 不应选题、不应执行、不应归因
    expect(structuredOutputQueue.length).toBe(0);
    expect(mockRunBench).not.toHaveBeenCalled();
  });

  it('费用护栏：LLM 贪多（totalCases=50）被截断到 20', async () => {
    mockCheckPrereq.mockReturnValue({ ready: true, missing: [], configSnapshot: {} });
    structuredOutputQueue.push(
      { typeAllocation: { basic: 30, semantic: 20 }, totalCases: 50, reason: '贪多' },
      {
        verdictSummary: 'ok',
        degradedMetrics: [],
        patterns: [],
        hypotheses: [],
        riskLevel: 'low',
      },
    );
    reporterStreamText = '报告';
    mockRunBench.mockResolvedValue(makeMockRunResult());

    await runEvalOpsAgent({ userRequest: '全量回归', userId: 'default' });
    const benchCall = mockRunBench.mock.calls[0][0] as {
      plan: { totalCases: number; typeAllocation: Record<string, number> };
    };
    // totalCases 与分配求和均被截断
    expect(benchCall.plan.totalCases).toBeLessThanOrEqual(MAX_EVAL_CASES);
    const allocSum = Object.values(benchCall.plan.typeAllocation).reduce((a, b) => a + b, 0);
    expect(allocSum).toBeLessThanOrEqual(MAX_EVAL_CASES);
  });

  it('选题幻觉题型 → EvalOpsError（validateAllocation 拦截）', async () => {
    mockCheckPrereq.mockReturnValue({ ready: true, missing: [], configSnapshot: {} });
    structuredOutputQueue.push({
      typeAllocation: { nonexistent_type: 10 },
      totalCases: 10,
      reason: '幻觉题型',
    });
    mockValidateAllocation.mockReturnValue(['题型 "nonexistent_type" 在题库中不存在']);

    await expect(
      runEvalOpsAgent({ userRequest: '跑评测', userId: 'default' }),
    ).rejects.toThrow(EvalOpsError);
    expect(mockRunBench).not.toHaveBeenCalled();
  });

  it('runner 子进程失败 → EvalOpsError（prompt.ts 回落 FC 主链路）', async () => {
    mockCheckPrereq.mockReturnValue({ ready: true, missing: [], configSnapshot: {} });
    structuredOutputQueue.push({
      typeAllocation: { basic: 10 },
      totalCases: 10,
      reason: '常规回归',
    });
    mockRunBench.mockRejectedValue(new Error('run-erb-eval(basic) 失败（exit=1）'));

    await expect(
      runEvalOpsAgent({ userRequest: '跑评测', userId: 'default' }),
    ).rejects.toThrow('回归评测执行失败');
  });
});

describe('EvalOps AgentCard 开关门控', () => {
  beforeEach(() => {
    jest.resetModules();
    clearAgents();
  });

  it('开关关闭（默认）→ eval-ops 不注册，Supervisor 枚举不含', () => {
    // card.ts 在 import 时读 config——resetModules 后重新 mock config 再 import
    jest.doMock('../config.js', () => ({
      config: { evalOpsAgentEnabled: false, researchAgentEnabled: false, supervisorEnabled: false },
    }));
    // resetModules 后必须用同一批新实例断言（旧 import 的 registry Map 已换代）
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { listAgentIds, getAgentCard } = require('../supervisor/agent-registry.js') as typeof import('../supervisor/agent-registry.js');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const card = require('./card.js') as { EVAL_OPS_AGENT_CARD: { id: string } };
    expect(card.EVAL_OPS_AGENT_CARD.id).toBe('eval-ops');
    expect(listAgentIds()).not.toContain('eval-ops');
    expect(getAgentCard('eval-ops')).toBeUndefined();
  });

  it('开关开启 → eval-ops 注册，Supervisor 枚举含', () => {
    jest.doMock('../config.js', () => ({
      config: { evalOpsAgentEnabled: true, researchAgentEnabled: false, supervisorEnabled: false },
    }));
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { listAgentIds, getAgentCard } = require('../supervisor/agent-registry.js') as typeof import('../supervisor/agent-registry.js');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('./card.js');
    expect(listAgentIds()).toContain('eval-ops');
    expect(getAgentCard('eval-ops')?.toolNames).toContain('query_evaluation_stats');
  });
});
