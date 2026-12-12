/**
 * fundamentals/supervisor/supervisor-graph.spec.ts
 *
 * Supervisor 图单测（验收标准②：注册/回落/白名单）。
 *
 * 测试策略：
 *   - mock model-provider：withStructuredOutput 返回可控的固定决策（不真调 LLM）
 *   - config.supervisorEnabled 直接赋值切换（config 非 frozen，仅测试内动态控制）
 *   - 真实跑 StateGraph（LangGraph 图内存执行，无外部依赖）
 *
 * 覆盖三层安全网：
 *   ① LLM 异常 → supervisor_decision_failed
 *   ② 决策未注册 id → agent_not_registered:<id>（验收标准②空 Agent 回落）
 *   ③ direct → supervisor_direct
 * 以及开关关闭时 runSupervisorRouting 返回 null（验收标准①：行为与现状一致）。
 */

import { clearAgents, getAgentCard, listAgentIds } from './agent-registry.js';

// ==================== Mock：LLM 与日志 ====================

/** 当前测试注入的 LLM 决策（null = 模拟 LLM 抛异常） */
let mockDecision: { next: string; instruction: string } | null = null;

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
    temperature: 0,
  }),
  createRateLimitedLLM: jest.fn().mockImplementation(() => ({
    withStructuredOutput: () => ({
      invoke: jest.fn(async () => {
        if (mockDecision === null) {
          throw new Error('mock LLM failure');
        }
        return mockDecision;
      }),
    }),
  })),
}));

import {
  buildSupervisorGraph,
  runSupervisorRouting,
} from './supervisor-graph.js';
import { DEFAULT_AGENT_CARDS, registerAgents } from './agent-registry.js';
import { config } from '../config.js';

describe('Supervisor 图（agent-registry + supervisor-graph）', () => {
  beforeEach(() => {
    // 每个用例重置：初始 5 卡注册表 + 决策默认可达 + 开关默认开
    clearAgents();
    registerAgents(DEFAULT_AGENT_CARDS);
    mockDecision = { next: 'search', instruction: '测试指令' };
    (config as { supervisorEnabled: boolean }).supervisorEnabled = true;
  });

  // ==================== agent-registry ====================

  describe('agent-registry 注册表', () => {
    it('初始注册 5 张卡，id 齐全', () => {
      const ids = listAgentIds();
      expect(ids).toEqual(
        expect.arrayContaining(['search', 'analysis', 'creative', 'document', 'general']),
      );
    });

    it('getAgentCard 返回卡片段（name/description/toolNames）', () => {
      const card = getAgentCard('search');
      expect(card).toBeDefined();
      expect(card!.name).toBe('信息检索专家');
      expect(card!.toolNames).toContain('search_knowledge_base');
    });

    it('清空注册表后 getAgentCard 返回 undefined（验收标准①前提）', () => {
      clearAgents();
      expect(getAgentCard('search')).toBeUndefined();
      expect(listAgentIds()).toEqual([]);
    });

    it('必填字段缺失时注册抛错', () => {
      expect(() =>
        registerAgents([{ id: '', name: 'x', description: 'y' }]),
      ).toThrow();
    });
  });

  // ==================== 图编排路由 ====================

  describe('runSupervisorRouting（真实 StateGraph 执行）', () => {
    it('开关关闭时返回 null（验收标准①：行为与现状逐字节一致）', async () => {
      (config as { supervisorEnabled: boolean }).supervisorEnabled = false;
      const result = await runSupervisorRouting({ userMessage: '你好' });
      expect(result).toBeNull();
    });

    it('决策已注册 Agent → llm_supervisor 路由，AgentConfig 转换正确', async () => {
      mockDecision = { next: 'analysis', instruction: '算一下' };
      const result = await runSupervisorRouting({ userMessage: '算一下 3.5 乘 2' });
      expect(result).not.toBeNull();
      expect(result!.matchedBy).toBe('llm_supervisor');
      expect(result!.agent.role).toBe('analysis');
      expect(result!.agent.name).toBe('数据分析师');
      // 白名单生效：calculate 在白名单内
      expect(result!.agent.toolWhitelist).toContain('calculate');
      expect(result!.instruction).toBe('算一下');
    });

    it('决策未注册 id → 回落 generalist（验收标准②：空 Agent 正确回落）', async () => {
      mockDecision = { next: 'ghost_agent', instruction: '不存在' };
      const result = await runSupervisorRouting({ userMessage: '任意消息' });
      expect(result!.matchedBy).toBe('supervisor_fallback');
      expect(result!.fallbackReason).toBe('agent_not_registered:ghost_agent');
      expect(result!.agent.role).toBe('general');
    });

    it("决策 'direct' → 回落 generalist + supervisor_direct", async () => {
      mockDecision = { next: 'direct', instruction: '打招呼' };
      const result = await runSupervisorRouting({ userMessage: '你好呀' });
      expect(result!.matchedBy).toBe('supervisor_fallback');
      expect(result!.fallbackReason).toBe('supervisor_direct');
      expect(result!.agent.role).toBe('general');
    });

    it('LLM 异常 → 回落 generalist + supervisor_decision_failed（安全网①）', async () => {
      mockDecision = null;
      const result = await runSupervisorRouting({ userMessage: '任意消息' });
      expect(result!.matchedBy).toBe('supervisor_fallback');
      expect(result!.fallbackReason).toBe('supervisor_decision_failed');
      expect(result!.agent.role).toBe('general');
    });

    it('空注册表下决策 direct → 仍返回合法回落路由', async () => {
      clearAgents();
      mockDecision = { next: 'direct', instruction: 'x' };
      const result = await runSupervisorRouting({ userMessage: '你好' });
      expect(result!.agent.role).toBe('general');
      expect(result!.matchedBy).toBe('supervisor_fallback');
    });

    it('图可重复构建（缓存单例）且 invoke 稳定', async () => {
      const g1 = buildSupervisorGraph();
      const g2 = buildSupervisorGraph();
      expect(g1).toBe(g2);
      const result = await runSupervisorRouting({ userMessage: '测试' });
      expect(result).not.toBeNull();
    });
  });
});
