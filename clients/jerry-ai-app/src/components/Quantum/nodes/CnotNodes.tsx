/**
 * CNOT 双节点：控制点（●实心）+ 目标点（⊕）
 *
 * 结构设计：外层容器 = 整格大小（72×72，与 layout.ts 的 CELL_W/CELL_H 对齐），
 * 圆点在容器内居中——节点 position 恒为格子原点，拖拽吸附数学精确。
 *
 * 联动设计：store 里 CNOT 是"一个门实例"（唯一真相源），渲染层派生出
 * 两个 RF 节点 + 一条不可交互的连线。选中/删除/拖动任一点都作用于整个门
 * （由 CircuitCanvas 与 store 层保证），本组件只负责渲染。
 */
import { memo } from 'react';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { useQuantumCircuitStore } from '@/stores/quantum-circuit-store';
import { useRenderCount } from './useRenderCount';

export interface CnotNodeData {
  gateId: string;
  [key: string]: unknown;
}

export type CnotControlFlowNode = Node<CnotNodeData, 'cnotControl'>;
export type CnotTargetFlowNode = Node<CnotNodeData, 'cnotTarget'>;

const SELECTED_RING =
  'ring-2 ring-primary ring-offset-1 ring-offset-card dark:ring-offset-slate-900';
/** RF 提示：Handle 转为视觉隐藏的小点（仅承载 CNOT 内部连线锚点） */
const HIDDEN_HANDLE = 'h-1! w-1! min-h-0! min-w-0! border-0! bg-transparent!';

function CnotControlNodeComponent({
  data,
  selected,
}: NodeProps<CnotControlFlowNode>) {
  const gate = useQuantumCircuitStore((s) =>
    s.present.gates.find((g) => g.id === data.gateId),
  );
  const renders = useRenderCount(`${data.gateId}::c`);
  if (!gate) return null;

  return (
    <div className="flex h-[72px] w-[72px] items-center justify-center">
      <div
        className={`relative flex h-4 w-4 items-center justify-center ${
          selected ? SELECTED_RING : ''
        }`}
      >
        <span className="h-3.5 w-3.5 rounded-full bg-violet-600 dark:bg-violet-400" />
        <span className="absolute -left-5 -top-2 rounded-full bg-muted-foreground/80 px-1 text-[9px] leading-4 text-background">
          {renders.current}
        </span>
        <Handle
          type="source"
          position={Position.Bottom}
          id="c"
          isConnectable={false}
          className={HIDDEN_HANDLE}
        />
      </div>
    </div>
  );
}

function CnotTargetNodeComponent({
  data,
  selected,
}: NodeProps<CnotTargetFlowNode>) {
  const gate = useQuantumCircuitStore((s) =>
    s.present.gates.find((g) => g.id === data.gateId),
  );
  if (!gate) return null;

  return (
    <div className="flex h-[72px] w-[72px] items-center justify-center">
      <div
        className={`flex items-center justify-center ${
          selected ? SELECTED_RING : ''
        }`}
      >
        <span className="flex h-4 w-4 items-center justify-center rounded-full border-2 border-violet-600 text-[9px] font-bold leading-none text-violet-600 dark:border-violet-400 dark:text-violet-400">
          +
        </span>
        <Handle
          type="target"
          position={Position.Top}
          id="t"
          isConnectable={false}
          className={HIDDEN_HANDLE}
        />
      </div>
    </div>
  );
}

export const CnotControlNode = memo(CnotControlNodeComponent);
export const CnotTargetNode = memo(CnotTargetNodeComponent);
