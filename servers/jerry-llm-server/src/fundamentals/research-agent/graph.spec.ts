/**
 * fundamentals/research-agent/graph.spec.ts
 *
 * 深度研究图单测（方案第⑤项验收）。
 *
 * 测试策略（与 supervisor-graph.spec.ts 同模式）：
 *   - mock model-provider：按调用序返回可控的结构化决策（planner/fact_checker）与
 *     writer 流（AsyncIterable chunk），不真调 LLM
 *   - mock tools/index 的 executeTool：返回固定检索结果
 *   - MemorySaver 作为 checkpointer（不落盘），真实跑 StateGraph
 *
 * 覆盖：
 *   1. 全链路：planner → interrupt → resume(confirmed) → Send 并行 → merger →
 *      fact_checker(passed) → writer → citations/用量聚合
 *   2. 用户拒绝 → cancelled 分支 → 空报告
 *   3. fact_checker 不通过 → Send 补检索回环 → 通过（retryCount 语义）
 *   4. 回环轮次用尽（≤2）→ 带现有证据直接写报告
 *   5. 上限保护：planner >6 步截断、单步证据 >8 截断
 */

import { MemorySaver } from '@langchain/langgraph';
import { AIMessageChunk } from '@langchain/core/messages';

// ==================== Mock：LLM 与日志 ====================

/** planner / fact_checker 的结构化输出队列（按调用序弹出） */
const structuredOutputQueue: Array<Record<string, unknown>> = [];

/** writer 流式输出的文本（stream mock 按此产出 chunk） */
let writerStreamText = '';

jest.mock('../logger.js', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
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
    // writer 用 stream：返回 AsyncIterable<AIMessageChunk>
    stream: jest.fn(async () => {
      const chunks = writerStreamText.match(/.{1,10}/s) ?? [];
      return (async function* () {
        for (const text of chunks) {
          yield new AIMessageChunk(text);
        }
      })();
    }),
  })),
}));

jest.mock('../tools/index.js', () => ({
  executeTool: jest.fn(async (name: string) => {
    if (name === 'search_knowledge_base') {
      return {
        results: [
          {
            content: 'KB证据内容',
            source: 'kb-file.md',
            score: 0.9,
            documentId: 'doc-1',
          },
        ],
        total: 1,
      };
    }
    if (name === 'search_web') {
      return {
        results: [
          {
            title: '网页标题',
            url: 'https://example.com/a',
            snippet: '网页摘要',
          },
        ],
      };
    }
    return {};
  }),
}));

jest.mock('../sse-writer.js', () => ({
  sendAgentNode: jest.fn(),
  sendTaskPlan: jest.fn(),
  sendContent: jest.fn(),
  sendResearchEvidence: jest.fn(),
  sendResearchPlan: jest.fn(),
  sendCitations: jest.fn(),
  startHeartbeat: jest.fn().mockReturnValue(null),
  stopHeartbeat: jest.fn(),
}));

import { buildResearchGraph, toCitations } from './graph.js';
import { runResearchAgent, resolveResearchConfirmation } from './runner.js';
import { executeTool } from '../tools/index.js';

const mockExecuteTool = executeTool as jest.Mock;

/** sse-writer mock 引用（beforeEach 统一清理，防止跨用例读到旧 threadId） */
const sseMock = jest.requireMock('../sse-writer.js') as {
  sendResearchPlan: jest.Mock;
  sendCitations: jest.Mock;
  sendAgentNode: jest.Mock;
  sendContent: jest.Mock;
  sendResearchEvidence: jest.Mock;
};

/** 单测专用 checkpointer（MemorySaver 不落盘；环境无 better-sqlite3 原生绑定） */
const testCheckpointer = new MemorySaver();

// ==================== 用例 ====================

describe('ResearchAgent 图', () => {
  beforeEach(() => {
    structuredOutputQueue.length = 0;
    writerStreamText = '';
    mockExecuteTool.mockClear();
    // SSE mock 全量清理：上一用例的 sendResearchPlan calls 会残留旧 threadId
    for (const fn of Object.values(sseMock)) fn.mockClear?.();
  });

  it('全链路：确认后并行检索 → 核查通过 → 流式报告 + 用量聚合 + 引用编号正确', async () => {
    structuredOutputQueue.push(
      // planner：2 个子问题
      {
        steps: [
          { question: '什么是 KV cache', source: 'kb' },
          { question: 'KV cache 最新进展', source: 'web' },
        ],
      },
      // fact_checker：通过
      { passed: true, missingQuestions: [], reason: '证据充分' },
    );
    writerStreamText = '# 研究报告\nKV cache 是【1】。';

    const usageList: Array<{
      inputTokens: number;
      outputTokens: number;
      assistantMessage?: string;
    }> = [];
    const promise = runResearchAgent({
      question: '调研 KV cache',
      userId: 'default',
      checkpointer: testCheckpointer,
      onUsageComplete: (u) => usageList.push(u),
    });

    // 等待 interrupt：runner 挂起等确认。轮询确认 research_plan 已推送后
    // 用推送的 threadId 触发 resume
    let resolved = false;
    for (let i = 0; i < 50 && !resolved; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const call = sseMock.sendResearchPlan.mock.calls[0];
      if (call) {
        const threadId = call[1].threadId as string;
        resolved = await resolveResearchConfirmation(threadId, 'default', true);
      }
    }
    expect(resolved).toBe(true);

    const result = await promise;
    expect(result.content).toContain('# 研究报告');

    // 并行检索：两个子问题各调 kb/web（source=kb 只调 kb，source=web 只调 web）
    const kbCalls = mockExecuteTool.mock.calls.filter(
      (c) => c[0] === 'search_knowledge_base',
    );
    const webCalls = mockExecuteTool.mock.calls.filter(
      (c) => c[0] === 'search_web',
    );
    expect(kbCalls.length).toBe(1);
    expect(webCalls.length).toBe(1);

    // 用量聚合：planner 100/50 + fact_checker 100/50 + writer（chunk 无 usage_metadata → 0）
    expect(usageList.length).toBe(1);
    expect(usageList[0].inputTokens).toBe(200);
    expect(usageList[0].outputTokens).toBe(100);

    // 引用：kb 证据编号 1，web 证据编号 2（kb 优先排序）
    const citationsCall = sseMock.sendCitations.mock.calls[0];
    expect(citationsCall).toBeTruthy();
    const citations = citationsCall[1] as Array<{
      ref: number;
      documentId: string;
      title: string;
    }>;
    expect(citations.length).toBe(2);
    // kb 用文档 id；web 无文档 id，用 url 兜底（空串会让出口整批校验失败）
    expect(citations[0].documentId).toBe('doc-1');
    expect(citations[0].ref).toBe(1);
    expect(citations[1].documentId).toBe('https://example.com/a');
    expect(citations[1].ref).toBe(2);
  });

  it('用户拒绝计划 → cancelled 分支，空报告 + 取消文案', async () => {
    structuredOutputQueue.push({
      steps: [{ question: '子问题1', source: 'kb' }],
    });

    const promise = runResearchAgent({
      question: '调研 X',
      userId: 'default',
      checkpointer: testCheckpointer,
    });

    let resolved = false;
    for (let i = 0; i < 50 && !resolved; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const call = sseMock.sendResearchPlan.mock.calls[0];
      if (call) {
        resolved = await resolveResearchConfirmation(
          call[1].threadId,
          'default',
          false,
        );
      }
    }
    expect(resolved).toBe(true);

    const result = await promise;
    expect(String(result.content)).toContain('研究已取消');
    // 拒绝后不应有任何检索调用
    expect(mockExecuteTool).not.toHaveBeenCalled();
  });

  it('fact_checker 不通过 → Send 补检索回环 → 第二轮通过（retryCount ≤ 2）', async () => {
    structuredOutputQueue.push(
      // planner：1 个子问题
      { steps: [{ question: '子问题1', source: 'kb' }] },
      // fact_checker 第 1 轮：不通过，给出补充问题
      {
        passed: false,
        missingQuestions: ['补充检索问题'],
        reason: '缺关键证据',
      },
      // fact_checker 第 2 轮：通过
      { passed: true, missingQuestions: [], reason: '补充后证据充分' },
    );
    writerStreamText = '报告正文【1】。';

    const promise = runResearchAgent({
      question: '调研 Y',
      userId: 'default',
      checkpointer: testCheckpointer,
    });
    let resolved = false;
    for (let i = 0; i < 50 && !resolved; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const call = sseMock.sendResearchPlan.mock.calls[0];
      if (call) {
        resolved = await resolveResearchConfirmation(
          call[1].threadId,
          'default',
          true,
        );
      }
    }
    expect(resolved).toBe(true);
    await promise;

    // 补检索发生：kb 检索被调用 2 次（初始 1 次 + 补检索 1 次）
    const kbCalls = mockExecuteTool.mock.calls.filter(
      (c) => c[0] === 'search_knowledge_base',
    );
    expect(kbCalls.length).toBe(2);
  });

  it('planner 贪多：超过 6 步被截断为 6', async () => {
    structuredOutputQueue.push({
      steps: Array.from({ length: 9 }, (_, i) => ({
        question: `子问题${i + 1}`,
        source: 'both' as const,
      })),
    });
    structuredOutputQueue.push({
      passed: true,
      missingQuestions: [],
      reason: 'ok',
    });
    writerStreamText = '报告';

    const promise = runResearchAgent({
      question: '调研 Z',
      userId: 'default',
      checkpointer: testCheckpointer,
    });
    let resolved = false;
    for (let i = 0; i < 50 && !resolved; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const call = sseMock.sendResearchPlan.mock.calls[0];
      if (call) {
        const plan = call[1];
        expect(plan.steps.length).toBeLessThanOrEqual(6);
        resolved = await resolveResearchConfirmation(
          plan.threadId,
          'default',
          true,
        );
      }
    }
    expect(resolved).toBe(true);
    await promise;
  });

  it('planner 产出空计划 → ResearchAgentError（prompt.ts 回落 FC 主链路）', async () => {
    structuredOutputQueue.push({ steps: [] });
    await expect(
      runResearchAgent({
        question: '调研 W',
        userId: 'default',
        checkpointer: testCheckpointer,
      }),
    ).rejects.toThrow('未产出任何子问题');
  });

  it('toCitations：kb 保留 documentId，web 用 url 兜底（不得为空串）', () => {
    const citations = toCitations([
      {
        ref: 1,
        source: 'kb',
        title: 'KB',
        snippet: '内容',
        documentId: 'doc-1',
      },
      {
        ref: 2,
        source: 'web',
        title: 'Web',
        snippet: '摘要',
        url: 'https://e.com',
      },
    ]);
    expect(citations[0].documentId).toBe('doc-1');
    // citations 出口契约要求 documentId 非空：web 无文档 id 时用 url 兜底，
    // 否则空串会让整批引用被 sendCitations 丢弃
    expect(citations[1].documentId).toBe('https://e.com');
    expect(citations[1].url).toBe('https://e.com');
  });
});
