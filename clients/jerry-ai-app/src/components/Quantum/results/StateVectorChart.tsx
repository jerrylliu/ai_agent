/**
 * StateVectorChart - 态矢量分组柱状图（实部 / 虚部）
 * 幅值 ∝ sqrt(概率)，相位由种子确定性生成；概率分布是"测量后"的统计，
 * 态矢量是"测量前"的内部状态——同一份数据的两种读法
 */
import { useMemo } from 'react';
import ReactECharts from 'echarts-for-react';
import type { EChartsOption } from 'echarts';
import type { RunResult } from '@/types/quantum';

const AXIS_LABEL = { fontSize: 9, color: '#64748b' };

export function StateVectorChart({ result }: { result: RunResult }) {
  const option = useMemo<EChartsOption>(
    () => ({
      title: {
        text: '态矢量（实部 / 虚部）',
        left: 4,
        top: 0,
        textStyle: { fontSize: 11, color: '#64748b' },
      },
      grid: { left: 34, right: 8, top: 30, bottom: 22 },
      tooltip: { trigger: 'axis' },
      legend: {
        data: ['实部', '虚部'],
        // 右上角对齐：与左侧标题不重叠（窄容器下 title+legend 同行也不会撞）
        right: 4,
        top: 4,
        itemWidth: 10,
        itemHeight: 8,
        textStyle: { fontSize: 9, color: '#64748b' },
      },
      xAxis: {
        type: 'category',
        data: result.stateVector.map((s) => `|${s.state}⟩`),
        axisLabel: { ...AXIS_LABEL, interval: 0 },
        axisLine: { lineStyle: { color: '#94a3b8' } },
      },
      yAxis: {
        type: 'value',
        axisLabel: AXIS_LABEL,
        splitLine: { lineStyle: { color: 'rgba(148,163,184,0.25)' } },
      },
      series: [
        {
          name: '实部',
          type: 'bar',
          barWidth: '30%',
          itemStyle: { color: '#10b981', borderRadius: [2, 2, 0, 0] },
          data: result.stateVector.map((s) => s.real),
        },
        {
          name: '虚部',
          type: 'bar',
          barWidth: '30%',
          itemStyle: { color: '#6366f1', borderRadius: [2, 2, 0, 0] },
          data: result.stateVector.map((s) => s.imag),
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
