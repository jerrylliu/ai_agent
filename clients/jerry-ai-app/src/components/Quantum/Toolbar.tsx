/**
 * Toolbar - 工具条：撤销/重做（禁用态跟随历史栈）+ schema 动态表单 + Run
 */
import { Redo2, Undo2, Play } from 'lucide-react';
import { useQuantumCircuitStore } from '@/stores/quantum-circuit-store';
import { RUN_PARAMS_SCHEMA } from '@/lib/quantum/run-params-schema';
import type { RunParams } from '@/types/quantum';
import { SchemaForm } from './SchemaForm';

interface ToolbarProps {
  params: RunParams;
  onParamsChange: (key: string, value: number) => void;
  onRun: () => void;
}

const TOOLBTN =
  'flex items-center gap-1 rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:pointer-events-none disabled:opacity-40 dark:border-slate-600';

export function Toolbar({ params, onParamsChange, onRun }: ToolbarProps) {
  const canUndo = useQuantumCircuitStore((s) => s.past.length > 0);
  const canRedo = useQuantumCircuitStore((s) => s.future.length > 0);
  const undo = useQuantumCircuitStore((s) => s.undo);
  const redo = useQuantumCircuitStore((s) => s.redo);

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-200 px-3 py-2 dark:border-slate-700">
      <button
        type="button"
        className={TOOLBTN}
        onClick={undo}
        disabled={!canUndo}
        title="撤销（Ctrl+Z）"
      >
        <Undo2 className="h-3.5 w-3.5" />
        撤销
      </button>
      <button
        type="button"
        className={TOOLBTN}
        onClick={redo}
        disabled={!canRedo}
        title="重做（Ctrl+Y / Ctrl+Shift+Z）"
      >
        <Redo2 className="h-3.5 w-3.5" />
        重做
      </button>

      <div className="flex-1" />

      <SchemaForm
        schema={RUN_PARAMS_SCHEMA}
        values={params}
        onChange={onParamsChange}
      />

      <button
        type="button"
        onClick={onRun}
        className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground shadow-sm transition-opacity hover:opacity-90"
        title="运行当前线路（态矢量模拟 + shots 采样，确定性可复现）"
      >
        <Play className="h-3.5 w-3.5" />
        运行线路
      </button>

      <span className="hidden text-[10px] text-muted-foreground xl:inline">
        Ctrl+Z 撤销 · Ctrl+Y 重做 · Delete 删除选中
      </span>
    </div>
  );
}
