/**
 * DeliveryStatusBar - 报告交付任务状态条
 *
 * 展示"扫描完成 → 生成报告/PDF → 发送飞书/邮箱"的实时进度。
 * pending_recipient 时允许用户补一个邮箱继续发送；永久失败可手动重试。
 */

import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Mail,
  RotateCcw,
  UserRound,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { DiskReportTaskStatus, DiskReportTaskView } from "@/types/disk";

export interface DeliveryStatusBarProps {
  task: DiskReportTaskView | null;
  submitting: boolean;
  error: string | null;
  onRetry: () => void;
  onSupplyRecipients: (input: { emails?: string[]; feishuIds?: string[] }) => void;
}

const STATUS_TEXT: Record<DiskReportTaskStatus, string> = {
  queued: "已提交，等待生成报告…",
  pending_recipient: "缺少收件人，补充后可继续发送",
  generating_report: "正在基于真实扫描结果生成报告…",
  generating_pdf: "正在生成 PDF 附件…",
  sending: "正在发送到飞书 / 邮箱…",
  succeeded: "报告已发送",
  failed_retryable: "发送失败，将自动重试",
  failed_permanent: "发送失败",
  cancelled: "任务已取消",
};

const IN_PROGRESS: ReadonlySet<DiskReportTaskStatus> = new Set([
  "queued",
  "generating_report",
  "generating_pdf",
  "sending",
]);

function channelLabel(channels: string[]): string {
  return channels
    .map((c) => (c === "feishu" ? "飞书" : c === "email" ? "邮箱" : c))
    .join("、");
}

export function DeliveryStatusBar({
  task,
  submitting,
  error,
  onRetry,
  onSupplyRecipients,
}: DeliveryStatusBarProps) {
  const [emailDraft, setEmailDraft] = useState("");
  const [feishuDraft, setFeishuDraft] = useState("");

  if (!task && !submitting && !error) return null;

  if (!task) {
    return (
      <div className="flex items-center gap-2 rounded-lg border px-4 py-2.5 text-sm">
        {submitting ? (
          <Loader2 className="h-4 w-4 animate-spin text-primary" />
        ) : (
          <AlertTriangle className="h-4 w-4 text-destructive" />
        )}
        <span className="text-muted-foreground">
          {error ?? "正在提交报告任务…"}
        </span>
      </div>
    );
  }

  const status = task.status;
  const succeeded = status === "succeeded";
  const failed = status === "failed_permanent";
  const pending = status === "pending_recipient";
  const busy = IN_PROGRESS.has(status);

  const submitRecipients = () => {
    const emails = emailDraft
      .split(/[,，;；\s]+/)
      .map((v) => v.trim())
      .filter(Boolean);
    // 飞书 ID 只收合法形态（ou_/oc_ 前缀），脏输入直接过滤
    const feishuIds = feishuDraft
      .split(/[,，;；\s]+/)
      .map((v) => v.trim())
      .filter((v) => /^(?:ou|oc)_[A-Za-z0-9]+$/.test(v));
    if (emails.length === 0 && feishuIds.length === 0) return;
    onSupplyRecipients({
      ...(emails.length > 0 ? { emails } : {}),
      ...(feishuIds.length > 0 ? { feishuIds } : {}),
    });
    setEmailDraft("");
    setFeishuDraft("");
  };

  return (
    <div className="rounded-lg border px-4 py-2.5 text-sm">
      <div className="flex items-center gap-2">
        {busy ? (
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
        ) : succeeded ? (
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
        ) : (
          <AlertTriangle
            className={`h-4 w-4 shrink-0 ${failed ? "text-destructive" : "text-amber-500"}`}
          />
        )}
        <span className={failed ? "text-destructive" : "text-foreground"}>
          {STATUS_TEXT[status]}
        </span>
        <span className="text-muted-foreground">
          {task.volume} · {channelLabel(task.channels)}
          {task.attempts > 1 ? ` · 第 ${task.attempts} 次尝试` : ""}
        </span>
        {failed ? (
          <Button
            size="sm"
            variant="outline"
            className="ml-auto h-7 gap-1"
            onClick={onRetry}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            重试
          </Button>
        ) : null}
      </div>

      {task.lastError && (failed || status === "failed_retryable") ? (
        <p className="text-muted-foreground mt-1 text-xs">{task.lastError}</p>
      ) : null}

      {pending ? (
        <div className="mt-2 space-y-2">
          {/* 按任务实际请求的通道渲染输入：缺什么补什么，避免"只填邮箱却救不了
              缺飞书收件人"的假解决（后端 resolveRecipients 按通道分别判定） */}
          {task.channels.includes("email") ? (
            <div className="flex items-center gap-2">
              <Mail className="text-muted-foreground h-4 w-4 shrink-0" />
              <Input
                value={emailDraft}
                onChange={(e) => setEmailDraft(e.target.value)}
                placeholder="收件邮箱，多个用逗号分隔"
                className="h-8"
                onKeyDown={(e) => {
                  if (e.key === "Enter") submitRecipients();
                }}
              />
            </div>
          ) : null}
          {task.channels.includes("feishu") ? (
            <div className="flex items-center gap-2">
              <UserRound className="text-muted-foreground h-4 w-4 shrink-0" />
              <Input
                value={feishuDraft}
                onChange={(e) => setFeishuDraft(e.target.value)}
                placeholder="飞书收件人 open_id（ou_ 开头）或群 chat_id（oc_ 开头），多个用逗号分隔"
                className="h-8"
                onKeyDown={(e) => {
                  if (e.key === "Enter") submitRecipients();
                }}
              />
            </div>
          ) : null}
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              className="h-8 shrink-0"
              disabled={!emailDraft.trim() && !feishuDraft.trim()}
              onClick={submitRecipients}
            >
              继续发送
            </Button>
            <span className="text-muted-foreground text-[10px] leading-tight">
              也可以在主聊天里补充收件人信息后再点重试
            </span>
          </div>
        </div>
      ) : null}

      {error ? (
        <p className="text-destructive mt-1 text-xs">{error}</p>
      ) : null}
    </div>
  );
}
