/**
 * Run 参数 schema 配置（纯配置层）
 *
 * SchemaForm 完全由此数组驱动渲染：新增/删除字段只改这里，
 * 表单 UI 零改动——对应 JD"配置驱动的页面渲染层（JSON schema → 表单）"
 */
import type { RunParams } from '@/types/quantum';

export interface RunParamField {
  /** 字段名，必须是 RunParams 的 key（RunParams 的 key 均为 string 字面量） */
  key: keyof RunParams;
  label: string;
  type: 'number';
  min: number;
  max: number;
  step: number;
  default: number;
  description: string;
}

export const RUN_PARAMS_SCHEMA: RunParamField[] = [
  {
    key: 'shots',
    label: '测量次数 shots',
    type: 'number',
    min: 128,
    max: 8192,
    step: 128,
    default: 1024,
    description: '值越小直方图越"毛糙"（统计噪声越大）',
  },
  {
    key: 'seed',
    label: '随机种子 seed',
    type: 'number',
    min: 0,
    max: 9999,
    step: 1,
    default: 42,
    description: '同线路 + 同种子 → 同一组结果（确定性可复现）',
  },
];

/** 由 schema 默认值生成初始参数（单一来源，避免两处维护默认值） */
export function defaultRunParams(): RunParams {
  const values = {} as Record<keyof RunParams, number>;
  for (const field of RUN_PARAMS_SCHEMA) {
    values[field.key] = field.default;
  }
  return values;
}
