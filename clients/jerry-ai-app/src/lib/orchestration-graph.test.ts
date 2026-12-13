import { describe, it, expect } from 'vitest';
import {
  buildOrchestrationGraph,
  type OrchestrationGraphNodeData,
} from './orchestration-graph';
import type { AgentNodeEvent, OrchestrationPlanEvent } from './sse-parser';

const plan: OrchestrationPlanEvent = {
  runId: 'orch_test',
  maxRounds: 3,
  steps: [
    {
      stepId: 's1',
      agentId: 'general',
      agentName: '通用助手',
      instruction: '回答用户问题',
    },
    {
      stepId: 's2',
      agentId: 'research',
      agentName: '研究助手',
      instruction: '补充资料',
    },
  ],
};

function findData(
  nodes: ReturnType<typeof buildOrchestrationGraph>['nodes'],
  id: string,
): OrchestrationGraphNodeData | undefined {
  return nodes.find((node) => node.id === id)?.data;
}

describe('buildOrchestrationGraph', () => {
  it('2 步计划 + 仅 s1 完成 → planner/s1 done，其余 pending，边数正确', () => {
    // 新契约：stepId 为稳定 s1，轮次由 round 字段承载
    const events: AgentNodeEvent[] = [
      {
        phase: 'start',
        node: 's1',
        label: '通用助手',
        stepId: 's1',
        round: 1,
      },
      {
        phase: 'end',
        node: 's1',
        label: '通用助手',
        stepId: 's1',
        round: 1,
        ok: true,
      },
    ];

    const { nodes, edges } = buildOrchestrationGraph(plan, events, 'running');

    expect(nodes.map((node) => node.id)).toEqual([
      'planner',
      's1-r1',
      's2-r1',
      'reflection-r1',
      'synthesizer',
    ]);
    expect(findData(nodes, 'planner')?.status).toBe('done');
    expect(findData(nodes, 's1-r1')?.status).toBe('done');
    expect(findData(nodes, 's2-r1')?.status).toBe('pending');
    expect(findData(nodes, 'reflection-r1')?.status).toBe('pending');
    expect(findData(nodes, 'synthesizer')?.status).toBe('pending');

    expect(edges).toHaveLength(4);
    expect(edges.map((edge) => [edge.source, edge.target])).toEqual([
      ['planner', 's1-r1'],
      ['s1-r1', 's2-r1'],
      ['s2-r1', 'reflection-r1'],
      ['reflection-r1', 'synthesizer'],
    ]);
  });

  it('流成功结束（无节点事件）→ 全部 done', () => {
    const { nodes } = buildOrchestrationGraph(plan, [], 'done');

    expect(nodes.every((node) => node.data.status === 'done')).toBe(true);
  });

  it('流失败且 s1 已 start 未 end → s1 failed，未开始节点 pending', () => {
    const events: AgentNodeEvent[] = [
      {
        phase: 'start',
        node: 's1',
        label: '通用助手',
        stepId: 's1',
        round: 1,
      },
    ];

    const { nodes } = buildOrchestrationGraph(plan, events, 'failed');

    expect(findData(nodes, 'planner')?.status).toBe('done');
    expect(findData(nodes, 's1-r1')?.status).toBe('failed');
    expect(findData(nodes, 's2-r1')?.status).toBe('pending');
    expect(findData(nodes, 'reflection-r1')?.status).toBe('pending');
    expect(findData(nodes, 'synthesizer')?.status).toBe('pending');
  });

  it('节点 end 携带 ok=false（Agent 熔断）→ 该节点 failed', () => {
    const events: AgentNodeEvent[] = [
      {
        phase: 'start',
        node: 's1',
        label: '通用助手',
        stepId: 's1',
        round: 1,
      },
      {
        phase: 'end',
        node: 's1',
        label: '通用助手',
        stepId: 's1',
        round: 1,
        ok: false,
        detail: '失败：模型超时',
      },
    ];

    const { nodes } = buildOrchestrationGraph(plan, events, 'running');

    const stepData = findData(nodes, 's1-r1');
    expect(stepData?.status).toBe('failed');
    expect(stepData?.detail).toBe('失败：模型超时');
  });

  it('多轮：同一步骤 s1 在 round 2 重新执行 → 两个轮次节点都存在', () => {
    const events: AgentNodeEvent[] = [
      {
        phase: 'start',
        node: 's1',
        label: '通用助手',
        stepId: 's1',
        round: 1,
      },
      {
        phase: 'end',
        node: 's1',
        label: '通用助手',
        stepId: 's1',
        round: 1,
        ok: true,
      },
      {
        phase: 'start',
        node: 's1',
        label: '通用助手',
        stepId: 's1',
        round: 2,
      },
      {
        phase: 'end',
        node: 's1',
        label: '通用助手',
        stepId: 's1',
        round: 2,
        ok: true,
      },
    ];

    const { nodes } = buildOrchestrationGraph(plan, events, 'running');

    // 第 1 轮保持完整计划骨架
    expect(findData(nodes, 's1-r1')?.status).toBe('done');
    expect(findData(nodes, 's2-r1')?.status).toBe('pending');
    // 第 2 轮节点独立存在，不再覆盖第 1 轮
    const round2 = findData(nodes, 's1-r2');
    expect(round2?.subLabel).toBe('第 2 轮');
    expect(round2?.round).toBe(2);
    expect(round2?.status).toBe('done');
    // 反思节点同样按轮次拆分（stepId 固定为 reflection，由 round 区分）
    expect(findData(nodes, 'reflection-r2')?.round).toBe(2);
  });

  it('反思新增的计划外步骤（s3, round 2）也应出现在第 2 轮', () => {
    const events: AgentNodeEvent[] = [
      {
        phase: 'start',
        node: 's3',
        label: '通用助手',
        stepId: 's3',
        round: 2,
        agentId: 'general',
        detail: '补充对比维度',
      },
      {
        phase: 'end',
        node: 's3',
        label: '通用助手',
        stepId: 's3',
        round: 2,
        agentId: 'general',
        ok: true,
      },
    ];

    const { nodes } = buildOrchestrationGraph(plan, events, 'running');

    expect(findData(nodes, 's3-r2')?.status).toBe('done');
    expect(findData(nodes, 's3-r2')?.instruction).toBe('补充对比维度');
  });

  it('任务图计划（kind=task_graph）不补反思/固定汇总节点，汇总来自计划本身', () => {
    const taskGraphPlan: OrchestrationPlanEvent = {
      runId: 'tg_1',
      kind: 'task_graph',
      maxRounds: 1,
      steps: [
        {
          stepId: 's1',
          agentId: 'retrieve.mixed',
          agentName: '检索：AI 应用平台建设',
          instruction: '检索：AI 应用平台建设',
        },
        {
          stepId: 's2',
          agentId: 'llm.reason',
          agentName: '对比分析',
          instruction: '对比分析',
        },
        {
          stepId: 'synthesizer',
          agentId: 'llm.synthesize',
          agentName: '汇总',
          instruction: '汇总',
        },
      ],
    };
    const events: AgentNodeEvent[] = [
      {
        phase: 'start',
        node: 's1',
        label: '检索：AI 应用平台建设',
        stepId: 's1',
        kind: 'step',
        round: 1,
      },
      {
        phase: 'end',
        node: 's1',
        label: '检索：AI 应用平台建设',
        stepId: 's1',
        kind: 'step',
        round: 1,
        ok: true,
      },
      {
        phase: 'start',
        node: 'synthesizer',
        label: '汇总',
        stepId: 'synthesizer',
        kind: 'synthesizer',
        round: 1,
      },
      {
        phase: 'end',
        node: 'synthesizer',
        label: '汇总',
        stepId: 'synthesizer',
        kind: 'synthesizer',
        round: 1,
        ok: true,
      },
    ];

    const { nodes } = buildOrchestrationGraph(taskGraphPlan, events, 'running');

    expect(nodes.map((node) => node.id)).toEqual([
      'planner',
      's1-r1',
      's2-r1',
      'synthesizer-r1',
    ]);
    expect(nodes.some((node) => node.data.kind === 'reflection')).toBe(false);
    expect(findData(nodes, 'planner')?.label).toBe('任务计划');
    // 任务图没有轮次概念，步骤不再标注"第 N 轮"
    expect(findData(nodes, 's1-r1')?.subLabel).toBeUndefined();
    expect(findData(nodes, 'synthesizer-r1')?.status).toBe('done');
  });

  it('子图节点事件不带 kind/stepId 时，也能按 node 名绑定进度', () => {
    const frameplan: OrchestrationPlanEvent = {
      runId: 'tg_2',
      kind: 'task_graph',
      maxRounds: 1,
      steps: [
        {
          stepId: 'searcher',
          agentId: 'retrieve.web',
          agentName: '检索资料',
          instruction: '检索资料',
        },
        {
          stepId: 'merger',
          agentId: 'llm.reason',
          agentName: '合并资料',
          instruction: '合并资料',
        },
      ],
    };
    // 长任务子图的 agent_node 只带 node/label，没有 kind/stepId
    const events: AgentNodeEvent[] = [
      { phase: 'start', node: 'searcher', label: '检索资料' },
      { phase: 'end', node: 'searcher', label: '检索资料', ok: true },
      { phase: 'start', node: 'merger', label: '合并资料' },
    ];

    const { nodes } = buildOrchestrationGraph(frameplan, events, 'running');

    expect(nodes.map((node) => node.id)).toEqual([
      'planner',
      'searcher-r1',
      'merger-r1',
    ]);
    expect(findData(nodes, 'searcher-r1')?.status).toBe('done');
    expect(findData(nodes, 'merger-r1')?.status).toBe('running');
  });
});
