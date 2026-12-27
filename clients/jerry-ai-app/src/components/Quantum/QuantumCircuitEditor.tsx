/**
 * QuantumCircuitEditor - 量子线路编辑器顶层组件
 *
 * 布局：头部（标题 + 关闭）→ 左侧门面板 + 右侧（工具条 / 画布 / 结果区）
 * 全局快捷键在此注册：Ctrl+Z 撤销、Ctrl+Y（或 Ctrl+Shift+Z）重做、
 * Delete/Backspace 删除选中门；输入框聚焦时跳过，避免拦截表单输入
 */
import { useCallback, useEffect, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { X } from 'lucide-react';
import { useQuantumCircuitStore } from '@/stores/quantum-circuit-store';
import { defaultRunParams } from '@/lib/quantum/run-params-schema';
import type { RunParams } from '@/types/quantum';
import { GatePanel } from './GatePanel';
import { CircuitCanvas } from './CircuitCanvas';
import { Toolbar } from './Toolbar';
import { ResultsPanel } from './results/ResultsPanel';

export interface QuantumCircuitEditorProps {
  onClose: () => void;
}

export function QuantumCircuitEditor({ onClose }: QuantumCircuitEditorProps) {
  const [params, setParams] = useState<RunParams>(defaultRunParams);

  const onParamsChange = useCallback((key: string, value: number) => {
    setParams((prev) => ({ ...prev, [key]: value }));
  }, []);

  const onRun = useCallback(() => {
    useQuantumCircuitStore.getState().run(params);
  }, [params]);

  // ==================== 全局快捷键 ====================
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      const s = useQuantumCircuitStore.getState();
      const ctrl = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (ctrl && key === 'z') {
        e.preventDefault();
        if (e.shiftKey) s.redo();
        else s.undo();
      } else if (ctrl && key === 'y') {
        e.preventDefault();
        s.redo();
      } else if (
        (e.key === 'Delete' || e.key === 'Backspace') &&
        s.selectedGateId
      ) {
        e.preventDefault();
        s.deleteGate(s.selectedGateId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div className="quantum-editor flex h-full w-full flex-col bg-card">
      {/* ==================== 头部 ==================== */}
      <header className="flex shrink-0 items-center gap-2 border-b border-slate-200 px-4 py-2.5 dark:border-slate-700">
        <h1 className="text-sm font-semibold">量子线路编辑器</h1>
        <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
          3 比特态矢量真实模拟 · 确定性可复现
        </span>
        <div className="flex-1" />
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭量子线路编辑器"
          className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </header>

      {/* ==================== 主体 ====================
          窄屏（<md）上下布局：门面板横向平铺在顶部，画布拿到全宽；
          桌面（>=md）保持左面板 + 右列 */}
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <GatePanel />
        {/* 右列 min-h-0 + overflow-y-auto：窗口高度不足时（工具条+画布最小高+结果区
            总需求超过视口），结果区不会被推出视口外，列内可滚动查看 */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
          <Toolbar params={params} onParamsChange={onParamsChange} onRun={onRun} />
          <div className="min-h-[min(300px,52vh)] flex-1 shrink-0">
            {/* 画布最小高随视口收缩：手机横屏（高 ~412px）时 300px 会把结果区整个
                挤出首屏，52vh 让结果区头部保持在可视范围内 */}
            <ReactFlowProvider>
              <CircuitCanvas />
            </ReactFlowProvider>
          </div>
          <ResultsPanel />
        </div>
      </div>
    </div>
  );
}
