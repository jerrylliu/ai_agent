/**
 * hooks/useDiskScan.test.ts
 *
 * 深度扫描（管理员提权）链路：
 *   1. startElevatedScan 调用 start_elevated_scan 命令并进入 scanning 态
 *   2. UAC 被拒（invoke 拒绝）→ error 态且错误可见
 *   3. disk-scan-done 事件（mode=elevated）→ ready 态 + 摘要 + 新扫描令牌
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

// 动态 import 的模块同样会被 vi.mock 拦截
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

import { invoke } from "@tauri-apps/api/core";
import { listen as listenEvent } from "@tauri-apps/api/event";

import { useDiskScan } from "./useDiskScan";
import type { DiskScanDoneEvent, DiskScanErrorEvent, DiskScanProgressEvent } from "@/types/disk";

const mockInvoke = invoke as unknown as Mock;
const mockListen = listenEvent as unknown as Mock;

/** 事件监听器注册表：key=事件名 */
const handlers = new Map<string, (e: { payload: unknown }) => void>();

function emit(name: string, payload: unknown): void {
  handlers.get(name)?.({ payload });
}

describe("useDiskScan.startElevatedScan（深度扫描提权）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    handlers.clear();
    // jsdom 无 Tauri 环境，注入标记让 isTauri() 为 true
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    mockInvoke.mockReset();
    mockListen.mockReset();
    mockListen.mockImplementation(async (event: string, handler: (e: { payload: unknown }) => void) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    });
    // 能力探测成功
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "get_volumes") return ["C", "D"];
      if (cmd === "disk_is_elevated") return false;
      return undefined;
    });
  });

  it("调用 start_elevated_scan 并进入 scanning 态", async () => {
    const { result } = renderHook(() => useDiskScan());
    await waitFor(() => expect(result.current.available).toBe(true));

    await act(async () => {
      await result.current.startElevatedScan("C");
    });

    expect(mockInvoke).toHaveBeenCalledWith("start_elevated_scan", { volume: "C:" });
    expect(result.current.phase).toBe("scanning");
    // 面包屑预置了目标盘
    expect(result.current.crumbs[0]?.name).toBe("C:");
  });

  it("UAC 被拒（invoke 拒绝）→ error 态且错误可见", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "get_volumes") return ["C", "D"];
      if (cmd === "start_elevated_scan") throw new Error("已取消管理员授权");
      return undefined;
    });
    const { result } = renderHook(() => useDiskScan());
    await waitFor(() => expect(result.current.available).toBe(true));

    await act(async () => {
      await result.current.startElevatedScan("C");
    });

    expect(result.current.phase).toBe("error");
    expect(result.current.error).toBe("已取消管理员授权");
  });

  it("disk-scan-done（mode=elevated）→ ready 态、摘要与新扫描令牌", async () => {
    const { result } = renderHook(() => useDiskScan());
    await waitFor(() => expect(result.current.available).toBe(true));

    await act(async () => {
      await result.current.startElevatedScan("C");
    });
    const tokenBefore = result.current.scanToken;

    const done: DiskScanDoneEvent = {
      mode: "elevated",
      volume: "C:",
      totalFiles: 100,
      totalDirs: 10,
      inaccessibleDirs: 0,
      isElevated: true,
      degradedReason: null,
    };
    act(() => {
      emit("disk-scan-done", done);
    });

    expect(result.current.phase).toBe("ready");
    expect(result.current.doneInfo?.mode).toBe("elevated");
    expect(result.current.doneInfo?.isElevated).toBe(true);
    // 令牌在 startElevatedScan 时生成、done 时保持不变：
    // 它必须对应"产生本次结果的这次扫描"，后端缓存以此为边界
    expect(result.current.scanToken).toBe(tokenBefore);
    // 事件里的进度/错误同链路可用（冒烟）
    act(() => {
      emit("disk-scan-progress", { scanned: 5, total: 10 } satisfies DiskScanProgressEvent);
    });
    expect(result.current.progress).toEqual({ scanned: 5, total: 10 });
  });

  it("disk-scan-error（cancelled）回 idle 态", async () => {
    const { result } = renderHook(() => useDiskScan());
    await waitFor(() => expect(result.current.available).toBe(true));

    await act(async () => {
      await result.current.startElevatedScan("C");
    });
    act(() => {
      emit("disk-scan-error", { message: "扫描已取消", cancelled: true } satisfies DiskScanErrorEvent);
    });

    expect(result.current.phase).toBe("idle");
  });
});
