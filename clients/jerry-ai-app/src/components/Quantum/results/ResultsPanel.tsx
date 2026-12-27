/**
 * ResultsPanel - 运行结果三视图容器
 * 未运行时显示空态占位；运行后渲染概率分布 / 态矢量 / 热力图
 */
import { useQuantumCircuitStore } from '@/stores/quantum-circuit-store';
import { ProbabilityChart } from './ProbabilityChart';
import { StateVectorChart } from './StateVectorChart';
import { HeatmapChart } from './HeatmapChart';

export function ResultsPanel() {
  const lastRun = useQuantumCircuitStore((s) => s.lastRun);

  return (
    <section className="shrink-0 border-t border-slate-200 px-3 py-2 dark:border-slate-700">
      <div className="mb-1.5 flex items-center gap-2">
        <h2 className="text-xs font-semibold">运行结果</h2>
        {lastRun && (
          <span className="text-[10px] text-muted-foreground">
            shots={lastRun.params.shots} · seed={lastRun.params.seed} ·
            态矢量模拟 · shots 统计采样 · 确定性可复现
          </span>
        )}
      </div>
      {!lastRun ? (
        <div className="flex h-20 items-center justify-center rounded-md border border-dashed border-slate-300 text-xs text-muted-foreground dark:border-slate-600">
          点击「运行线路」生成概率分布 / 态矢量 / 热力图（结果随线路实时变化）
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2 lg:grid-cols-3">
          <ProbabilityChart result={lastRun.result} />
          <StateVectorChart result={lastRun.result} />
          <HeatmapChart result={lastRun.result} />
        </div>
      )}
    </section>
  );
}
