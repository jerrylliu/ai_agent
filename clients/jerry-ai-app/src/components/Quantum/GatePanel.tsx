/**
 * GatePanel - 左侧量子门面板
 *
 * 六种门（H/X/Y/Z/CNOT/Measure）以可拖拽瓦片呈现，
 * HTML5 dragstart 把门类型写入 dataTransfer，由画布 onDrop 接收落点
 */
import type React from 'react';
import { GATE_META_LIST, GATE_DND_MIME, type GateType } from '@/types/quantum';
import { GATE_CLASS } from './nodes/gate-styles';

export function GatePanel() {
  const onDragStart = (type: GateType) => (e: React.DragEvent) => {
    e.dataTransfer.setData(GATE_DND_MIME, type);
    e.dataTransfer.effectAllowed = 'copy';
  };

  return (
    <aside className="flex w-full flex-col gap-2 border-b border-slate-200 p-3 max-md:pb-2 md:w-44 md:shrink-0 md:overflow-y-auto md:border-b-0 md:border-r dark:border-slate-700">
      <div className="max-md:hidden">
        <h2 className="text-xs font-semibold">量子门面板</h2>
        <p className="mt-0.5 text-[10px] leading-4 text-muted-foreground">
          拖拽门到右侧线路网格，落在 qubit 线上
        </p>
      </div>
      {GATE_META_LIST.map((meta) => (
        <div
          key={meta.type}
          draggable
          onDragStart={onDragStart(meta.type)}
          title={meta.description}
          className={`cursor-grab select-none rounded-md border-2 px-2 py-1.5 shadow-sm transition-transform hover:scale-[1.02] active:cursor-grabbing active:scale-95 ${GATE_CLASS[meta.type]}`}
        >
          <div className="flex items-center gap-2">
            <span className="text-sm font-bold leading-none">{meta.symbol}</span>
            <span className="text-xs font-medium">{meta.label}</span>
          </div>
          <p className="mt-1 text-[10px] leading-3.5 text-muted-foreground max-md:hidden">
            {meta.description}
          </p>
        </div>
      ))}
    </aside>
  );
}
