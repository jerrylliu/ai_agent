/**
 * SchemaForm - JSON schema 驱动的动态表单
 *
 * 设计取舍：表单结构完全由 RUN_PARAMS_SCHEMA 配置渲染，
 * 组件本身不感知具体字段（shots/seed 只是数据）；字段增删只改 schema。
 * 这是"配置驱动的页面渲染层"的最小可行证明。
 */
import type { RunParamField } from '@/lib/quantum/run-params-schema';
import type { RunParams } from '@/types/quantum';

interface SchemaFormProps {
  schema: RunParamField[];
  values: RunParams;
  onChange: (key: string, value: number) => void;
}

export function SchemaForm({ schema, values, onChange }: SchemaFormProps) {
  return (
    <div className="flex items-end gap-3">
      {schema.map((field) => (
        <label
          key={field.key}
          className="flex flex-col gap-0.5"
          title={field.description}
        >
          <span className="text-[10px] text-muted-foreground">
            {field.label}
          </span>
          <input
            type="number"
            min={field.min}
            max={field.max}
            step={field.step}
            value={values[field.key]}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (Number.isNaN(v)) return;
              // 输入即钳制到 schema 声明的范围，非法值不会流入 Run
              onChange(field.key, Math.min(field.max, Math.max(field.min, v)));
            }}
            className="h-7 w-24 rounded border border-slate-300 bg-transparent px-1.5 text-xs text-foreground dark:border-slate-600"
          />
        </label>
      ))}
    </div>
  );
}
