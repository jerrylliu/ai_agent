/**
 * 磁盘分析「待处理意图」：主聊天 → 磁盘分析窗口的跨窗口传参
 *
 * 为什么用 localStorage 而不是窗口参数：
 * Tauri 打开磁盘窗口时 URL 由 Rust 固定生成（#/disk?windowMode=standalone），
 * 传参需要同时改 Rust 命令与路由解析；localStorage 同源共享，改动面更小。
 *
 * 两条消费路径（互补，缺一不可）：
 *   1. 新窗口：意图先写入、窗口后创建，窗口挂载时读一次（唯一数据源）；
 *   2. 窗口已打开：挂载读取不会再执行，主窗口通过全局事件 DISK_INTENT_EVENT
 *      立即唤醒分析窗口重新读取意图（事件不带数据，避免两份状态不一致）。
 * 不用 storage 事件：WebView2 下多窗口是否派发不可靠。
 *
 * 语义：
 *   - volume：要预选的盘符（归一化为 "C:"）；窗口侧还会校验该盘是否真实存在
 *   - autoScan：是否尝试自动开始扫描；只有管理员权限下窗口才真正执行
 *   - createdAt：60 秒过期，避免上次遗留意图在新窗口里"迟到生效"
 */
import { openDiskAnalyzerWindow } from './window';
import type { DiskDeliveryIntent, DiskReportChannel } from '@/types/disk';

const PENDING_INTENT_KEY = 'disk-analyzer-pending-intent';
const PENDING_INTENT_TTL_MS = 60_000;

/** 跨窗口唤醒事件名（主窗口 emit → 分析窗口 listen） */
export const DISK_INTENT_EVENT = 'disk-analyzer-intent';

/**
 * 用户未提盘符时的默认盘（产品约定：C 盘）。
 * 主聊天自动打开与入口卡片两个入口共用，避免各自写魔法值漂移。
 */
export const DEFAULT_DISK_VOLUME = 'C:';

export interface DiskPendingIntent {
  volume?: string;
  autoScan: boolean;
  /**
   * 深度扫描诉求（来自主聊天卡片 payload，如"深度扫描C盘"）。
   * 窗口打开后高亮「深度扫描」按钮引导用户点击（UAC 前保留一次用户手势）；
   * 管理员权限下普通扫描已是全量，无需引导。
   */
  deepScan?: boolean;
  /**
   * 扫描完成后要自动生成报告并发送（来自主聊天卡片 payload）
   *
   * 报告任务无视"自动打开"开关：没有真实扫描数据就没有报告，
   * 因此主聊天收到带 report 的卡片时总会打开窗口并自动扫描。
   */
  report?: DiskDeliveryIntent;
  createdAt: number;
}

/** 校验并归一化跨窗口带来的 report 字段（localStorage 可能被篡改/遗留旧格式） */
function normalizeReport(value: unknown): DiskDeliveryIntent | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Partial<DiskDeliveryIntent>;
  if (!Array.isArray(raw.channels)) return undefined;
  const channels = raw.channels.filter(
    (c): c is DiskReportChannel => c === 'feishu' || c === 'email',
  );
  if (channels.length === 0) return undefined;
  const clean = (list: unknown): string[] | undefined =>
    Array.isArray(list)
      ? list.filter((v): v is string => typeof v === 'string' && v.length > 0)
      : undefined;
  return {
    channels,
    explicitEmails: clean(raw.explicitEmails),
    explicitFeishuIds: clean(raw.explicitFeishuIds),
  };
}

/**
 * 归一化盘符：'c' / 'C' / 'C:' / 'C盘' / 'c:\' → 'C:'
 * 无法识别时返回 undefined（不预选盘，窗口回退到默认逻辑）
 */
export function normalizeVolume(volume?: string): string | undefined {
  if (!volume) return undefined;
  const match = volume.trim().match(/^([a-zA-Z])(?::|盘)?[\\/]?$/);
  if (!match) return undefined;
  return `${match[1].toUpperCase()}:`;
}

/** 写入待处理意图（localStorage 不可用时静默放弃，窗口仍可正常打开） */
export function writeDiskPendingIntent(intent: {
  volume?: string;
  autoScan: boolean;
  deepScan?: boolean;
  report?: DiskDeliveryIntent;
}): void {
  try {
    const payload: DiskPendingIntent = {
      volume: normalizeVolume(intent.volume),
      autoScan: intent.autoScan,
      deepScan: intent.deepScan === true ? true : undefined,
      report: normalizeReport(intent.report),
      createdAt: Date.now(),
    };
    localStorage.setItem(PENDING_INTENT_KEY, JSON.stringify(payload));
  } catch {
    // 隐私模式 / 存储配额异常：放弃预选，不影响打开窗口
  }
}

/**
 * 读取待处理意图（只读，不删除）。
 *
 * 采用"读 → 应用 → 显式清除"而不是读取即删除：
 * React StrictMode 开发环境会重复挂载组件，读取即删除会导致第二次读到 null、意图丢失；
 * 只读则天然幂等，页面在应用完（或判定不可用）后调用 clearDiskPendingIntent 清理。
 * 过期、格式非法或 localStorage 不可用时返回 null。
 */
export function readDiskPendingIntent(
  now: number = Date.now(),
): DiskPendingIntent | null {
  try {
    const raw = localStorage.getItem(PENDING_INTENT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DiskPendingIntent> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.createdAt !== 'number') return null;
    if (now - parsed.createdAt > PENDING_INTENT_TTL_MS) return null;
    return {
      volume: normalizeVolume(parsed.volume),
      autoScan: parsed.autoScan === true,
      deepScan: parsed.deepScan === true ? true : undefined,
      report: normalizeReport(parsed.report),
      createdAt: parsed.createdAt,
    };
  } catch {
    return null;
  }
}

/** 清除待处理意图（打开失败时回滚，避免残留到下一次打开） */
export function clearDiskPendingIntent(): void {
  try {
    localStorage.removeItem(PENDING_INTENT_KEY);
  } catch {
    // 忽略：没有可清理的存储
  }
}

/**
 * 写入预选意图并打开磁盘分析窗口。
 *
 * 浏览器 dev 环境 openDiskAnalyzerWindow 返回空字符串（窗口未打开），
 * 此时立即清掉刚写入的意图，避免它在下一次真正打开时被误消费。
 */
export async function openDiskAnalyzerWithIntent(intent: {
  volume?: string;
  autoScan: boolean;
  deepScan?: boolean;
  report?: DiskDeliveryIntent;
}): Promise<void> {
  writeDiskPendingIntent(intent);
  const label = await openDiskAnalyzerWindow();
  if (!label) {
    clearDiskPendingIntent();
    return;
  }
  // 窗口已打开时不会再走"挂载读取"，用全局事件让它立即重新读取意图。
  // 新建窗口时事件可能早于监听注册而丢失，由挂载读取兜底——两条路径互补。
  try {
    const { emit } = await import('@tauri-apps/api/event');
    await emit(DISK_INTENT_EVENT);
  } catch {
    // 事件总线不可用（权限异常等）：新窗口仍能通过挂载读取生效
  }
}
