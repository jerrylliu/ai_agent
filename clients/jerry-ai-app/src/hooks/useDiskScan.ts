/**
 * useDiskScan - 磁盘空间分析 Hook（仅 Tauri 桌面端有效）
 *
 * 数据链路：
 *   invoke('scan_volume') → Rust 后台线程（Windows 原生批量枚举，大小与资源管理器同口径）
 *   → disk-scan-progress / done / error 事件推送进度
 *   → invoke('get_children', { frn }) 懒加载某一层的直接子项（带前端缓存）
 *
 * 设计要点：
 * - Rust 侧持有全量索引（几十万条），前端只按需拉取当前层——避免大 JSON 撑爆 WebView
 * - 面包屑用 frn 栈维护，下钻即 push、回退即截断
 * - 非 Tauri 环境 / 移动端（命令返回 Err）：available=false，上层直接不渲染入口
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { isTauri } from "@/lib/window";
import type {
  DiskCrumb,
  DiskNode,
  DiskScanDoneEvent,
  DiskScanErrorEvent,
  DiskScanPhase,
  DiskScanProgressEvent,
} from "@/types/disk";

/** NTFS 卷根目录 frn（规范固定值） */
export const DISK_ROOT_FRN = 5;

/**
 * 生成扫描会话令牌。
 *
 * 后端所有与扫描结果相关的缓存（解释 / 报告 / 身份识别）都以它为边界：
 * 每次扫描都是全新令牌 → 缓存必然失效，不会把上一次扫描的结论套到新数据上。
 * 不用自增 scanId 是因为它只在客户端内递增，重启后会重复。
 */
function newScanToken(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Hook 返回值 */
export interface UseDiskScanResult {
  /** true = 当前环境支持磁盘分析（应渲染入口） */
  available: boolean;
  /** 本机盘符列表（如 ["C", "D"]） */
  volumes: string[];
  /** 当前扫描阶段 */
  phase: DiskScanPhase;
  /** 扫描进度（scanning 阶段有意义） */
  progress: { scanned: number; total: number };
  /** 实际使用的扫描模式（ready 后有值；null=MFT 不可用已降级） */
  degradedReason: string | null;
  /** 扫描完成摘要（ready 后有值） */
  doneInfo: DiskScanDoneEvent | null;
  /** 扫描会话序号（每次扫描完成 +1）：frn 只在本会话内有效，用于下游缓存失效 */
  scanId: number;
  /** 扫描会话令牌（每次扫描重新生成、全局唯一）：后端缓存以它为边界 */
  scanToken: string;
  /** 错误信息（error 阶段） */
  error: string | null;
  /** 当前层直接子项（面包屑栈顶的 children） */
  children: DiskNode[];
  childrenLoading: boolean;
  /** 面包屑栈（首项固定为卷根） */
  crumbs: DiskCrumb[];
  /** 发起扫描 */
  startScan: (volume: string) => Promise<void>;
  /**
   * 深度扫描（管理员提权）：runas 拉起提权子进程执行，系统保护目录可统计。
   * 事件链路与 startScan 完全相同；UAC 被拒时进入 error 态。
   */
  startElevatedScan: (volume: string) => Promise<void>;
  /** 取消扫描 */
  cancelScan: () => Promise<void>;
  /** 下钻到子目录 */
  drillDown: (node: DiskNode) => Promise<void>;
  /** 跳转面包屑某层（index 为目标层级下标） */
  jumpTo: (index: number) => Promise<void>;
  /** 取节点的完整路径（AI 解释用） */
  getNodePath: (frn: number) => Promise<string>;
}

export function useDiskScan(): UseDiskScanResult {
  const [available, setAvailable] = useState(false);
  const [volumes, setVolumes] = useState<string[]>([]);
  const [phase, setPhase] = useState<DiskScanPhase>("idle");
  const [progress, setProgress] = useState({ scanned: 0, total: 0 });
  const [degradedReason, setDegradedReason] = useState<string | null>(null);
  const [doneInfo, setDoneInfo] = useState<DiskScanDoneEvent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [children, setChildren] = useState<DiskNode[]>([]);
  const [childrenLoading, setChildrenLoading] = useState(false);
  const [crumbs, setCrumbs] = useState<DiskCrumb[]>([]);
  // 扫描会话序号：frn 在每次扫描时重新分配，下游按 frn 做的缓存必须随之失效
  const [scanId, setScanId] = useState(0);
  // 扫描会话令牌：作为后端缓存的边界。scanId 只在客户端内递增、重启后会重复，
  // 只靠它无法保证"每次扫描都是新的"，所以用带时间戳的全局唯一值。
  const [scanToken, setScanToken] = useState<string>(() => newScanToken());

  // 子项缓存：frn → 直接子项列表（扫描会话内有效，重新扫描时清空）
  const childrenCacheRef = useRef<Map<number, DiskNode[]>>(new Map());
  // 面包屑顶层的 frn（加载子项时用，避免闭包过期）
  const currentFrnRef = useRef<number>(DISK_ROOT_FRN);

  useEffect(() => {
    if (!isTauri()) return; // 浏览器/非 Tauri 环境：直接不启用

    let disposed = false;
    const unlistenFns: Array<() => void> = [];

    (async () => {
      // 动态 import：Web 构建下 @tauri-apps/api 不进主包
      const { invoke } = await import("@tauri-apps/api/core");
      const { listen } = await import("@tauri-apps/api/event");

      // 能力探测：移动端命令返回 Err → 不渲染入口
      try {
        const drives = await invoke<string[]>("get_volumes");
        if (disposed) return;
        setAvailable(true);
        setVolumes(drives);
      } catch {
        if (!disposed) setAvailable(false);
        return;
      }

      // 状态恢复：扫描仍在后台跑时窗口被关过（Rust 会话与提权子进程不会随
      // 窗口退出），重开窗口必须接回正在跑的扫描，否则 UI 显示 idle 而
      // invoke('scan_volume') 会被并发保护打成 error——UI 与主进程脱节。
      try {
        const status = await invoke<{
          phase: "idle" | "scanning" | "ready" | "error";
          volume: string;
          scanned: number;
          total: number;
          error: string | null;
        }>("get_scan_status");
        if (disposed) return;
        if (status.phase === "scanning") {
          setPhase("scanning");
          setProgress({ scanned: status.scanned, total: status.total });
          // 面包屑按恢复的盘符预置（volume 形如 "C:"）
          const volume = status.volume.replace(/:$/, "");
          if (volume) {
            setCrumbs([{ frn: DISK_ROOT_FRN, name: `${volume}:` }]);
            currentFrnRef.current = DISK_ROOT_FRN;
          }
        } else if (status.phase === "error" && status.error) {
          setPhase("error");
          setError(status.error);
        } else if (status.phase === "ready") {
          // 会话已完成但本窗口未见过 done 事件：直接拉索引接回
          setPhase("ready");
          const volume = status.volume.replace(/:$/, "");
          childrenCacheRef.current = new Map();
          setScanId((v) => v + 1);
          setCrumbs([{ frn: DISK_ROOT_FRN, name: status.volume || `${volume}:` }]);
          currentFrnRef.current = DISK_ROOT_FRN;
          void loadChildren(DISK_ROOT_FRN);
        }
        // idle：全新窗口，无需处理
      } catch {
        // get_scan_status 失败（旧版本后端等）：按全新窗口处理，不阻塞初始化
      }

      // 订阅扫描进度事件。
      // 每个 listen resolve 后立即检查 disposed：StrictMode 双挂载时 cleanup
      // 可能在全部 await 完成之前跑完，若只依赖 cleanup 里的 unlistenFns 数组
      // 会永久泄漏监听器（先卸载后注册、无人再解绑）。
      const track = (un: () => void): void => {
        if (disposed) un();
        else unlistenFns.push(un);
      };
      const un1 = await listen<DiskScanProgressEvent>("disk-scan-progress", (e) => {
        if (disposed) return;
        setProgress({ scanned: e.payload.scanned, total: e.payload.total });
        if (e.payload.degraded && e.payload.message) {
          setDegradedReason(e.payload.message);
        }
      });
      track(un1);
      const un2 = await listen<DiskScanDoneEvent>("disk-scan-done", (e) => {
        if (disposed) return;
        setPhase("ready");
        setDoneInfo(e.payload);
        setDegradedReason(e.payload.degradedReason);
        // 重置浏览状态到卷根
        childrenCacheRef.current = new Map();
        setScanId((v) => v + 1);
        setCrumbs([{ frn: DISK_ROOT_FRN, name: e.payload.volume }]);
        currentFrnRef.current = DISK_ROOT_FRN;
        void loadChildren(DISK_ROOT_FRN);
      });
      track(un2);
      const un3 = await listen<DiskScanErrorEvent>("disk-scan-error", (e) => {
        if (disposed) return;
        if (e.payload.cancelled) {
          setPhase("idle"); // 用户主动取消回到初始态
        } else {
          setPhase("error");
          setError(e.payload.message);
        }
      });
      track(un3);
    })();

    return () => {
      disposed = true;
      unlistenFns.forEach((fn) => fn());
    };
    // loadChildren 稳定引用（useCallback 空依赖），无需加入依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 拉取某 frn 的直接子项（带缓存） */
  const loadChildren = useCallback(async (frn: number) => {
    const cached = childrenCacheRef.current.get(frn);
    if (cached) {
      setChildren(cached);
      return;
    }
    setChildrenLoading(true);
    // 立刻清空：下钻瞬间 crumbs 已指向新目录，若继续保留上一层的子项，
    // 详情面板会把旧目录的子项名/总量当成新目录的数据发给 AI
    setChildren([]);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const nodes = await invoke<DiskNode[]>("get_children", { frn });
      childrenCacheRef.current.set(frn, nodes);
      setChildren(nodes);
    } catch (err) {
      // 拉取失败时清空列表：残留上一层的子项会让用户以为下钻没生效
      setChildren([]);
      console.error("[useDiskScan] 加载子项失败", err);
    } finally {
      setChildrenLoading(false);
    }
  }, []);

  const startScan = useCallback(async (volume: string) => {
    setPhase("scanning");
    setError(null);
    setDegradedReason(null);
    setDoneInfo(null);
    setProgress({ scanned: 0, total: 0 });
    // 新扫描一开始就换令牌：旧树上的缓存结论立即作废，扫描失败也不会被误用
    setScanToken(newScanToken());
    childrenCacheRef.current = new Map();
    setChildren([]);
    // 带上冒号，扫描中与扫描完成后显示的目标名一致（done 事件返回的也是 "C:"）
    setCrumbs([{ frn: DISK_ROOT_FRN, name: `${volume}:` }]);
    currentFrnRef.current = DISK_ROOT_FRN;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("scan_volume", { path: `${volume}:` });
    } catch (err) {
      // 并发扫描被拒等：恢复成错误态，避免 UI 永远停在 scanning
      setPhase("error");
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  /**
   * 深度扫描：与 startScan 同一套 phase/事件状态机，仅 invoke 目标不同。
   * Rust 侧轮询提权子进程的交接文件后发同名事件，前端无需额外处理。
   */
  const startElevatedScan = useCallback(async (volume: string) => {
    setPhase("scanning");
    setError(null);
    setDegradedReason(null);
    setDoneInfo(null);
    setProgress({ scanned: 0, total: 0 });
    setScanToken(newScanToken());
    childrenCacheRef.current = new Map();
    setChildren([]);
    setCrumbs([{ frn: DISK_ROOT_FRN, name: `${volume}:` }]);
    currentFrnRef.current = DISK_ROOT_FRN;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("start_elevated_scan", { volume: `${volume}:` });
    } catch (err) {
      // UAC 被拒 / 并发扫描被拒：恢复错误态，避免 UI 永远停在 scanning
      setPhase("error");
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const cancelScan = useCallback(async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("cancel_scan");
    } catch (err) {
      // 取消命令本身失败（后端异常等）必须可见：否则 UI 停在 scanning 且无解释
      setPhase("error");
      setError(
        `取消扫描失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }, []);

  const drillDown = useCallback(
    async (node: DiskNode) => {
      if (!node.isDir) return;
      currentFrnRef.current = node.frn;
      setCrumbs((prev) => [...prev, { frn: node.frn, name: node.name }]);
      await loadChildren(node.frn);
    },
    [loadChildren],
  );

  const jumpTo = useCallback(
    async (index: number) => {
      // 不在 setState 更新函数里做副作用：StrictMode 会重复调用更新函数，
      // 导致 loadChildren 被触发两次（多余的一次会覆盖加载态）
      const next = crumbs.slice(0, index + 1);
      const target = next[next.length - 1];
      if (!target) return;
      currentFrnRef.current = target.frn;
      setCrumbs(next);
      await loadChildren(target.frn);
    },
    [crumbs, loadChildren],
  );

  const getNodePath = useCallback(async (frn: number): Promise<string> => {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<string>("get_node_path", { frn });
  }, []);

  return {
    available,
    volumes,
    phase,
    progress,
    degradedReason,
    doneInfo,
    scanId,
    scanToken,
    error,
    children,
    childrenLoading,
    crumbs,
    startScan,
    startElevatedScan,
    cancelScan,
    drillDown,
    jumpTo,
    getNodePath,
  };
}
