/**
 * hooks/useDiskDelivery.test.ts
 *
 * 报告交付任务状态 Hook：
 *   1. submit 提交摘要后展示后端任务
 *   2. 轮询在非终态持续刷新，进入 succeeded 后停止
 *   3. pending_recipient 是终态（等用户补收件人），不再轮询
 *   4. addRecipients 调接口并更新任务
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import {
  createDiskDeliveryTask,
  getDiskDeliveryTask,
  retryDiskDeliveryTask,
  updateDiskDeliveryRecipients,
} from "@/lib/api";
import { useDiskDelivery } from "./useDiskDelivery";
import type { DiskDigest, DiskReportTaskView } from "@/types/disk";

vi.mock("@/lib/api", () => ({
  createDiskDeliveryTask: vi.fn(),
  getDiskDeliveryTask: vi.fn(),
  retryDiskDeliveryTask: vi.fn(),
  updateDiskDeliveryRecipients: vi.fn(),
}));

const mockCreate = createDiskDeliveryTask as unknown as Mock;
const mockGet = getDiskDeliveryTask as unknown as Mock;
const mockRetry = retryDiskDeliveryTask as unknown as Mock;
const mockUpdateRecipients = updateDiskDeliveryRecipients as unknown as Mock;

const digest = {
  clientTaskId: "disk-token-1",
  volume: "C:",
  scanToken: "token-1",
  scannedAt: "2026-11-30T10:00:00.000Z",
  scan: { mode: "native", totalFiles: 1, totalDirs: 1 },
  rootTotalBytes: 100,
  topItems: [],
  delivery: { channels: ["email"] },
} as DiskDigest;

function task(
  status: DiskReportTaskView["status"],
  overrides: Partial<DiskReportTaskView> = {},
): DiskReportTaskView {
  return {
    id: "t1",
    clientTaskId: digest.clientTaskId,
    status,
    volume: "C:",
    channels: ["email"],
    attempts: 0,
    lastError: null,
    documentKey: null,
    downloadUrl: null,
    sentAt: null,
    createdAt: "2026-11-30T10:00:00.000Z",
    updatedAt: "2026-11-30T10:00:00.000Z",
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("useDiskDelivery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    // 挂载恢复会读持久化的 taskId：用例间必须清掉，否则上一用例提交的
    // 任务 ID 会泄漏到下一用例（真实行为如此，测试需显式隔离）
    localStorage.removeItem("disk-analyzer-delivery-task-id");
    mockCreate.mockReset();
    mockGet.mockReset();
    mockRetry.mockReset();
    mockUpdateRecipients.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("submit 提交摘要并展示任务", async () => {
    mockCreate.mockResolvedValue(task("queued"));
    const { result } = renderHook(() => useDiskDelivery());

    await act(async () => {
      await result.current.submit(digest);
    });

    expect(mockCreate).toHaveBeenCalledWith(digest);
    expect(result.current.task?.status).toBe("queued");
    expect(result.current.error).toBeNull();
  });

  it("submit 失败时记录错误", async () => {
    mockCreate.mockRejectedValue(new Error("网络错误"));
    const { result } = renderHook(() => useDiskDelivery());

    await act(async () => {
      await result.current.submit(digest);
    });

    expect(result.current.task).toBeNull();
    expect(result.current.error).toBe("网络错误");
  });

  it("非终态持续轮询，成功进入终态后停止", async () => {
    mockCreate.mockResolvedValue(task("queued"));
    mockGet
      .mockResolvedValueOnce(task("generating_report"))
      .mockResolvedValueOnce(task("succeeded", { sentAt: "2026-11-30T10:01:00.000Z" }));

    const { result } = renderHook(() => useDiskDelivery());
    await act(async () => {
      await result.current.submit(digest);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(result.current.task?.status).toBe("generating_report");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(result.current.task?.status).toBe("succeeded");

    // 终态后不再请求
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it("pending_recipient 不轮询（等用户补充收件人）", async () => {
    mockCreate.mockResolvedValue(task("pending_recipient"));
    const { result } = renderHook(() => useDiskDelivery());

    await act(async () => {
      await result.current.submit(digest);
    });
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });

    expect(mockGet).not.toHaveBeenCalled();
  });

  it("挂载恢复：持久化任务被接回；挂载时 404 清除残留", async () => {
    // 场景 1：挂载时任务仍存在 → 接回
    localStorage.setItem("disk-analyzer-delivery-task-id", "t-restored");
    mockGet.mockResolvedValue(task("generating_report", { id: "t-restored" }));

    const { result, unmount } = renderHook(() => useDiskDelivery());
    await act(async () => {});
    expect(mockGet).toHaveBeenCalledWith("t-restored");
    expect(result.current.task?.id).toBe("t-restored");
    unmount();

    // 场景 2：挂载时任务已不可见（404）→ 残留被清除、不残留任务态
    mockGet.mockRejectedValue(new Error("404"));
    localStorage.setItem("disk-analyzer-delivery-task-id", "t-gone");
    const second = renderHook(() => useDiskDelivery());
    await act(async () => {});
    expect(second.result.current.task).toBeNull();
    expect(localStorage.getItem("disk-analyzer-delivery-task-id")).toBeNull();
  });

  it("addRecipients 提交邮箱并更新任务；retry 走重试接口", async () => {
    mockCreate.mockResolvedValue(task("pending_recipient"));
    mockUpdateRecipients.mockResolvedValue(task("queued"));
    mockRetry.mockResolvedValue(task("queued"));

    const { result } = renderHook(() => useDiskDelivery());
    await act(async () => {
      await result.current.submit(digest);
    });

    await act(async () => {
      await result.current.addRecipients({ emails: ["a@qq.com"] });
    });
    expect(mockUpdateRecipients).toHaveBeenCalledWith("t1", {
      emails: ["a@qq.com"],
    });
    expect(result.current.task?.status).toBe("queued");

    await act(async () => {
      await result.current.retry();
    });
    expect(mockRetry).toHaveBeenCalledWith("t1");
  });
});
