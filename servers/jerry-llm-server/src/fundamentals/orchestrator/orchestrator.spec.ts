/**
 * orchestrator.spec.ts —— 多轮多 Agent 编排（P2）单测。
 *
 * 覆盖：
 *   - 纯函数：步骤截断、轮次终止条件
 *   - 图循环：首轮 2 步 → reflection 判不足 → 补跑 1 步 → 充分 → 汇总
 *   - 产物全部写 Blackboard（进程内降级），图状态只带控制信息
 *   - 开关关闭时 runOrchestrator 直接返回 null（零开销回落）
 */

// ==================== Mocks ====================

type StructuredResult = unknown;
interface Script {
  structured: StructuredResult[];
  invoke: string[];
  /** withStructuredOutput().invoke 的累计调用次数，用于断言 judge 是否被调用 */
  structuredCallCount: number;
}

const script: Script = { structured: [], invoke: [], structuredCallCount: 0 };

const mockLLM = {
  withStructuredOutput: () => ({
    invoke: async () => {
      script.structuredCallCount += 1;
      const parsed = script.structured.shift();
      return {
        raw: { usage_metadata: { input_tokens: 10, output_tokens: 5 } },
        parsed,
      };
    },
  }),
  invoke: async () => ({
    content: script.invoke.shift() ?? '',
    usage_metadata: { input_tokens: 20, output_tokens: 10 },
  }),
};

jest.mock('../logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../model-provider', () => ({
  getCurrentModelId: () => 'mock-model',
  buildModelConfig: () => ({ model: 'mock-model' }),
  createRateLimitedLLM: () => mockLLM,
}));

jest.mock('../sse-writer', () => ({
  sendAgentStatus: jest.fn(),
  sendAgentNode: jest.fn(),
  sendOrchestrationPlan: jest.fn(),
  sendContent: jest.fn(),
  startHeartbeat: jest.fn(() => null),
  stopHeartbeat: jest.fn(),
  sendContentReset: jest.fn(),
}));

import {
  buildOrchestratorGraph,
  planOrchestration,
  clampSteps,
  shouldContinueRound,
  detectDeliverableTypes,
  requiresMultiStep,
  MAX_PLAN_STEPS,
  MAX_NEXT_STEPS,
  MAX_TOTAL_STEPS,
  remainingStepBudget,
  ORCHESTRATOR_AGENTS,
  type OrchestratorStep,
} from './orchestrator-graph.js';
import { runOrchestrator } from './runner.js';
import { getBlackboardEntries } from '../blackboard.js';
import { sendOrchestrationPlan } from '../sse-writer.js';
import type { AgentNodeEvent } from '../sse-writer.js';
import { config } from '../config.js';

const STEPS: OrchestratorStep[] = [
  { agentId: 'general', instruction: '梳理问题背景与关键概念' },
  { agentId: 'research', instruction: '检索最新的行业数据' },
];

describe('多轮编排', () => {
  beforeEach(() => {
    script.structured = [];
    script.invoke = [];
    script.structuredCallCount = 0;
  });

  describe('纯函数', () => {
    it('clampSteps 截断超量步骤并过滤空指令', () => {
      const steps: OrchestratorStep[] = [
        { agentId: 'general', instruction: 'a' },
        { agentId: 'general', instruction: '   ' },
        ...Array.from({ length: MAX_PLAN_STEPS + 2 }, (_, i) => ({
          agentId: 'research' as const,
          instruction: `s${i}`,
        })),
      ];
      const result = clampSteps(steps);
      expect(result).toHaveLength(MAX_PLAN_STEPS);
      expect(result.every((s) => s.instruction.trim().length > 0)).toBe(true);
    });

    it('shouldContinueRound 在充分 / 无补跑 / 达上限时终止', () => {
      const base = {
        sufficient: false,
        nextStepCount: 1,
        round: 1,
        maxRounds: 3,
      };
      expect(shouldContinueRound(base)).toBe(true);
      expect(shouldContinueRound({ ...base, sufficient: true })).toBe(false);
      expect(shouldContinueRound({ ...base, nextStepCount: 0 })).toBe(false);
      expect(shouldContinueRound({ ...base, round: 3 })).toBe(false);
    });

    it('detectDeliverableTypes 识别对比+建议+步骤的多交付物问题', () => {
      const question =
        '请对比「单 Agent FC」和「多 Agent 编排」两种架构在成本、延迟、可维护性上的差异，' +
        '并结合我们项目（个人开发、已上线、知识库+工具调用）给出选型建议和分阶段落地步骤。';
      const types = detectDeliverableTypes(question);
      expect(types).toEqual(
        expect.arrayContaining(['compare', 'recommendation', 'plan']),
      );
      expect(requiresMultiStep(question)).toBe(true);
    });

    it('单一交付物 / 闲聊不触发多步约束（避免误伤普通问题）', () => {
      expect(requiresMultiStep('什么是 RAG？')).toBe(false);
      expect(requiresMultiStep('你好')).toBe(false);
      expect(requiresMultiStep('把这句话翻译成英文：今天天气不错')).toBe(false);
      expect(requiresMultiStep('解释这段代码')).toBe(false);
    });

    it('remainingStepBudget 按全局预算扣减已执行步数，防止多轮反思膨胀', () => {
      // 预算 = 首轮上限 + 一轮补跑上限
      expect(MAX_TOTAL_STEPS).toBe(MAX_PLAN_STEPS + MAX_NEXT_STEPS);
      expect(remainingStepBudget(0)).toBe(MAX_TOTAL_STEPS);
      expect(remainingStepBudget(MAX_PLAN_STEPS)).toBe(MAX_NEXT_STEPS);
      expect(remainingStepBudget(MAX_TOTAL_STEPS)).toBe(0);
      // 超上限 / 非法值归零，不产生负数预算
      expect(remainingStepBudget(MAX_TOTAL_STEPS + 3)).toBe(0);
      expect(remainingStepBudget(Number.NaN)).toBe(0);
    });

    it('能力表覆盖全部可编排 Agent（标签/超时/产物类型齐备）', () => {
      const entries = Object.entries(ORCHESTRATOR_AGENTS);
      expect(entries.map(([id]) => id).sort()).toEqual(
        ['analysis', 'creative', 'document', 'general', 'research'].sort(),
      );
      for (const [id, cap] of entries) {
        expect(cap.label.length).toBeGreaterThan(0);
        expect(cap.timeoutMs).toBeGreaterThan(0);
        expect(['finding', 'artifact']).toContain(cap.artifactKind);
        if (id === 'research') {
          // research 走专属执行器（外部检索），不使用纯 LLM 人格
          expect(cap.persona).toBeNull();
        } else {
          expect((cap.persona ?? '').length).toBeGreaterThan(0);
        }
      }
    });
  });

  describe('图循环', () => {
    it('两轮执行：不足则补跑，充分后汇总，产物写入 Blackboard', async () => {
      // reflection 第 1 次：判不足，补跑 1 步 general；第 2 次：判充分
      script.structured = [
        {
          sufficient: false,
          summary: '还缺社区反馈',
          gaps: ['缺少用户评价'],
          nextSteps: [
            { agentId: 'general', instruction: '归纳用户评价的关键结论' },
          ],
        },
        { sufficient: true, summary: '材料足够', gaps: [], nextSteps: [] },
      ];
      // general 第 1 轮、general 第 2 轮、synthesizer（research 走 invokeResearch，不占用 invoke）
      script.invoke = ['背景结论', '评价结论', '# 最终汇总答案'];

      let researchCalls = 0;
      const graph = buildOrchestratorGraph({
        runId: 'orch-test-1',
        maxRounds: 3,
        invokeResearch: async () => {
          researchCalls++;
          return '(research report)';
        },
      });

      const result = (await graph.invoke({
        question: '请分析这个市场的机会与风险',
        history: [],
        plan: STEPS,
        round: 1,
      })) as { finalAnswer: string };

      expect(result.finalAnswer).toBe('# 最终汇总答案');
      expect(researchCalls).toBe(1);

      const entries = await getBlackboardEntries('orch-test-1');
      expect(entries).toHaveLength(3);
      expect(entries.map((e) => e.agentId)).toEqual([
        'general',
        'research',
        'general',
      ]);
      expect(entries.map((e) => e.kind)).toEqual([
        'finding',
        'artifact',
        'finding',
      ]);
      expect(entries.map((e) => e.round)).toEqual([1, 1, 2]);
    });

    it('达到轮次上限时即使 reflection 判不足也强制汇总', async () => {
      script.structured = [
        {
          sufficient: false,
          summary: '仍有缺口',
          gaps: ['缺口 A'],
          nextSteps: [{ agentId: 'general', instruction: '再试一次' }],
        },
      ];
      script.invoke = ['首轮结论', '# 强制汇总'];

      const graph = buildOrchestratorGraph({
        runId: 'orch-test-2',
        maxRounds: 1,
        invokeResearch: async () => '(research report)',
      });

      const result = (await graph.invoke({
        question: '复杂问题',
        history: [],
        plan: STEPS,
        round: 1,
      })) as { finalAnswer: string };

      expect(result.finalAnswer).toBe('# 强制汇总');
      // 只执行了首轮 2 步，没有进入第 2 轮
      const entries = await getBlackboardEntries('orch-test-2');
      expect(entries).toHaveLength(2);
      expect(entries.every((e) => e.round === 1)).toBe(true);
    });
  });

  describe('编排可视化事件', () => {
    it('runOrchestrator 进入图前发送 1 次 orchestration_plan，stepId 为 s1..sN', async () => {
      jest.clearAllMocks();
      // config 导出为 as const（类型只读），测试里临时放开开关验证编排路径，结束后还原
      const mutableConfig = config as unknown as {
        multiAgentOrchestratorEnabled: boolean;
      };
      const originalEnabled = mutableConfig.multiAgentOrchestratorEnabled;
      mutableConfig.multiAgentOrchestratorEnabled = true;
      try {
        script.structured = [
          { reasoning: '需要拆分', steps: STEPS },
          { sufficient: true, summary: '材料足够', gaps: [], nextSteps: [] },
        ];
        script.invoke = ['背景结论', '# 汇总答案'];

        // headless：不传 res，sendOrchestrationPlan / sendAgentNode 内部 no-op，不应抛错
        const result = await runOrchestrator({
          question: '请分析这个市场的机会与风险',
          invokeResearch: async () => '(research report)',
        });

        expect(result).not.toBeNull();
        expect(sendOrchestrationPlan).toHaveBeenCalledTimes(1);
        const event = (sendOrchestrationPlan as jest.Mock).mock.calls[0][1] as {
          steps: Array<{ stepId: string; agentId: string }>;
        };
        expect(event.steps).toHaveLength(STEPS.length);
        expect(event.steps.map((s) => s.stepId)).toEqual(['s1', 's2']);
        expect(event.steps.map((s) => s.agentId)).toEqual([
          'general',
          'research',
        ]);
      } finally {
        mutableConfig.multiAgentOrchestratorEnabled = originalEnabled;
      }
    });

    it('图中每步发出 start+end 事件，reflection 与 synthesizer 各有 start+end', async () => {
      script.structured = [
        {
          sufficient: false,
          summary: '还缺社区反馈',
          gaps: ['缺少用户评价'],
          nextSteps: [
            { agentId: 'general', instruction: '归纳用户评价的关键结论' },
          ],
        },
        { sufficient: true, summary: '材料足够', gaps: [], nextSteps: [] },
      ];
      script.invoke = ['背景结论', '评价结论', '# 最终汇总答案'];

      const events: AgentNodeEvent[] = [];
      const graph = buildOrchestratorGraph({
        runId: 'orch-node-1',
        maxRounds: 3,
        invokeResearch: async () => '(research report)',
        emitNode: (event) => events.push(event),
      });

      await graph.invoke({
        question: '请分析这个市场的机会与风险',
        history: [],
        plan: STEPS,
        round: 1,
      });

      // 首轮 2 步 + 第 2 轮补跑 1 步，每步各 start+end
      const stepEvents = events.filter((e) => e.kind === 'step');
      expect(stepEvents).toHaveLength(6);
      expect(stepEvents.filter((e) => e.phase === 'start')).toHaveLength(3);
      expect(stepEvents.every((e) => e.runId === 'orch-node-1')).toBe(true);
      // stepId 为稳定计划标识，轮次由 round 字段区分：首轮 s1/s2，第 2 轮补跑仍为 s1
      expect(
        stepEvents.filter((e) => e.phase === 'start').map((e) => e.stepId),
      ).toEqual(['s1', 's2', 's1']);
      expect(
        stepEvents.filter((e) => e.phase === 'start').map((e) => e.round),
      ).toEqual([1, 1, 2]);

      // reflection 两轮，各 start+end
      const reflectionEvents = events.filter((e) => e.kind === 'reflection');
      expect(reflectionEvents.map((e) => e.phase)).toEqual([
        'start',
        'end',
        'start',
        'end',
      ]);
      expect(reflectionEvents[0].stepId).toBe('reflection');
      expect(reflectionEvents.map((e) => e.round)).toEqual([1, 1, 2, 2]);

      // synthesizer 一次 start+end
      const synthesizerEvents = events.filter((e) => e.kind === 'synthesizer');
      expect(synthesizerEvents.map((e) => e.phase)).toEqual(['start', 'end']);
      expect(synthesizerEvents[0].stepId).toBe('synthesizer');
    });
  });

  describe('预规划与开关', () => {
    it('planOrchestration 产出计划并截断超量步骤', async () => {
      script.structured = [
        {
          reasoning: '需要拆分',
          steps: Array.from({ length: MAX_PLAN_STEPS + 3 }, (_, i) => ({
            agentId: i % 2 === 0 ? 'general' : 'research',
            instruction: `步骤 ${i}`,
          })),
        },
      ];
      const usage: Array<number> = [];
      const steps = await planOrchestration(
        {
          runId: 'orch-plan',
          maxRounds: 3,
          accumulateUsage: (u) => usage.push(u?.input_tokens ?? 0),
        },
        '问题',
        [],
      );
      expect(steps).toHaveLength(MAX_PLAN_STEPS);
      expect(usage).toEqual([10]);
    });

    it('开关关闭时 runOrchestrator 返回 null（默认 false）', async () => {
      const result = await runOrchestrator({ question: '任意问题' });
      expect(result).toBeNull();
      // 未进入规划：没有任何 LLM 调用
      expect(script.structured).toHaveLength(0);
    });
  });

  describe('计划覆盖校验（LLM-as-judge）', () => {
    // 含"对比差异 + 选型建议"两类交付物，会触发关键词门与覆盖校验
    const MULTI_QUESTION =
      '请对比单 Agent 与多 Agent 编排在成本、延迟上的差异，并给出选型建议';

    const PLAN_2: OrchestratorStep[] = [
      { agentId: 'general', instruction: '对比两种架构的成本与延迟差异' },
      { agentId: 'general', instruction: '给出选型建议' },
    ];

    it('多交付物问题、首次 2 步、judge 判覆盖：返回 2 步且只调用 1 次 judge', async () => {
      script.structured = [
        { reasoning: '需要对比与建议', steps: PLAN_2 },
        { covered: true, missing: [], reason: '对比与建议均已覆盖' },
      ];

      const steps = await planOrchestration(
        { runId: 'orch-cov-1', maxRounds: 3 },
        MULTI_QUESTION,
        [],
      );

      expect(steps).toHaveLength(2);
      // planner 1 次 + judge 1 次
      expect(script.structuredCallCount).toBe(2);
    });

    it('首次 1 步触发关键词重规划，judge 判缺失后补全重规划并通过', async () => {
      script.structured = [
        // planner 首次：压成 1 步，触发关键词门强制重规划
        {
          reasoning: '',
          steps: [{ agentId: 'general', instruction: '一并回答对比与建议' }],
        },
        // 关键词门重规划：回到 2 步
        { reasoning: '', steps: PLAN_2 },
        // judge 第一次：判缺失
        { covered: false, missing: ['选型建议'], reason: '缺少独立建议步骤' },
        // 覆盖补全重规划：2 步
        { reasoning: '', steps: PLAN_2 },
        // judge 第二次：覆盖通过
        { covered: true, missing: [], reason: '已覆盖' },
      ];

      const steps = await planOrchestration(
        { runId: 'orch-cov-2', maxRounds: 3 },
        MULTI_QUESTION,
        [],
      );

      expect(steps.length).toBeGreaterThanOrEqual(2);
      // planner + 关键词重规划 + judge + 覆盖重规划 + judge
      expect(script.structuredCallCount).toBe(5);
    });

    it('judge 连续两次判定未覆盖：返回空计划（降级回落）', async () => {
      script.structured = [
        { reasoning: '', steps: PLAN_2 },
        { covered: false, missing: ['选型建议'], reason: '缺少独立建议步骤' },
        { reasoning: '', steps: PLAN_2 },
        { covered: false, missing: ['选型建议'], reason: '仍缺少建议步骤' },
      ];

      const steps = await planOrchestration(
        { runId: 'orch-cov-3', maxRounds: 3 },
        MULTI_QUESTION,
        [],
      );

      expect(steps).toEqual([]);
      expect(script.structuredCallCount).toBe(4);
    });

    it('单一交付物问题不调用 judge（零额外 LLM 调用）', async () => {
      script.structured = [
        {
          reasoning: '',
          steps: [{ agentId: 'general', instruction: '解释 RAG 定义' }],
        },
      ];

      const steps = await planOrchestration(
        { runId: 'orch-cov-4', maxRounds: 3 },
        '什么是 RAG？',
        [],
      );

      expect(steps).toHaveLength(1);
      // 只有 planner 一次调用，judge 未被触发
      expect(script.structuredCallCount).toBe(1);
    });
  });
});
