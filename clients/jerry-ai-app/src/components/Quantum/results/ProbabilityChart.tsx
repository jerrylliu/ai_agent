/**
 * ProbabilityChart - 概率分布柱状图（|000⟩ ~ |111⟩ 八基态）
 * y 轴为百分比（0~100），值随线路与 shots 参数变化
 */
import { useMemo } from 'react';
import ReactECharts from 'echarts-for-react';
import type { EChartsOption } from 'echarts';
import type { RunResult } from '@/types/quantum';

const AXIS_LABEL = { fontSize: 9, color: '#64748b' };

export function ProbabilityChart({ result }: { result: RunResult }) {
  const option = useMemo<EChartsOption>(
    () => ({
      title: {
        text: '概率分布（%）',
        left: 4,
        top: 0,
        textStyle: { fontSize: 11, color: '#64748b' },
      },
      grid: { left: 34, right: 8, top: 26, bottom: 22 },
      tooltip: { trigger: 'axis' },
      xAxis: {
        type: 'category',
        data: result.probabilities.map((p) => `|${p.state}⟩`),
        axisLabel: { ...AXIS_LABEL, interval: 0 },
        axisLine: { lineStyle: { color: '#94a3b8' } },
      },
      yAxis: {
        type: 'value',
        max: 100,
        axisLabel: AXIS_LABEL,
        splitLine: { lineStyle: { color: 'rgba(148,163,184,0.25)' } },
      },
      series: [
        {
          type: 'bar',
          barWidth: '55%',
          itemStyle: { color: '#3b82f6', borderRadius: [2, 2, 0, 0] },
          data: result.probabilities.map((p) =>
            Math.round(p.probability * 10000) / 100,
          ),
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
