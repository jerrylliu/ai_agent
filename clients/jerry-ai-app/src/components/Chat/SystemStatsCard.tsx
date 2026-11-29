import { MemoryStick, Cpu } from "lucide-react";

import { useSystemStats } from "@/hooks/useSystemStats";
import { useTheme } from "@/hooks/useTheme";

/**
 * SystemStatsCard - 欢迎页系统状态数字小卡片（仅桌面端）
 *
 * 显示电脑内存 / CPU 占用：数字 + 迷你进度条，点击数字区无操作（纯展示）。
 * - 数据源：useSystemStats（Tauri invoke → Rust sysinfo），非 Tauri 环境
 *   或移动端 available=false，组件直接返回 null（浏览器 dev / App 端不渲染）
 * - 主题适配：light / dark 用 Tailwind dark: 变体；cyberpunk 在 dark 基础上
 *   叠加专属强调色（青色读数 + 发光边），与赛博主题观感一致
 * - 占用告警：内存或 CPU ≥ 85% 时读数转红（三主题统一的警示语义）
 */

/** 占用告警阈值（%） */
const ALERT_THRESHOLD = 85;

export function SystemStatsCard() {
  const { available, stats } = useSystemStats();
  const { theme } = useTheme();
  const isCyber = theme === "cyberpunk";

  // 非 Tauri 桌面环境（浏览器 / App 端）：不渲染
  if (!available || !stats) return null;

  const memAlert = stats.memPercent >= ALERT_THRESHOLD;
  const cpuAlert = stats.cpuPercent >= ALERT_THRESHOLD;

  // 强调色（正常态读数/进度条）：三主题各配一档
  const accentText = isCyber
    ? "text-cyan-300"
    : "text-blue-600 dark:text-blue-400";
  const accentBar = isCyber ? "bg-cyan-400" : "bg-blue-500 dark:bg-blue-400";
  // 赛博主题专属：卡片描边带轻微青色发光感
  const cyberGlow = isCyber
    ? "border-cyan-400/30 shadow-[0_0_10px_rgba(34,211,238,0.15)]"
    : "";

  return (
    <div
      className={`flex items-center gap-3 px-3.5 py-2 rounded-xl border bg-white/60 dark:bg-slate-800/60 backdrop-blur-sm text-xs mb-4 pointer-events-auto ${cyberGlow} border-gray-200 dark:border-slate-600`}
    >
      {/* 内存 */}
      <div className="flex items-center gap-1.5">
        <MemoryStick
          className={`h-3.5 w-3.5 ${memAlert ? "text-red-500" : "text-gray-500 dark:text-gray-400"}`}
        />
        <span
          className={`font-mono font-medium tabular-nums ${memAlert ? "text-red-500" : accentText}`}
        >
          {stats.memPercent.toFixed(1)}%
        </span>
        <span className="text-gray-500 dark:text-gray-400 tabular-nums">
          {stats.memUsedGb.toFixed(1)}/{stats.memTotalGb.toFixed(0)}GB
        </span>
        {/* 迷你进度条 */}
        <div className="w-16 h-1.5 rounded-full bg-gray-200 dark:bg-slate-700 overflow-hidden">
          <div
            className={`h-full rounded-full transition-[width] duration-500 ${memAlert ? "bg-red-500" : accentBar}`}
            style={{ width: `${Math.min(stats.memPercent, 100)}%` }}
          />
        </div>
      </div>

      {/* 分隔线 */}
      <div className="w-px h-4 bg-gray-200 dark:bg-slate-600" />

      {/* CPU */}
      <div className="flex items-center gap-1.5">
        <Cpu
          className={`h-3.5 w-3.5 ${cpuAlert ? "text-red-500" : "text-gray-500 dark:text-gray-400"}`}
        />
        <span
          className={`font-mono font-medium tabular-nums ${cpuAlert ? "text-red-500" : accentText}`}
        >
          {stats.cpuPercent.toFixed(1)}%
        </span>
        <div className="w-10 h-1.5 rounded-full bg-gray-200 dark:bg-slate-700 overflow-hidden">
          <div
            className={`h-full rounded-full transition-[width] duration-500 ${cpuAlert ? "bg-red-500" : accentBar}`}
            style={{ width: `${Math.min(stats.cpuPercent, 100)}%` }}
          />
        </div>
      </div>
    </div>
  );
}
