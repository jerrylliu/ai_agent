/**
 * 静态背景节点：qubit 线（laneRow）与行标签（laneLabel）
 * draggable/selectable 均关闭，纯装饰，不参与交互与历史栈
 */
import { type NodeProps } from '@xyflow/react';

export function LaneRowNode(_props: NodeProps) {
  return (
    <div className="h-full w-full border-b-2 border-dashed border-slate-300/80 bg-slate-50/30 dark:border-slate-600/60 dark:bg-slate-800/20" />
  );
}

export function LaneLabelNode({ data }: NodeProps) {
  const label = String((data as { label?: string }).label ?? '');
  return (
    <div className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
      {label}
    </div>
  );
}
