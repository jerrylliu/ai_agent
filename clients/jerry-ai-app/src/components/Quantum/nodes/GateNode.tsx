/**
 * 单比特门节点（H/X/Y/Z/M）
 *
 * 结构设计：外层容器 = 整格大小（72×72，与 layout.ts 的 CELL_W/CELL_H 对齐），
 * 门瓦片在容器内 flex 居中。这样节点 position 恒为格子原点，拖拽吸附
 * （posToQubitColumn）往返数学精确，不需要任何"渲染偏移"补丁；
 * 同时整格都是命中区域，点选更容易。
 *
 * 局部重渲染设计（JD 重点）：
 * - 组件用 React.memo 包裹，props 仅含 RF 节点 id 与选中态
 * - 门数据通过 Zustand selector 按 id 细粒度订阅，其他门变更不触发本组件重渲染
 * - 左上角渲染计数徽标 + console.log，用于现场验证
 */
import { memo } from 'react';
import { type Node, type NodeProps } from '@xyflow/react';
import { useQuantumCircuitStore } from '@/stores/quantum-circuit-store';
import { GATE_META_LIST } from '@/types/quantum';
import { GATE_CLASS } from './gate-styles';
import { useRenderCount } from './useRenderCount';

export interface GateNodeData {
  gateId: string;
  [key: string]: unknown;
}

export type GateFlowNode = Node<GateNodeData, 'gate'>;

function GateNodeComponent({ data, selected }: NodeProps<GateFlowNode>) {
  const gate = useQuantumCircuitStore((s) =>
    s.present.gates.find((g) => g.id === data.gateId),
  );
  const renders = useRenderCount(data.gateId);
  if (!gate) return null;
  const meta = GATE_META_LIST.find((m) => m.type === gate.type);

  return (
    <div className="flex h-[72px] w-[72px] items-center justify-center">
      <div
        className={`relative flex h-11 w-11 items-center justify-center rounded-md border-2 font-bold shadow-sm transition-shadow ${
          GATE_CLASS[gate.type]
        } ${selected ? 'ring-2 ring-primary ring-offset-1 ring-offset-card dark:ring-offset-slate-900' : ''}`}
      >
        <span className="text-base leading-none">{meta?.symbol ?? '?'}</span>
        <span className="absolute -left-1 -top-2 rounded-full bg-muted-foreground/80 px-1 text-[9px] leading-4 text-background">
          {renders.current}
        </span>
      </div>
    </div>
  );
}

export const GateNode = memo(GateNodeComponent);
