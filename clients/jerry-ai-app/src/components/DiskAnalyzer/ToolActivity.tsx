/**
 * ToolActivity - 客户端工具执行进度
 *
 * 展示后端下发的 disk_activity 步骤与执行结果（进行中/完成/失败）。
 * 只做展示，不参与任何工具调度。
 */

import { CheckCircle2, Loader2, XCircle } from "lucide-react";

import type { DiskChatStep } from "@/hooks/useDiskChat";

export interface ToolActivityProps {
  steps: DiskChatStep[];
}

export function ToolActivity({ steps }: ToolActivityProps) {
  if (steps.length === 0) return null;

  return (
    <div className="space-y-1">
      {steps.map((step) => (
        <div key={step.id} className="text-muted-foreground flex items-center gap-1.5 text-[11px]">
          {step.status === "running" ? (
            <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
          ) : step.status === "done" ? (
            <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-500" />
          ) : (
            <XCircle className="h-3 w-3 shrink-0 text-red-500" />
          )}
          <span className="truncate">{step.text}</span>
        </div>
      ))}
    </div>
  );
}
