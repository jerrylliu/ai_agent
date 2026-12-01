/**
 * ScanControl - 扫描控制条
 *
 * 状态机：idle（选盘符发起）→ scanning（进度条 + 取消）→ ready（摘要）→ error（重试）
 * 降级提示：部分目录无法读取时显示原因（当前标准模式恒为空，保留兜底）
 *
 * 盘符选中状态由父组件托管：主聊天自动打开时会把意图里的盘符预选进来。
 */

import { AlertTriangle, Loader2, RefreshCw, ShieldCheck, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import type { DiskScanDoneEvent, DiskScanPhase } from "@/types/disk";

export interface ScanControlProps {
  volumes: string[];
  phase: DiskScanPhase;
  progress: { scanned: number; total: number };
  doneInfo: DiskScanDoneEvent | null;
  degradedReason: string | null;
  error: string | null;
  /** 正在扫描的目标（scanning 阶段显示，如 "C:"） */
  targetVolume: string;
  /** 当前选中的盘符（由父组件托管，支持外部预选） */
  selectedVolume: string;
  /** 当前进程是否管理员（null=探测中）：非管理员才显示深度扫描按钮 */
  isElevated: boolean | null;
  /** 高亮引导深度扫描：主聊天带来 deepScan 意图时点亮按钮（用户点击后由父组件熄灭） */
  highlightDeepScan?: boolean;
  onSelectVolume: (volume: string) => void;
  onStart: (volume: string) => void;
  /** 深度扫描（管理员提权）：runas 拉起提权子进程，系统保护目录可统计 */
  onStartElevated: (volume: string) => void;
  onCancel: () => void;
}

export function ScanControl({
  volumes,
  phase,
  progress,
  doneInfo,
  degradedReason,
  error,
  targetVolume,
  selectedVolume,
  isElevated,
  highlightDeepScan = false,
  onSelectVolume,
  onStart,
  onStartElevated,
  onCancel,
}: ScanControlProps) {
  // volumes 是异步探测的，初值可能不在列表里：渲染时统一回退到第一项，
  // 避免 select 的 value 与 options 不匹配导致显示空白
  const effectiveVolume = volumes.includes(selectedVolume)
    ? selectedVolume
    : (volumes[0] ?? "");

  if (phase === "scanning") {
    // total=0 表示 fs 兼容模式无法预知总条目数 → 不确定态进度条
    const percent =
      progress.total > 0 ? Math.min(99, (progress.scanned / progress.total) * 100) : null;
    return (
      <div className="flex items-center gap-3 rounded-lg border px-4 py-3">
        <Loader2 className="h-4 w-4 animate-spin text-primary" />
        <div className="min-w-0 flex-1">
          <div className="text-muted-foreground text-sm">
            正在扫描 {targetVolume || "磁盘"}...
            {percent !== null
              ? ` ${percent.toFixed(0)}%`
              : ` 已处理 ${progress.scanned.toLocaleString()} 项`}
          </div>
          <div className="bg-muted mt-2 h-1.5 overflow-hidden rounded-full">
            {percent !== null ? (
              <div
                className="bg-primary h-full transition-all duration-300"
                style={{ width: `${percent}%` }}
              />
            ) : (
              <div className="bg-primary h-full w-1/3 animate-pulse" />
            )}
          </div>
        </div>
        <Button variant="outline" size="sm" onClick={onCancel}>
          <X className="mr-1 h-3.5 w-3.5" />
          取消
        </Button>
      </div>
    );
  }

  if (phase === "error") {
    return (
      <div className="flex items-center gap-3 rounded-lg border border-red-300 bg-red-50 px-4 py-3 dark:border-red-800 dark:bg-red-950/40">
        <AlertTriangle className="h-4 w-4 shrink-0 text-red-500" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-red-600 dark:text-red-400">扫描失败</div>
          <div className="text-muted-foreground mt-0.5 text-xs break-all">{error}</div>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => onStart(effectiveVolume)}
          disabled={!effectiveVolume}
        >
          <RefreshCw className="mr-1 h-3.5 w-3.5" />
          重试
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-3">
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground text-sm">扫描目标</span>
        <select
          value={effectiveVolume}
          onChange={(e) => onSelectVolume(e.target.value)}
          className="bg-background h-8 rounded-md border px-2 text-sm"
        >
          {volumes.map((v) => (
            <option key={v} value={v}>
              {v}: 盘
            </option>
          ))}
        </select>
      </div>
      <Button
        size="sm"
        onClick={() => onStart(effectiveVolume)}
        disabled={!effectiveVolume}
      >
        <RefreshCw className="mr-1 h-3.5 w-3.5" />
        开始扫描
      </Button>
      {/* 深度扫描：仅非管理员显示（管理员下普通扫描已是全量，无需提权）。
          highlightDeepScan：主聊天"深度扫描C盘"意图带来的引导高亮 */}
      {isElevated === false && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => onStartElevated(effectiveVolume)}
          disabled={!effectiveVolume}
          className={
            highlightDeepScan
              ? "border-primary ring-primary/40 animate-pulse ring-2"
              : undefined
          }
        >
          <ShieldCheck className="mr-1 h-3.5 w-3.5" />
          深度扫描
        </Button>
      )}

      {/* 深度扫描说明：非管理员常驻展示（与按钮配套的权限语义说明）；
          引导态时强调文案 */}
      {isElevated === false && (
        <div
          className={`w-full text-[10px] leading-tight ${
            highlightDeepScan
              ? "text-primary font-medium"
              : "text-muted-foreground"
          }`}
        >
          深度扫描需要管理员权限启动：点击后会弹出系统确认窗口（UAC），可完整统计系统保护目录（红色虚线块）。普通扫描即可查看大部分文件。
        </div>
      )}

      {phase === "ready" && doneInfo && (
        <div className="text-muted-foreground text-xs">
          <div>
            {doneInfo.totalFiles.toLocaleString()} 个文件 ·{" "}
            {doneInfo.totalDirs.toLocaleString()} 个目录
            {doneInfo.mode === "native"
              ? " · 标准模式"
              : doneInfo.mode === "elevated"
                ? " · 深度模式（管理员）"
                : " · 兼容模式"}
          </div>
          <div className="text-muted-foreground/70 mt-0.5 text-[10px] leading-tight">
            大小按磁盘占用统计；硬链接文件只计一次，总计不超过磁盘容量
          </div>
          {(doneInfo.inaccessibleDirs ?? 0) > 0 && (
            <div
              className="mt-0.5 max-w-[460px] text-[10px] leading-tight text-amber-600 dark:text-amber-400"
              title="这些目录属于系统保护区（System Volume Information / 系统还原点 / 其他用户目录等），普通权限无法读取，因此合计会小于系统显示的已用空间"
            >
              {doneInfo.inaccessibleDirs} 个目录因权限无法读取，其占用未计入
              {doneInfo.isElevated === false && "（以管理员身份运行可读取）"}
            </div>
          )}
        </div>
      )}
      {degradedReason && (
        <div className="flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400">
          <AlertTriangle className="h-3.5 w-3.5" />
          <span className="max-w-[420px] truncate" title={degradedReason}>
            部分目录无法读取，统计结果可能偏小
          </span>
        </div>
      )}
    </div>
  );
}
