/**
 * 扫描摘要构建（磁盘分析窗口 → 后端交付任务）
 *
 * 为什么在客户端构建：后端读不到用户磁盘，报告必须以这里真实扫描出的
 * 根层数据为依据。与 DetailPanel「整盘报告」取数口径保持一致：
 *   - 根层子项按大小降序取前 15
 *   - 目录附内容指纹（Rust disk_profile_dir 确定性分类），避免模型凭文件夹名猜
 *   - 路径用 get_node_path 还原成 "C:\\Users" 形式
 */

import { executeDiskTool } from "@/lib/disk-tools";
import type {
  DiskContentType,
  DiskDeliveryIntent,
  DiskDigest,
  DiskNode,
  DiskScanDoneEvent,
} from "@/types/disk";

/** 根层 top 项上限：与后端 zod schema（max 15）一致 */
export const TOP_ITEMS_LIMIT = 15;

/**
 * 由扫描令牌生成交付任务幂等键。
 *
 * 后端约束：client_task_id varchar(64) 且唯一索引（disk-report-task.entity）。
 * scanToken 本身约 19 字符，加前缀远小于上限——这里不截断，
 * 截断反而会让不同 token 碰撞成同一键、破坏幂等语义。
 */
export function buildClientTaskId(scanToken: string): string {
  const id = `disk-${scanToken}`;
  if (id.length > 64) {
    throw new Error(`clientTaskId 超过后端上限（64）：${id.length}`);
  }
  return id;
}

export interface BuildDiskDigestParams {
  /** 幂等键（同一次扫描固定不变） */
  clientTaskId: string;
  volume: string;
  scanToken: string;
  done: DiskScanDoneEvent;
  /** 卷根的直接子项（扫描完成后 get_children(DISK_ROOT_FRN) 的结果） */
  rootChildren: DiskNode[];
  delivery: DiskDeliveryIntent;
  /** get_node_path 的 Rust 调用（由页面注入，保持本模块可单测） */
  getNodePath: (frn: number) => Promise<string>;
  /** 目录内容指纹（默认走 executeDiskTool，单测可替换） */
  profileDir?: (
    frn: number,
  ) => Promise<{ contentType?: DiskContentType; contentBasis?: string[] }>;
}

/**
 * 构建扫描摘要。
 *
 * 所有字段都来自真实扫描索引（children 由 Rust 全量扫描后懒加载），
 * 不做任何估算或补全——没有数据就传空/0，让后端明确报"扫描摘要为空"。
 */
export async function buildDiskDigest(
  params: BuildDiskDigestParams,
): Promise<DiskDigest> {
  const {
    clientTaskId,
    volume,
    scanToken,
    done,
    rootChildren,
    delivery,
    getNodePath,
    profileDir,
  } = params;

  const profile = profileDir ?? defaultProfileDir;

  const topNodes = [...rootChildren]
    .sort((a, b) => b.size - a.size)
    .slice(0, TOP_ITEMS_LIMIT);

  const topItems = await Promise.all(
    topNodes.map(async (node) => {
      const rel = await getNodePath(node.frn).catch(() => "");
      // 与 DetailPanel 一致：get_node_path 返回相对卷根的路径（可能为 "/" 分隔）
      const absolute = rel
        ? `${volume}\\${rel.split("/").join("\\")}`
        : `${volume}\\${node.name}`;

      const facts = node.isDir ? await profile(node.frn) : {};

      return {
        name: node.name,
        path: absolute,
        sizeBytes: node.size,
        isDir: node.isDir,
        ...facts,
      };
    }),
  );

  return {
    clientTaskId,
    volume,
    scanToken,
    scannedAt: new Date().toISOString(),
    scan: {
      mode: done.mode,
      totalFiles: done.totalFiles,
      totalDirs: done.totalDirs,
      inaccessibleDirs: done.inaccessibleDirs,
      isElevated: done.isElevated,
      degradedReason: done.degradedReason,
    },
    // 根层子项之和即本次扫描统计到的总占用（不是磁盘已用空间的估算）
    rootTotalBytes: rootChildren.reduce((sum, n) => sum + n.size, 0),
    topItems,
    delivery,
  };
}

async function defaultProfileDir(
  frn: number,
): Promise<{ contentType?: DiskContentType; contentBasis?: string[] }> {
  const outcome = await executeDiskTool("disk_profile_dir", { frn }).catch(
    () => ({ ok: false as const, error: "profile 失败" }),
  );
  if (!outcome.ok || !("contentType" in outcome.data)) return {};
  return {
    contentType: outcome.data.contentType,
    contentBasis: outcome.data.basis.slice(0, 3),
  };
}
