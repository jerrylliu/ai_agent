/**
 * DiskAnalyzerPage - 磁盘空间分析独立窗口页面
 *
 * 数据链路：useDiskScan（Rust MFT/fs 扫描 + get_children 懒加载）
 * → TreemapView 渲染当前层 → 点击下钻/选中 → DetailPanel 展示 AI 解释。
 *
 * 环境：仅桌面端独立窗口（#/disk?windowMode=standalone）。
 * 非 Tauri 环境显示占位提示（Web dev 下 useDiskScan.available=false）。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, HardDrive } from "lucide-react";

import { Breadcrumb, DeliveryStatusBar, DetailPanel, ScanControl, TreemapView } from "@/components/DiskAnalyzer";
import { useDiskDelivery } from "@/hooks/useDiskDelivery";
import { DISK_ROOT_FRN, useDiskScan } from "@/hooks/useDiskScan";
import { buildClientTaskId, buildDiskDigest } from "@/lib/disk-digest";
import {
  DEFAULT_DISK_VOLUME,
  DISK_INTENT_EVENT,
  clearDiskPendingIntent,
  readDiskPendingIntent,
  type DiskPendingIntent,
} from "@/lib/disk-intent";
import { isTauri } from "@/lib/window";
import type {
  DiskDeliveryIntent,
  DiskNode,
  DiskScanDoneEvent,
} from "@/types/disk";

export default function DiskAnalyzerPage() {
  const scan = useDiskScan();
  const [selected, setSelected] = useState<DiskNode | null>(null);
  const [selectedVolume, setSelectedVolume] = useState("");
  // 主聊天写入的预选意图（挂载时读一次；窗口已打开时靠轮询补读）
  const [pendingIntent, setPendingIntent] = useState<DiskPendingIntent | null>(null);
  // 已入队的意图时间戳：挂载读取与轮询可能读到同一份意图，保证只 setState 一次
  const queuedIntentAtRef = useRef(0);
  // 已处理的意图时间戳：phase / volumes 变化会让应用 effect 重跑，避免同一意图重复扫描
  const appliedIntentAtRef = useRef(0);
  const [autoScanNotice, setAutoScanNotice] = useState<string | null>(null);
  // 当前进程是否管理员（null=探测中）：控制深度扫描按钮显隐
  const [isElevated, setIsElevated] = useState<boolean | null>(null);
  // 深度扫描引导：主聊天带来 deepScan 意图且非管理员时高亮「深度扫描」按钮
  //（UAC 前保留一次用户手势；管理员下普通扫描已是全量，无需引导）
  const [deepScanHint, setDeepScanHint] = useState(false);

  // 管理员权限探测（挂载时一次）：手动打开窗口也要能显示/隐藏深度扫描按钮
  useEffect(() => {
    if (!isTauri()) return;
    void (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        setIsElevated(await invoke<boolean>("disk_is_elevated"));
      } catch {
        setIsElevated(false);
      }
    })();
  }, []);

  // ==================== 报告交付任务 ====================

  const delivery = useDiskDelivery();
  // 报告诉求（来自主聊天卡片）。核心不变式：一次诉求 = 一次发送——
  // 任务创建成功即解除武装，之后用户手动重扫/换盘都不会再自动外发报告；
  // 重新武装只能来自主聊天新的卡片意图。
  const reportIntentRef = useRef<DiskDeliveryIntent | null>(null);
  // 武装时的扫描序号：必须是它之后完成的新扫描才可作为报告数据源，
  // 防止窗口里已有的旧扫描结果被误当成"本次扫描"
  const reportArmScanIdRef = useRef(0);
  // 武装时的目标盘符（字母）：不同盘的扫描结果不能冒充报告数据源
  const reportArmVolumeRef = useRef("");
  // 最近一次提交尝试（提交成功前保留）：失败时状态条"重试"据此重跑，
  // 避免摘要构建失败被静默吞掉、发送诉求无声终结
  const lastReportAttemptRef = useRef<{
    done: DiskScanDoneEvent;
    token: string;
  } | null>(null);
  // 已提交过报告的 scanToken：同一 token 在 effect 重跑时只触发一次提交
  //（后端幂等兜底，但避免无谓请求）
  const submittedReportTokenRef = useRef("");
  // getNodePath 每次渲染是新函数，异步管线经 ref 取最新引用
  const getNodePathRef = useRef(scan.getNodePath);
  useEffect(() => {
    getNodePathRef.current = scan.getNodePath;
  }, [scan.getNodePath]);

  /** 报告提交管线：卷根取数 → 构建摘要 → 建任务。失败可见、可重试。 */
  const runReportSubmit = useCallback(
    async (done: DiskScanDoneEvent, token: string) => {
      const intent = reportIntentRef.current;
      if (!intent) return;
      submittedReportTokenRef.current = token;
      try {
        // 固定从卷根取数：即使用户此刻已下钻，报告口径仍是整盘
        const { invoke } = await import("@tauri-apps/api/core");
        const rootChildren = await invoke<DiskNode[]>("get_children", {
          frn: DISK_ROOT_FRN,
        });
        const digest = await buildDiskDigest({
          clientTaskId: buildClientTaskId(token),
          volume: done.volume,
          scanToken: token,
          done,
          rootChildren,
          delivery: intent,
          getNodePath: getNodePathRef.current,
        });
        await delivery.submit(digest);
        // 任务创建成功 → 解除武装。此后任何重扫都不会再自动发送。
        reportIntentRef.current = null;
        lastReportAttemptRef.current = null;
      } catch (err) {
        // 失败不清 token：允许状态条"重试"重跑同一份扫描结果
        submittedReportTokenRef.current = "";
        lastReportAttemptRef.current = { done, token };
        delivery.reportError(
          err instanceof Error ? err.message : "构建扫描摘要失败",
        );
      }
    },
    [delivery.submit, delivery.reportError],
  );

  // 收到新的报告诉求：武装（记录目标盘符与扫描序号），清空旧任务状态
  useEffect(() => {
    if (!pendingIntent?.report) return;
    reportIntentRef.current = pendingIntent.report;
    reportArmScanIdRef.current = scan.scanId;
    reportArmVolumeRef.current = (
      pendingIntent.volume ?? DEFAULT_DISK_VOLUME
    ).charAt(0).toUpperCase();
    submittedReportTokenRef.current = "";
    lastReportAttemptRef.current = null;
    delivery.reset();
    // delivery 是每次渲染的新对象，不能进依赖；reset 只做 setState，重复调用无副作用
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingIntent]);

  // 扫描完成 → 匹配武装条件 → 提交交付任务（后端生成报告/PDF 并发送）
  useEffect(() => {
    if (!reportIntentRef.current) return;
    if (scan.phase !== "ready" || !scan.doneInfo) return;
    // 只接受武装之后完成的新扫描
    if (scan.scanId === reportArmScanIdRef.current) return;
    // 盘符必须与武装时一致：正在扫别的盘时，它的结果不能替目标盘发报告
    if (
      scan.doneInfo.volume.charAt(0).toUpperCase() !==
      reportArmVolumeRef.current
    ) {
      return;
    }
    const token = scan.scanToken;
    if (!token || submittedReportTokenRef.current === token) return;
    void runReportSubmit(scan.doneInfo, token);
  }, [scan.phase, scan.doneInfo, scan.scanId, scan.scanToken, runReportSubmit]);

  /**
   * 读取并排队一个待处理意图（同一 createdAt 只排一次）。
   * 只碰 ref 与 setState，故空依赖即可保持稳定。
   */
  const queueIntent = useCallback((intent: DiskPendingIntent | null) => {
    if (!intent || intent.createdAt === queuedIntentAtRef.current) return;
    queuedIntentAtRef.current = intent.createdAt;
    setPendingIntent(intent);
  }, []);

  // 新窗口场景：意图写入后窗口才创建，挂载时读一次即可
  useEffect(() => {
    queueIntent(readDiskPendingIntent());
  }, [queueIntent]);

  // 窗口已打开场景：主聊天再次写入意图后通过全局事件立即唤醒，不需要轮询。
  // 新窗口场景事件可能早于监听注册而丢失，由上面的挂载读取兜底。
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        const un = await listen(DISK_INTENT_EVENT, () => {
          // 事件只是信号，数据唯一来源仍是 localStorage；读取即幂等
          queueIntent(readDiskPendingIntent());
        });
        if (disposed) un();
        else unlisten = un;
      } catch {
        // 非 Tauri 环境没有事件总线：挂载读取已覆盖新窗口场景
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [queueIntent]);

  // 盘符列表异步到达后：校验意图盘符 → 预选 → 仅管理员自动开始扫描
  useEffect(() => {
    if (!pendingIntent) return;
    // 盘符列表尚未探测完成，等它到达再校验
    if (scan.volumes.length === 0) return;
    if (appliedIntentAtRef.current === pendingIntent.createdAt) return;
    appliedIntentAtRef.current = pendingIntent.createdAt;

    // 意图未提盘符时默认 C 盘（产品约定，共享常量）；C 盘不存在则停在手动选择
    // 注意：get_volumes 返回的是字母数组（["C","D"]），不能直接用 "C:" 比较
    const desired = (
      pendingIntent.volume ?? DEFAULT_DISK_VOLUME
    ).charAt(0).toUpperCase();
    if (!scan.volumes.map((v) => v.toUpperCase()).includes(desired)) {
      setAutoScanNotice(
        `未找到 ${desired} 盘（可用：${scan.volumes.join("、")}），请手动选择后再扫描`,
      );
      clearDiskPendingIntent();
      return;
    }

    setSelectedVolume(desired);
    // 深度扫描诉求：非管理员时高亮引导（管理员下普通扫描已是全量，无需提权）
    if (pendingIntent.deepScan) {
      setDeepScanHint(true);
    }
    // 报告诉求必须扫描（没有真实数据就没有报告），因此无视"是否自动扫描"的开关
    if (!pendingIntent.autoScan && !pendingIntent.report) {
      clearDiskPendingIntent();
      return;
    }

    // 正在扫描时不能重启：Rust 侧并发保护会直接返回"已有扫描任务正在进行"，
    // UI 会被打成 error 态。这里只更新预选，等当前扫描结束由用户决定。
    if (scan.phase === "scanning") {
      const current = scan.crumbs[0]?.name ?? "";
      if (
        pendingIntent.report &&
        current.toUpperCase() === `${desired}:`
      ) {
        // 正在扫的正是目标盘：本次结果即可作为报告数据源，等它跑完
        clearDiskPendingIntent();
        setAutoScanNotice(`正在扫描 ${current}，完成后会自动生成报告并发送`);
        return;
      }
      clearDiskPendingIntent();
      setAutoScanNotice(`已预选 ${desired}，但当前正在扫描，结束后可点击「开始扫描」`);
      return;
    }

    // 先清除意图再做异步权限探测：避免轮询反复读到同一份意图
    clearDiskPendingIntent();

    // 仅管理员权限自动开始扫描：非管理员停在"已选盘、等待用户点击"，
    // 由用户在普通扫描与深度扫描（提权）之间自行选择，不能擅自触发全盘遍历。
    void (async () => {
      try {
        // 动态 import：本页会被 App.tsx 静态引入，静态导入 @tauri-apps/api
        // 会让它进入 Web 构建主包（与 useDiskScan 的动态加载策略保持一致）
        const { invoke } = await import("@tauri-apps/api/core");
        const elevated = await invoke<boolean>("disk_is_elevated");
        setIsElevated(elevated);
        if (elevated) {
          void scan.startScan(desired);
        } else {
          setAutoScanNotice(
            `已选中 ${desired}。当前未以管理员运行：普通扫描无法统计系统保护目录（红色虚线块），需要完整分析可点击「深度扫描」`,
          );
          // 用户点名了深度扫描：引导高亮
          if (pendingIntent.deepScan) {
            setDeepScanHint(true);
          }
        }
      } catch {
        setAutoScanNotice(`已选中 ${desired}，但无法检测管理员权限，请点击「开始扫描」`);
      }
    })();

    // scan.startScan 每次渲染都是新函数，不能放进依赖，否则会重复触发；
    // appliedIntentAtRef 已保证同一份意图只处理一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingIntent, scan.volumes, scan.phase]);

  const handleDrill = (node: DiskNode) => {
    setSelected(null); // 下钻后清除选中，回到整体视图
    void scan.drillDown(node);
  };

  const handleJump = (index: number) => {
    setSelected(null);
    void scan.jumpTo(index);
  };

  if (!scan.available) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-muted-foreground flex flex-col items-center gap-2">
          <HardDrive className="h-8 w-8" />
          <p className="text-sm">磁盘空间分析仅桌面端支持</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col gap-3 overflow-hidden p-4">
      <ScanControl
        volumes={scan.volumes}
        phase={scan.phase}
        progress={scan.progress}
        doneInfo={scan.doneInfo}
        degradedReason={scan.degradedReason}
        error={scan.error}
        targetVolume={scan.crumbs[0]?.name ?? ""}
        selectedVolume={selectedVolume}
        onSelectVolume={(v) => {
          // 用户手动改动后，自动打开的提示（如"非管理员需手动开始"）已过期
          setAutoScanNotice(null);
          setDeepScanHint(false);
          setSelectedVolume(v);
        }}
        onStart={(v) => {
          setAutoScanNotice(null);
          setDeepScanHint(false); // 用户改走普通扫描，引导不再成立
          void scan.startScan(v);
        }}
        onStartElevated={(v) => {
          setAutoScanNotice(null);
          setDeepScanHint(false); // 用户已响应引导，高亮即消失
          void scan.startElevatedScan(v);
        }}
        isElevated={isElevated}
        highlightDeepScan={deepScanHint}
        onCancel={() => void scan.cancelScan()}
      />

      {autoScanNotice && (
        <div className="flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="break-words">{autoScanNotice}</span>
        </div>
      )}

      {/* 交付状态条：跟随任务/提交过程存在，而不是绑在 pendingIntent 上——
          意图消费后 state 不清空靠的是巧合，窗口重开 state 即丢失；
          任务 ID 已持久化（useDiskDelivery），重开窗口能接回正在跑的任务 */}
      {(delivery.task || delivery.submitting || delivery.error || pendingIntent?.report) && (
        <DeliveryStatusBar
          task={delivery.task}
          submitting={delivery.submitting}
          error={delivery.error}
          onRetry={() => {
            // 有任务 → 后端重试；无任务（摘要构建/提交失败）→ 用同一份扫描结果重跑提交管线
            if (delivery.task) {
              void delivery.retry();
              return;
            }
            const attempt = lastReportAttemptRef.current;
            if (attempt) void runReportSubmit(attempt.done, attempt.token);
          }}
          onSupplyRecipients={(input) => void delivery.addRecipients(input)}
        />
      )}

      {scan.phase === "ready" && (
        <>
          <Breadcrumb crumbs={scan.crumbs} onJump={handleJump} />
          <div className="flex min-h-0 flex-1 gap-3">
            {/* 左：Treemap 主视图 */}
            <div className="bg-muted/20 min-w-0 flex-1 overflow-hidden rounded-lg border">
              {scan.childrenLoading ? (
                <div className="text-muted-foreground flex h-full items-center justify-center text-sm">
                  加载子项中...
                </div>
              ) : scan.children.length === 0 ? (
                <div className="text-muted-foreground flex h-full flex-col items-center justify-center gap-1 text-sm">
                  <span>此目录为空，或没有可读取的子项</span>
                  <span className="text-muted-foreground/60 text-xs">
                    权限受限的系统目录（红虚线块）内部无法展开
                  </span>
                </div>
              ) : (
                <TreemapView
                  nodes={scan.children}
                  onDrill={handleDrill}
                  onSelect={setSelected}
                />
              )}
            </div>

            {/* 右：详情 + AI 面板 */}
            <div className="bg-background w-80 shrink-0 overflow-hidden rounded-lg border">
              <DetailPanel
                selected={selected}
                currentChildren={scan.children}
                childrenLoading={scan.childrenLoading}
                crumbs={scan.crumbs}
                getNodePath={scan.getNodePath}
                scanId={scan.scanId}
                scanToken={scan.scanToken}
                onClose={() => setSelected(null)}
              />
            </div>
          </div>
        </>
      )}

      {scan.phase === "idle" && (
        <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center gap-2">
          <HardDrive className="h-10 w-10" />
          <p className="text-sm">选择盘符开始扫描</p>
          <p className="text-muted-foreground/70 text-xs">
            标准模式：由系统 API 直接统计文件大小，结果与资源管理器一致
          </p>
        </div>
      )}
    </div>
  );
}
