/**
 * hooks/useDiskChat.test.ts
 *
 * 目录对话的流式编排：
 *   1. disk_final → 追加 AI 回答并落身份结论
 *   2. disk_tool_call → 执行客户端工具并把结果回传（带 toolCallId）
 *   3. disk_error（模型不支持工具调用）→ 只提示、不再发额外请求
 *   4. 空问题不发请求
 */

import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DiskChatContext } from "@/types/disk";

const mockStartDiskChat = vi.fn();
const mockSubmitDiskToolResult = vi.fn();
const mockExecuteDiskTool = vi.fn();

vi.mock("@/lib/api", () => ({
  startDiskChat: (...args: unknown[]) => mockStartDiskChat(...args),
  submitDiskToolResult: (...args: unknown[]) => mockSubmitDiskToolResult(...args),
}));

vi.mock("@/lib/disk-tools", () => ({
  executeDiskTool: (...args: unknown[]) => mockExecuteDiskTool(...args),
}));

import { useDiskChat } from "./useDiskChat";

/** 用最小的 reader 桩模拟 SSE 响应，避免依赖 jsdom 的流实现 */
function mockSseResponse(chunks: string[]): Response {
  let index = 0;
  const encoder = new TextEncoder();
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () =>
          index < chunks.length
            ? { done: false, value: encoder.encode(chunks[index++]) }
            : { done: true, value: undefined },
        cancel: async () => undefined,
      }),
    },
  } as unknown as Response;
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const context: DiskChatContext = {
  volume: "C:",
  scanToken: "scan-test-aaaa",
  frn: 123456,
  path: "C:\\Games\\GTA5",
  name: "GTA5",
  sizeBytes: 90 * 1024 ** 3,
  isDir: true,
  breadcrumb: ["C:", "Games", "GTA5"],
};

describe("useDiskChat", () => {
  beforeEach(() => {
    mockStartDiskChat.mockReset();
    mockSubmitDiskToolResult.mockReset();
    mockExecuteDiskTool.mockReset();
  });

  it("收到 disk_final 后追加回答并保存身份结论", async () => {
    mockStartDiskChat.mockResolvedValue(
      mockSseResponse([
        sse("disk_final", {
          answer: "这是 Steam 版 GTA5",
          identity: {
            title: "Grand Theft Auto V",
            publisher: "Rockstar Games",
            platform: "Steam",
            confidence: "high",
            evidence: ["appmanifest_271590.acf"],
          },
          evidence: ["appmanifest_271590.acf"],
        }),
      ]),
    );

    const { result } = renderHook(() => useDiskChat(context));
    await act(async () => {
      await result.current.send("这是哪个游戏？");
    });

    expect(result.current.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(result.current.messages[1].content).toBe("这是 Steam 版 GTA5");
    expect(result.current.identity?.title).toBe("Grand Theft Auto V");
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it("disk_tool_call 先执行客户端工具再回传结果", async () => {
    mockExecuteDiskTool.mockResolvedValue({ ok: true, data: { entries: [] } });
    mockSubmitDiskToolResult.mockResolvedValue({ accepted: true });
    mockStartDiskChat.mockResolvedValue(
      mockSseResponse([
        sse("disk_activity", { text: "正在查看目录内容" }),
        sse("disk_tool_call", {
          toolCallId: "tc_1",
          name: "disk_list_dir",
          args: { frn: context.frn },
        }),
        sse("disk_final", { answer: "证据不足", identity: null, evidence: [] }),
      ]),
    );

    const { result } = renderHook(() => useDiskChat(context));
    await act(async () => {
      await result.current.send("这是哪个游戏？");
    });

    expect(mockExecuteDiskTool).toHaveBeenCalledWith("disk_list_dir", { frn: context.frn });
    expect(mockSubmitDiskToolResult).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: "tc_1",
        ok: true,
        data: { entries: [] },
      }),
    );
    // 会话 id 必须是后端认可的 uuid 形状
    const submitted = mockSubmitDiskToolResult.mock.calls[0][0] as { sessionId: string };
    expect(submitted.sessionId).toMatch(/^[0-9a-f-]{36}$/i);
    // 进度步骤在收到下一步/结束时被标记为完成
    expect(result.current.steps[0]).toMatchObject({ text: "正在查看目录内容", status: "done" });
  });

  it("模型不支持工具调用时只给提示，不再追发请求", async () => {
    mockStartDiskChat.mockResolvedValue(
      mockSseResponse([
        sse("disk_error", {
          code: "model_unsupported",
          message:
            "当前模型不支持工具调用，无法进行深度识别。请在设置中切换到支持工具调用的模型（如 DeepSeek / GLM）。",
        }),
      ]),
    );

    const { result } = renderHook(() => useDiskChat(context));
    await act(async () => {
      await result.current.send("这是哪个游戏？");
    });

    expect(result.current.notice).toContain("不支持工具调用");
    expect(result.current.error).toBeNull();
    // 只有用户那句话，没有伪造的 AI 回答
    expect(result.current.messages).toHaveLength(1);
    expect(mockStartDiskChat).toHaveBeenCalledTimes(1);
  });

  it("空问题不会发起请求", async () => {
    const { result } = renderHook(() => useDiskChat(context));
    await act(async () => {
      await result.current.send("   ");
    });

    expect(mockStartDiskChat).not.toHaveBeenCalled();
    expect(result.current.messages).toHaveLength(0);
  });
});
