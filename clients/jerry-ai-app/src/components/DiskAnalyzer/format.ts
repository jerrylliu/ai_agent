/**
 * 磁盘分析组件共享工具
 */

/** 字节数 → 人类可读字符串（B/KB/MB/GB/TB，一位小数；小于 1024B 显示整数） */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return `${value.toFixed(1)} ${units[unitIdx]}`;
}

/** 大小占比（0~100，用于详情面板进度条） */
export function sizePercent(size: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, (size / total) * 100));
}
