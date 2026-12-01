/**
 * lib/disk-digest.test.ts
 *
 * 扫描摘要构建：报告必须以真实扫描索引为依据，这里锁定取数口径：
 *   - 根层按大小降序、最多 15 项（与后端 zod max 一致）
 *   - 目录附内容指纹，文件不调用 profile
 *   - 路径还原为 "C:\\xxx"，get_node_path 失败时退回 "C:\\名称"
 *   - rootTotalBytes = 根层子项之和
 */
import { describe, expect, it, vi } from "vitest";

import { buildDiskDigest } from "./disk-digest";
import type { DiskNode, DiskScanDoneEvent } from "@/types/disk";

const done: DiskScanDoneEvent = {
  mode: "native",
  volume: "C:",
  totalFiles: 1000,
  totalDirs: 50,
  inaccessibleDirs: 2,
  isElevated: true,
  degradedReason: null,
};

const delivery = { channels: ["email" as const] };

function node(frn: number, name: string, size: number, isDir: boolean): DiskNode {
  return { frn, name, size, isDir, accessError: false };
}

describe("buildDiskDigest", () => {
  it("按大小降序取前 15 项，目录带内容指纹，文件不带", async () => {
    const children: DiskNode[] = Array.from({ length: 20 }, (_, i) =>
      node(i + 1, `dir-${i}`, (i + 1) * 100, true),
    );
    children.push(node(999, "huge-file.iso", 1_000_000, false));

    const profileDir = vi.fn(async () => ({
      contentType: "media" as const,
      contentBasis: ["大量视频", "扩展名 mp4", "第三个依据"],
    }));

    const digest = await buildDiskDigest({
      clientTaskId: "disk-token-1",
      volume: "C:",
      scanToken: "token-1",
      done,
      rootChildren: children,
      delivery,
      getNodePath: async (frn) => (frn === 999 ? "" : `Users/${frn}`),
      profileDir,
    });

    expect(digest.topItems).toHaveLength(15);
    // 最大的是文件，排第一；文件不调用 profile
    expect(digest.topItems[0]).toMatchObject({
      name: "huge-file.iso",
      sizeBytes: 1_000_000,
      isDir: false,
    });
    expect(digest.topItems[0].contentType).toBeUndefined();
    // 路径回退：get_node_path 返回空 → 卷根 + 名称
    expect(digest.topItems[0].path).toBe("C:\\huge-file.iso");

    const dirItem = digest.topItems.find((i) => i.name === "dir-19");
    expect(dirItem).toMatchObject({
      path: "C:\\Users\\20",
      isDir: true,
      contentType: "media",
      // 依据最多 3 条
      contentBasis: ["大量视频", "扩展名 mp4", "第三个依据"],
    });
    // 前 15 项 = 1 个文件 + 14 个目录，目录才调用 profile
    expect(profileDir).toHaveBeenCalledTimes(14);
  });

  it("汇总根层占用并原样透传扫描元信息与发送诉求", async () => {
    const digest = await buildDiskDigest({
      clientTaskId: "disk-token-1",
      volume: "D:",
      scanToken: "token-2",
      done: { ...done, volume: "D:", isElevated: false },
      rootChildren: [node(1, "a", 300, true), node(2, "b", 200, false)],
      delivery: { channels: ["feishu"], explicitFeishuIds: ["ou_x"] },
      getNodePath: async (frn) => `p${frn}`,
      profileDir: async () => ({}),
    });

    expect(digest.rootTotalBytes).toBe(500);
    expect(digest.scan).toEqual({
      mode: "native",
      totalFiles: 1000,
      totalDirs: 50,
      inaccessibleDirs: 2,
      isElevated: false,
      degradedReason: null,
    });
    expect(digest.delivery).toEqual({
      channels: ["feishu"],
      explicitFeishuIds: ["ou_x"],
    });
  });
});
