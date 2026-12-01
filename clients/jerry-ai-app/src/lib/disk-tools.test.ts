/**
 * lib/disk-tools.test.ts
 *
 * 客户端工具执行器的安全边界：
 *   1. 工具名白名单（模型幻觉的名字不下发）
 *   2. frn 校验（只接受正整数安全整数）
 *   3. 参数映射与 depth 归一化
 *   4. Rust 报错透传为 { ok:false }，不抛异常
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mockInvoke = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

import { executeDiskTool } from "./disk-tools";

describe("executeDiskTool", () => {
  beforeEach(() => {
    mockInvoke.mockReset();
  });

  it("拒绝白名单之外的工具名", async () => {
    const result = await executeDiskTool("delete_file", { frn: 1 });
    expect(result.ok).toBe(false);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2])(
    "拒绝非法 frn：%s",
    async (frn) => {
      const result = await executeDiskTool("disk_list_dir", { frn });
      expect(result.ok).toBe(false);
      expect(mockInvoke).not.toHaveBeenCalled();
    },
  );

  it("disk_list_dir 只传 frn", async () => {
    mockInvoke.mockResolvedValue({ entries: [], total: 0, truncated: false });

    const result = await executeDiskTool("disk_list_dir", { frn: 42 });

    expect(mockInvoke).toHaveBeenCalledWith("disk_list_dir", { frn: 42 });
    expect(result).toEqual({ ok: true, data: { entries: [], total: 0, truncated: false } });
  });

  it("disk_profile_dir 只传 frn，原样回传内容指纹", async () => {
    const profile = {
      frn: 42,
      name: "视频素材",
      totalBytes: 100,
      fileCount: 1,
      dirCount: 0,
      sampled: false,
      scannedEntries: 1,
      contentType: "media",
      confidence: "high",
      basis: ["视频文件占比 96%"],
      topExtensions: [{ ext: "mp4", count: 1, bytes: 100 }],
      categoryBytes: {
        video: 100,
        audio: 0,
        image: 0,
        archive: 0,
        executable: 0,
        library: 0,
        code: 0,
        document: 0,
        config: 0,
        other: 0,
      },
      executables: [],
      exeCount: 0,
      libraryCount: 0,
      markers: [],
      mediaRatio: 0.96,
    };
    mockInvoke.mockResolvedValue(profile);

    const result = await executeDiskTool("disk_profile_dir", { frn: 42 });

    expect(mockInvoke).toHaveBeenCalledWith("disk_profile_dir", { frn: 42 });
    expect(result).toEqual({ ok: true, data: profile });
  });

  it("disk_find_signatures 的 depth 只允许 1/2（其他值按 2 处理）", async () => {
    mockInvoke.mockResolvedValue({ hits: [], engine: null, scanned: 0, truncated: false });

    await executeDiskTool("disk_find_signatures", { frn: 7, depth: 9 });
    expect(mockInvoke).toHaveBeenLastCalledWith("disk_find_signatures", { frn: 7, depth: 2 });

    await executeDiskTool("disk_find_signatures", { frn: 7, depth: 1 });
    expect(mockInvoke).toHaveBeenLastCalledWith("disk_find_signatures", { frn: 7, depth: 1 });
  });

  it("Rust 报错转成 ok:false 交给模型判断", async () => {
    mockInvoke.mockRejectedValue(new Error("该文件没有可读的版本资源"));

    const result = await executeDiskTool("disk_read_version", { frn: 8 });

    expect(result).toEqual({ ok: false, error: "该文件没有可读的版本资源" });
  });
});
