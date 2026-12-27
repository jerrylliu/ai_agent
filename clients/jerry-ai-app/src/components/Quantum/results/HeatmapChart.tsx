/**
 * HeatmapChart - 热力图（3 qubit × 8 基态）
 * 与概率分布/态矢量同源：值 = 该基态概率 ×（该 qubit 在此基态下为 1 ? 1 : 0.12）
 */
import { useMemo } from 'react';
import ReactECharts from 'echarts-for-react';
import type { EChartsOption } from 'echarts';
import type { RunResult } from '@/types/quantum';

const AXIS_LABEL = { fontSize: 9, color: '#64748b' };

export function HeatmapChart({ result }: { result: RunResult }) {
  const option = useMemo<EChartsOption>(
    () => ({
      title: {
        text: '热力图（qubit × 基态）',
        left: 4,
        top: 0,
        textStyle: { fontSize: 11, color: '#64748b' },
      },
      grid: { left: 34, right: 10, top: 24, bottom: 42 },
      tooltip: {
        trigger: 'item',
        // 参数类型用 unknown 接收（ECharts 回调类型复杂），内部再收窄
        formatter: (p: unknown) => {
          const v = (p as { value?: [number, number, number] }).value;
          if (!v) return '';
          return `q${v[1]} · |${v[0].toString(2).padStart(3, '0')}⟩ : ${v[2].toFixed(4)}`;
        },
      },
      xAxis: {
        type: 'category',
        data: result.probabilities.map((p) => `|${p.state}⟩`),
        // 不旋转：8 个标签 9px 字号在单列/三列宽度下均可横排，
        // 旋转 45° 会占用过多高度、与底部 visualMap 色条重叠
        axisLabel: { ...AXIS_LABEL, interval: 0 },
        axisLine: { lineStyle: { color: '#94a3b8' } },
      },
      yAxis: {
        type: 'category',
        data: ['q0', 'q1', 'q2'],
        axisLabel: AXIS_LABEL,
        axisLine: { lineStyle: { color: '#94a3b8' } },
      },
      visualMap: {
        min: 0,
        max: 1,
        calculable: false,
        orient: 'horizontal',
        left: 'center',
        bottom: 0,
        itemWidth: 8,
        itemHeight: 80,
        textStyle: { fontSize: 9, color: '#64748b' },
        inRange: { color: ['#eff6ff', '#1d4ed8'] },
      },
      series: [
        {
          type: 'heatmap',
          data: result.heatmap.map((h) => [h.stateIndex, h.qubit, h.value]),
          label: { show: false },
        },
      ],
    }),
    [result],
  );

  return (
    <div className="rounded-md border border-slate-200 bg-slate-50/50 p-1 dark:border-slate-700 dark:bg-slate-800/30">
      <ReactECharts option={option} notMerge style={{ height: 200 }} />
    </div>
  );
}
