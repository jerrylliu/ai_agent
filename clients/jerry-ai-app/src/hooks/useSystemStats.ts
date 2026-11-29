/**
 * useSystemStats - 电脑内存/CPU 占用轮询 Hook（仅 Tauri 桌面端有效）
 *
 * 数据链路：invoke('get_system_stats') → Rust sysinfo 采集 → 轮询返回。
 * - 非 Tauri 环境（浏览器 dev）或移动端（命令返回 Err）：available=false，
 *   组件据此不渲染卡片——移动端无"这台电脑"语义，桌面浏览器无命令。
 * - 轮询间隔 4s：内存变化缓慢，无需事件推送这种重方案；
 *   页面不可见时暂停轮询（visibilitychange），恢复时立即刷新一次。
 */

import { useEffect, useRef, useState } from "react";

import { isTauri } from "@/lib/window";

/** 系统状态快照（Rust get_system_stats 返回） */
export interface SystemStats {
  /** 物理内存总量（GB） */
  memTotalGb: number;
  /** 已用内存（GB） */
  memUsedGb: number;
  /** 内存占用百分比（0~100，一位小数） */
  memPercent: number;
  /** 全局 CPU 占用百分比（0~100，一位小数） */
  cpuPercent: number;
}

/** 轮询间隔（毫秒） */
const POLL_INTERVAL_MS = 4000;

/** Hook 返回值 */
export interface UseSystemStatsResult {
  /** true = 当前环境可采集系统信息（应渲染卡片） */
  available: boolean;
  /** 最新一次采集成功的数据（null = 尚未采到/采集失败） */
  stats: SystemStats | null;
}

export function useSystemStats(): UseSystemStatsResult {
  const [available, setAvailable] = useState(false);
  const [stats, setStats] = useState<SystemStats | null>(null);
  // available 只做环境/能力判定，失败后不再反复探测：记录已判定标记
  const settledRef = useRef(false);

  useEffect(() => {
    if (!isTauri()) return; // 浏览器/非 Tauri 环境：直接不启用

    let running = true;
    let timer: ReturnType<typeof setInterval> | null = null;

    const fetchOnce = async () => {
      try {
        // 动态 import：Web 构建下 @tauri-apps/api 不进主包
        const { invoke } = await import("@tauri-apps/api/core");
        const data = await invoke<SystemStats>("get_system_stats");
        if (!running) return;
        settledRef.current = true;
        setAvailable(true);
        setStats(data);
      } catch {
        // 移动端（命令 Err）或异常：能力不可用，停止轮询并隐藏卡片
        if (!running) return;
        settledRef.current = true;
        setAvailable(false);
        setStats(null);
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      }
    };

    const start = () => {
      if (!running || timer) return;
      void fetchOnce();
      timer = setInterval(() => void fetchOnce(), POLL_INTERVAL_MS);
    };
    const stop = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };

    // 页面不可见暂停轮询（后台窗口无意义），可见时恢复并立即刷新
    const onVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        start();
      }
    };

    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      running = false;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // settledRef 为 ref，非响应式依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { available, stats };
}
