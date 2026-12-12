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
});
