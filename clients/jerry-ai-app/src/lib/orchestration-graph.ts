/**
 * 多轮编排 DAG 适配器（纯函数，便于单测）
 *
 * 把后端 orchestration_plan + 原始 agent_node 事件流转换成 React Flow 的
 * nodes/edges 数据。这里只做数据变换，不涉及任何渲染逻辑。
 *
 * 布局：规划(planner) → 第 1 轮各 step → 反思 → 第 2 轮各 step → 反思 → … → 汇总(synthesizer)。
 * 后端事件的 stepId 是稳定计划标识（s1/s2…），轮次由 round 字段承载；
 * 前端按 (stepId, round) 组合生成节点 id（形如 `s1-r2`），因此多轮执行轨迹完整可见。
 *
 * 两种计划形态（plan.kind）：
 *   - orchestrator（旧多轮编排）：有计划外的"反思"节点和固定的"汇总"节点，按轮次展开；
 *   - task_graph（统一任务图 / 长任务子图）：节点就是计划里的真实流水线
 *     （含任务图自己的汇总节点，子图则没有汇总节点），不额外补反思/汇总节点。
 */

import type { Edge, Node } from '@xyflow/react';
import type { AgentNodeEvent, OrchestrationPlanEvent } from './sse-parser';

/** 节点状态 */
export type OrchestrationNodeStatus = 'pending' | 'running' | 'done' | 'failed';

/** 节点类型 */
export type OrchestrationNodeKind =
  | 'planner'
  | 'step'
  | 'reflection'
  | 'synthesizer';

/** 流状态：由消息列表根据 isTyping / agentStatus / streamFailed 派生 */
export type OrchestrationStreamStatus = 'running' | 'done' | 'failed';

export interface OrchestrationGraphNodeData {
  label: string;
  subLabel?: string;
  status: OrchestrationNodeStatus;
  kind: OrchestrationNodeKind;
  round?: number;
  /** 该节点要执行的任务说明（计划步骤来自 plan，动态新增步骤用事件 detail 兜底） */
  instruction?: string;
  /** 最近一次事件的详情（完成/失败原因），供节点点击查看 */
  detail?: string;
  /** React Flow 的 Node 泛型要求 data 满足 Record<string, unknown> */
  [key: string]: unknown;
}

/** 节点水平间距（节点宽度 180 + 间隙） */
const NODE_GAP_X = 240;

/** 事件所属轮次：以事件自带的 round 为唯一来源（缺省视为首轮） */
function eventRound(event: AgentNodeEvent): number {
  return event.round ?? 1;
}

/** 事件对应的稳定节点标识（step 为 s1/s2…，reflection/synthesizer 为固定名） */
function eventStepKey(event: AgentNodeEvent): string {
  return event.stepId ?? event.node ?? '';
}

function lastDetail(events: AgentNodeEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].detail) return events[i].detail;
  }
  return undefined;
}

/**
 * 通用状态推导：
 * - 最近一次 end 明确失败（ok=false）→ failed（Agent 级熔断，后续步骤仍会执行）
 * - 有 end → done（无论流最终成功/失败，节点本身已完成）
 * - 流 running：有 start → running，否则 pending
 * - 流 done：done（无事件也视为完成，说明该节点在成功路径上被跳过/直接完成）
 * - 流 failed：曾经 running（start 无 end）→ failed，未开始 → pending
 */
function deriveStatus(
  events: AgentNodeEvent[],
  streamStatus: OrchestrationStreamStatus,
): OrchestrationNodeStatus {
  const endEvents = events.filter((event) => event.phase === 'end');
  if (endEvents.length > 0) {
    // 同一节点若多轮复用（理论上已按轮次拆开），以最近一次结果为准
    return endEvents[endEvents.length - 1].ok === false ? 'failed' : 'done';
  }

  const started = events.some((event) => event.phase === 'start');

  if (streamStatus === 'running') return started ? 'running' : 'pending';
  if (streamStatus === 'done') return 'done';
  return started ? 'failed' : 'pending';
}

/**
 * 构建多轮编排 DAG 的 nodes/edges
 *
 * @param plan 后端推送的编排计划
 * @param nodeEvents 原始 agent_node 事件（按到达顺序，stepId 带轮次后缀）
 * @param streamStatus 当前流状态
 */
export function buildOrchestrationGraph(
  plan: OrchestrationPlanEvent,
  nodeEvents: AgentNodeEvent[],
  streamStatus: OrchestrationStreamStatus,
): { nodes: Node<OrchestrationGraphNodeData>[]; edges: Edge[] } {
  const nodes: Node<OrchestrationGraphNodeData>[] = [];

  const pushNode = (id: string, data: OrchestrationGraphNodeData): void => {
    nodes.push({
      id,
      type: 'orchestration',
      position: { x: nodes.length * NODE_GAP_X, y: 0 },
      data,
      draggable: false,
      selectable: false,
      connectable: false,
    });
  };

  const isTaskGraph = plan.kind === 'task_graph';
  const planIndex = new Map(plan.steps.map((step, index) => [step.stepId, index]));

  // 规划节点：计划已到达即视为完成。两种形态文案不同：
  // 任务图没有轮次概念，写"最多 N 轮"会误导。
  pushNode('planner', {
    label: isTaskGraph ? '任务计划' : '规划',
    subLabel: isTaskGraph
      ? `共 ${plan.steps.length} 个节点`
      : `最多 ${plan.maxRounds} 轮`,
    status: 'done',
    kind: 'planner',
  });

  // 步骤事件：新契约 kind==='step'，或旧事件的 node/stepId 以 s<数字> 开头，
  // 或事件节点就是计划内的节点（长任务子图的 searcher/merger 等不带 kind/stepId）。
  // planner/confirm/cancelled_node 是子图的交互节点，图顶部已有"规划"节点，这里排除避免重复。
  const stepEvents = nodeEvents.filter((event) => {
    if (
      event.node === 'planner' ||
      event.node === 'confirm' ||
      event.node === 'cancelled_node'
    ) {
      return false;
    }
    const key = eventStepKey(event);
    return event.kind === 'step' || /^s\d+/.test(key) || planIndex.has(key);
  });

  // 实际发生的最大轮次：无事件时至少展示首轮计划骨架
  let maxRound = 1;
  for (const event of nodeEvents) {
    const round = eventRound(event);
    if (round > maxRound) maxRound = round;
  }

  for (let round = 1; round <= maxRound; round += 1) {
    const roundEvents = stepEvents.filter(
      (event) => eventRound(event) === round,
    );

    // 本轮步骤集合：首轮展示完整计划（含尚未执行的 pending 节点），
    // 后续轮展示实际执行过的步骤（反思可能新增计划外步骤）
    const stepBases = new Map<
      string,
      { label: string; instruction?: string }
    >();
    if (round === 1) {
      for (const step of plan.steps) {
        stepBases.set(step.stepId, {
          label: step.agentName || step.agentId,
          instruction: step.instruction,
        });
      }
    }
    for (const event of roundEvents) {
      const base = eventStepKey(event);
      if (!base) continue;
      if (!stepBases.has(base)) {
        stepBases.set(base, {
          label: event.label || event.agentId || base,
          instruction: event.detail,
        });
      }
    }

    // 排序：计划内步骤按计划顺序，计划外新增步骤按到达顺序排在后面
    const orderedBases = Array.from(stepBases.keys()).sort((a, b) => {
      const ia = planIndex.get(a);
      const ib = planIndex.get(b);
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return a.localeCompare(b);
    });

    for (const base of orderedBases) {
      const stepRoundEvents = roundEvents.filter(
        (event) => eventStepKey(event) === base,
      );
      const info = stepBases.get(base)!;
      pushNode(`${base}-r${round}`, {
        label: info.label,
        // 任务图没有轮次概念，只有多轮编排才标注"第 N 轮"
        subLabel: isTaskGraph ? undefined : `第 ${round} 轮`,
        status: deriveStatus(stepRoundEvents, streamStatus),
        kind: 'step',
        round,
        instruction: info.instruction,
        detail: lastDetail(stepRoundEvents),
      });
    }

    // 任务图没有反思环节：硬画一个"反思"节点会让用户以为存在该步骤
    if (isTaskGraph) continue;

    // 每轮一个反思节点：多轮时能清楚看到轮次边界
    const reflectionEvents = nodeEvents.filter(
      (event) =>
        (event.kind === 'reflection' ||
          event.stepId === 'reflection' ||
          event.node === 'reflection') &&
        eventRound(event) === round,
    );
    pushNode(`reflection-r${round}`, {
      label: '反思',
      subLabel: `第 ${round} 轮`,
      status: deriveStatus(reflectionEvents, streamStatus),
      kind: 'reflection',
      round,
      detail: lastDetail(reflectionEvents),
    });
  }

  // 汇总节点：仅旧多轮编排有固定的汇总节点（任务图的汇总节点在 plan.steps 里，
  // 已作为普通步骤节点渲染；长任务子图根本没有汇总节点）
  if (!isTaskGraph) {
    const synthesizerEvents = nodeEvents.filter(
      (event) => eventStepKey(event) === 'synthesizer',
    );
    pushNode('synthesizer', {
      label: '汇总',
      status: deriveStatus(synthesizerEvents, streamStatus),
      kind: 'synthesizer',
      detail: lastDetail(synthesizerEvents),
    });
  }

  // 边：按轮次流水线顺序连接；指向 running 节点的边做流动动画
  const edges: Edge[] = [];
  for (let i = 1; i < nodes.length; i += 1) {
    const source = nodes[i - 1];
    const target = nodes[i];
    edges.push({
      id: `e-${source.id}-${target.id}`,
      source: source.id,
      target: target.id,
      type: 'smoothstep',
      animated: target.data.status === 'running',
    });
  }

  return { nodes, edges };
}
