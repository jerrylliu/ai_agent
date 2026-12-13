/**
 * 多轮编排 DAG 可视化（React Flow）
 *
 * 数据由 lib/orchestration-graph.ts 的纯函数适配器产出，本组件只负责渲染：
 * - 自定义节点用 Tailwind 表达 pending/running/done/failed 四种状态
 * - 暗色模式下背景点通过 currentColor 自适应
 */

import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Node,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  buildOrchestrationGraph,
  type OrchestrationGraphNodeData,
  type OrchestrationStreamStatus,
} from '@/lib/orchestration-graph';
import type { AgentNodeEvent, OrchestrationPlanEvent } from '@/lib/sse-parser';

interface OrchestrationGraphProps {
  plan: OrchestrationPlanEvent;
  nodeEvents: AgentNodeEvent[];
  streamStatus: OrchestrationStreamStatus;
  /** 可折叠：开启后点击头部可展开/收起 DAG（流结束后以独立卡片展示时使用） */
  collapsible?: boolean;
  /** 初始折叠状态：流结束后默认收起为一行摘要，避免常驻占用聊天区空间 */
  defaultCollapsed?: boolean;
  className?: string;
}

type OrchestrationFlowNode = Node<OrchestrationGraphNodeData, 'orchestration'>;

const STATUS_TEXT: Record<OrchestrationGraphNodeData['status'], string> = {
  pending: '等待中',
  running: '执行中',
  done: '已完成',
  failed: '失败',
};

const NODE_STATUS_CLASS: Record<OrchestrationGraphNodeData['status'], string> = {
  running:
    'border-blue-500 bg-blue-500/10 animate-pulse dark:border-blue-400 dark:bg-blue-400/10',
  done: 'border-green-500 bg-green-500/10 dark:border-green-400 dark:bg-green-400/10',
  failed: 'border-red-500 bg-red-500/10 dark:border-red-400 dark:bg-red-400/10',
  pending: 'border-slate-300 bg-muted/40 dark:border-slate-600',
};

/** 自定义节点：label + 轮次/说明，右侧状态图标 */
function OrchestrationNode({ data }: NodeProps<OrchestrationFlowNode>) {
  const subLabel = data.subLabel
    ? data.subLabel.length > 30
      ? `${data.subLabel.slice(0, 30)}…`
      : data.subLabel
    : undefined;

  return (
    <div
      className={`w-[180px] cursor-pointer rounded-md border-2 px-2 py-1.5 text-xs shadow-sm transition-shadow hover:shadow-md hover:ring-2 hover:ring-primary/30 ${NODE_STATUS_CLASS[data.status]}`}
    >
      <Handle
        type="target"
        position={Position.Left}
        isConnectable={false}
        className="h-1! w-1! border-0! bg-transparent!"
      />
      <div className="flex items-center justify-between gap-1 font-medium">
        <span className="truncate">{data.label}</span>
        {data.status === 'done' && (
          <span className="text-green-600 dark:text-green-400">✓</span>
        )}
        {data.status === 'failed' && (
          <span className="text-red-600 dark:text-red-400">⚠</span>
        )}
        {data.status === 'running' && (
          <span className="h-2 w-2 flex-shrink-0 rounded-full bg-blue-500" />
        )}
      </div>
      {subLabel && (
        <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
          {subLabel}
        </div>
      )}
      <Handle
        type="source"
        position={Position.Right}
        isConnectable={false}
        className="h-1! w-1! border-0! bg-transparent!"
      />
    </div>
  );
}

// NodeProps 的泛型收窄与 React Flow 的 NodeTypes 约束不完全兼容，这里做一次类型收口
const nodeTypes = {
  orchestration: OrchestrationNode,
} as unknown as NodeTypes;

export default function OrchestrationGraph({
  plan,
  nodeEvents,
  streamStatus,
  collapsible = false,
  defaultCollapsed = false,
  className,
}: OrchestrationGraphProps) {
  const { nodes, edges } = useMemo(
    () => buildOrchestrationGraph(plan, nodeEvents, streamStatus),
    [plan, nodeEvents, streamStatus],
  );

  // 点击节点查看该步的任务说明与最近一次执行详情（P4：静态图 → 可回看）
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const selected = nodes.find((node) => node.id === selectedNodeId)?.data;

  // 折叠状态：收起后只保留一行摘要（标题 + 进度/结局），不再渲染 DAG 画布
  const [collapsed, setCollapsed] = useState(defaultCollapsed);

  // 进度只统计真实子任务节点：规划/反思/汇总节点仍画在 DAG 里，但不计入"N 步"，
  // 否则多轮反思会把进度显示成 11 步这种虚高数字。
  const stepNodes = nodes.filter((node) => node.data.kind === 'step');
  const doneCount = stepNodes.filter(
    (node) => node.data.status === 'done',
  ).length;
  const total = stepNodes.length;
  const failedCount = stepNodes.filter(
    (node) => node.data.status === 'failed',
  ).length;
  const allDone = total > 0 && doneCount === total && streamStatus === 'done';

  // 摘要进度文案：失败标红、全部完成标绿、进行中显示 x/y 步。
  // 任务图失败后可能回落 FC 并正常出答案（流状态是 done），此时按节点失败数标红，
  // 避免把"中途失败、后来补了回答"的运行显示成一切正常。
  const summary = streamStatus === 'failed' ? (
    <span className="text-red-600 dark:text-red-400">⚠ 执行失败</span>
  ) : failedCount > 0 ? (
    <span className="text-red-600 dark:text-red-400">⚠ {failedCount} 步失败</span>
  ) : allDone ? (
    <span className="text-green-600 dark:text-green-400">✓ {doneCount}/{total} 步</span>
  ) : (
    <span className="text-muted-foreground">{doneCount}/{total} 步</span>
  );

  return (
    <div
      className={`flex flex-col overflow-hidden rounded-md border bg-muted/30 ${
        collapsed ? '' : 'h-[250px]'
      } ${className ?? ''}`}
    >
      {/* 头部：可折叠时整行可点击切换展开/收起 */}
      <div
        className={`flex items-center justify-between px-2 pt-2 text-xs ${
          collapsible ? 'cursor-pointer select-none' : ''
        }`}
        onClick={collapsible ? () => setCollapsed((c) => !c) : undefined}
        role={collapsible ? 'button' : undefined}
        aria-expanded={collapsible ? !collapsed : undefined}
      >
        <span className="flex items-center gap-0.5 font-medium">
          {collapsible &&
            (collapsed ? (
              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
            ))}
          {plan.kind === 'task_graph' ? '任务流程' : '多轮编排'}
        </span>
        {summary}
      </div>
      {/* 收起时不渲染节点详情与 DAG 画布，节省布局空间 */}
      {!collapsed && (
        <>
          {/* 节点详情：点击节点后可回看该步任务与最近一次执行结果 */}
          {selected && (
            <div className="mx-2 mt-1 rounded border bg-background/80 px-2 py-1 text-[10px] leading-relaxed">
              <div className="flex items-center gap-1.5 font-medium">
                <span>{selected.label}</span>
                <span className="text-muted-foreground">
                  {STATUS_TEXT[selected.status]}
                  {selected.round && plan.kind !== 'task_graph'
                    ? ` · 第 ${selected.round} 轮`
                    : ''}
                </span>
              </div>
              {selected.instruction && (
                <div className="mt-0.5 break-words text-muted-foreground">
                  任务：{selected.instruction}
                </div>
              )}
              {selected.detail && (
                <div className="mt-0.5 break-words text-muted-foreground">
                  结果：{selected.detail}
                </div>
              )}
            </div>
          )}
          <div className="min-h-0 flex-1">
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              fitView
              nodesDraggable={false}
              nodesConnectable={false}
              elementsSelectable={false}
              onNodeClick={(_, node) => setSelectedNodeId(node.id)}
              onPaneClick={() => setSelectedNodeId(null)}
              proOptions={{ hideAttribution: true }}
              minZoom={0.4}
              maxZoom={1.2}
              defaultEdgeOptions={{
                markerEnd: {
                  type: MarkerType.ArrowClosed,
                  width: 14,
                  height: 14,
                },
              }}
              className="bg-transparent! [&_.react-flow__controls]:border-border [&_.react-flow__controls-button]:bg-card [&_.react-flow__controls-button]:text-foreground"
            >
              <Background
                color="currentColor"
                gap={16}
                className="text-slate-300 dark:text-slate-700"
              />
              <Controls showInteractive={false} />
            </ReactFlow>
          </div>
        </>
      )}
    </div>
  );
}
