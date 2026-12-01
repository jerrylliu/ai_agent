/**
 * useDiskDelivery - 报告交付任务状态（提交扫描摘要 → 轮询 → 展示结果）
 *
 * 链路：磁盘分析窗口扫描完成 → buildDiskDigest → POST 建任务（202）→
 * 后端异步生成报告/PDF 并发送 → 本 Hook 轮询任务状态驱动状态条。
 *
 * 为什么轮询而不是 WebSocket：任务在后端独立执行，客户端可能关闭窗口；
 * 状态下沉到数据库，重新打开窗口也能按 taskId 继续查看。
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
  createDiskDeliveryTask,
  getDiskDeliveryTask,
  retryDiskDeliveryTask,
  updateDiskDeliveryRecipients,
} from "@/lib/api";
import type {
  DiskDigest,
  DiskRecipientInput,
  DiskReportTaskStatus,
  DiskReportTaskView,
} from "@/types/disk";

/** 轮询间隔：报告 + PDF 通常十几秒，3s 足够且不压后端 */
const POLL_INTERVAL_MS = 3000;

/** 终态：不再自动轮询（pending_recipient 需要用户补充收件人） */
const TERMINAL_STATUSES: ReadonlySet<DiskReportTaskStatus> = new Set([
  "succeeded",
  "failed_permanent",
  "cancelled",
  "pending_recipient",
]);

export interface UseDiskDeliveryResult {
  task: DiskReportTaskView | null;
  submitting: boolean;
  error: string | null;
  /** 提交扫描摘要（幂等：同一 clientTaskId 重复提交不会重复建任务/重复发送） */
  submit: (digest: DiskDigest) => Promise<void>;
  /** 手动重试（失败可重试 / 已补充收件人） */
  retry: () => Promise<void>;
  /** 补充收件人后继续发送 */
  addRecipients: (input: DiskRecipientInput) => Promise<void>;
  /**
   * 上报"提交管线"的失败（摘要构建/网络错误）。
   *
   * 为什么单独暴露：摘要构建发生在本 Hook 之外（页面层），失败若只写
   * console 会无声终结用户的发送诉求；状态条必须能看到并可重试。
   */
  reportError: (message: string) => void;
  /** 清空当前任务（重新扫描后重置状态条） */
  reset: () => void;
}

/** 轮询连续失败上限：超过后停止轮询并把错误暴露给用户（避免无限静默重试） */
const MAX_POLL_FAILURES = 5;

/**
 * 任务 ID 的 localStorage 持久化 key。
 *
 * 为什么持久化：任务在后端独立执行，磁盘窗口随时可能被关闭再打开；
 * 注释承诺"重新打开窗口也能按 taskId 继续查看"，而 React state 随窗口
 * 销毁即丢失——不落 localStorage 的话这句承诺就是假的。挂载时按残留
 * taskId 恢复轮询，终态/404 时清除。
 */
const TASK_ID_STORAGE_KEY = "disk-analyzer-delivery-task-id";

function loadPersistedTaskId(): string | null {
  try {
    return localStorage.getItem(TASK_ID_STORAGE_KEY);
  } catch {
    return null;
  }
}

function persistTaskId(id: string | null): void {
  try {
    if (id) localStorage.setItem(TASK_ID_STORAGE_KEY, id);
    else localStorage.removeItem(TASK_ID_STORAGE_KEY);
  } catch {
    // 隐私模式/配额异常：降级为仅内存态
  }
}

export function useDiskDelivery(): UseDiskDeliveryResult {
  const [task, setTask] = useState<DiskReportTaskView | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 防止卸载后 setState（窗口关闭、StrictMode 重挂载）
  const mountedRef = useRef(true);
  // retry / addRecipients 在途守卫：连续点击会并发打到后端，
  // 造成 attempts 重复累加甚至重复触发发送
  const actionInFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const applyTask = useCallback((next: DiskReportTaskView) => {
    if (!mountedRef.current) return;
    setTask(next);
    persistTaskId(next.id);
  }, []);

  const submit = useCallback(
    async (digest: DiskDigest) => {
      setSubmitting(true);
      setError(null);
      try {
        const created = await createDiskDeliveryTask(digest);
        applyTask(created);
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : "提交报告任务失败");
        }
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    },
    [applyTask],
  );

  const retry = useCallback(async () => {
    if (!task || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setError(null);
    try {
      applyTask(await retryDiskDeliveryTask(task.id));
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : "重试失败");
      }
    } finally {
      actionInFlightRef.current = false;
    }
  }, [task, applyTask]);

  const addRecipients = useCallback(
    async (input: DiskRecipientInput) => {
      if (!task || actionInFlightRef.current) return;
      actionInFlightRef.current = true;
      setError(null);
      try {
        applyTask(await updateDiskDeliveryRecipients(task.id, input));
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : "补充收件人失败");
        }
      } finally {
        actionInFlightRef.current = false;
      }
    },
    [task, applyTask],
  );

  const reportError = useCallback((message: string) => {
    if (mountedRef.current) setError(message);
  }, []);

  const reset = useCallback(() => {
    setTask(null);
    setError(null);
    setSubmitting(false);
    persistTaskId(null);
  }, []);

  // 挂载恢复：窗口重开后按持久化的 taskId 接回任务状态。
  // 仅终态任务会展示静态结果；非终态恢复轮询（轮询 effect 由 task 状态驱动）。
  useEffect(() => {
    const persisted = loadPersistedTaskId();
    if (!persisted) return;
    void (async () => {
      try {
        const restored = await getDiskDeliveryTask(persisted);
        if (!mountedRef.current) return;
        setTask(restored);
      } catch {
        // 404/过期等：任务已不可见，清掉残留避免每次挂载都白查一次
        persistTaskId(null);
      }
    })();
  }, []);

  // 轮询：任务进入终态后停止；failed_retryable 继续轮询，等后端自动重试。
  // 连续失败超过上限时停止并把错误暴露出来——404/401 等永久性错误
  // 不应被无限静默吞掉，否则用户看到的状态条永远停在"进行中"。
  const taskId = task?.id ?? null;
  const taskStatus = task?.status ?? null;
  useEffect(() => {
    if (!taskId || !taskStatus) return;
    if (TERMINAL_STATUSES.has(taskStatus)) return;

    let cancelled = false;
    let failures = 0;
    // in-flight 防重叠：上一次 GET 未返回时跳过本轮，避免慢请求下轮询堆叠
    let inFlight = false;
    const timer = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      void (async () => {
        try {
          const next = await getDiskDeliveryTask(taskId);
          if (cancelled) return;
          failures = 0;
          applyTask(next);
        } catch (err) {
          failures += 1;
          if (!cancelled && failures >= MAX_POLL_FAILURES) {
            clearInterval(timer);
            reportError(
              `查询任务状态失败（已重试 ${failures} 次）：${
                err instanceof Error ? err.message : "网络异常"
              }`,
            );
          }
        } finally {
          inFlight = false;
        }
      })();
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [taskId, taskStatus, applyTask, reportError]);

  return {
    task,
    submitting,
    error,
    submit,
    retry,
    addRecipients,
    reportError,
    reset,
  };
}
