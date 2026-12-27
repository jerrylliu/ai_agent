/**
 * 门类型 → Tailwind 样式类
 * 面板瓦片（GatePanel）与画布节点（GateNode）共用，保证视觉一致
 */
import type { GateType } from '@/types/quantum';

export const GATE_CLASS: Record<GateType, string> = {
  H: 'border-amber-500 bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300',
  X: 'border-red-500 bg-red-50 text-red-800 dark:bg-red-500/10 dark:text-red-300',
  Y: 'border-emerald-500 bg-emerald-50 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300',
  Z: 'border-sky-500 bg-sky-50 text-sky-800 dark:bg-sky-500/10 dark:text-sky-300',
  CNOT:
    'border-violet-500 bg-violet-50 text-violet-800 dark:bg-violet-500/10 dark:text-violet-300',
  M: 'border-slate-500 bg-slate-100 text-slate-800 dark:bg-slate-500/10 dark:text-slate-300',
};
