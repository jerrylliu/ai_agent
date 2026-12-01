/**
 * 磁盘客户端工具执行器（Tauri Rust 侧）
 *
 * 链路：后端 LLM 要求调用工具 → SSE disk_tool_call → 本文件 invoke Rust
 * → 结果 POST 回 /api/disk/tool-result 唤醒后端的工具循环。
 *
 * 安全边界（方案 §9）：
 * - 工具名白名单：模型幻觉出的名字一律拒绝，不下发给 Rust
 * - 参数只用 frn：模型无法构造任意路径，只能在已扫描索引里点选节点
 * - Rust 侧还会做敏感目录黑名单与 is_dir 校验，这里是第一道闸
 */

import type {
  DiskDirProfile,
  DiskFileVersionInfo,
  DiskSignatureScanResult,
  DiskToolDirList,
} from "@/types/disk";

/** 允许下发给客户端的工具名（与后端 DISK_TOOLS 一一对应） */
const ALLOWED_TOOLS = new Set([
  "disk_list_dir",
  "disk_profile_dir",
  "disk_find_signatures",
  "disk_read_version",
]);

/** 工具执行结果：失败也作为数据回传给模型（让它据此降级，而不是整轮报错） */
export type DiskToolOutcome =
  | {
      ok: true;
      data: DiskToolDirList | DiskDirProfile | DiskSignatureScanResult | DiskFileVersionInfo;
    }
  | { ok: false; error: string };

/** 校验并归一化 frn：非安全整数一律拒绝 */
function parseFrn(value: unknown): number | null {
  const frn = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(frn) || frn <= 0) return null;
  return frn;
}

/**
 * 执行一个客户端工具调用。
 * 不抛错：所有失败都转成 `{ ok: false, error }` 交给模型判断。
 */
export async function executeDiskTool(
  name: string,
  rawArgs: unknown,
): Promise<DiskToolOutcome> {
  if (!ALLOWED_TOOLS.has(name)) {
    return { ok: false, error: `不支持的工具：${name}` };
  }

  const args =
    rawArgs && typeof rawArgs === "object"
      ? (rawArgs as Record<string, unknown>)
      : {};
  const frn = parseFrn(args.frn);
  if (frn === null) {
    return { ok: false, error: "非法的节点标识（frn），必须使用上下文或列表返回的值" };
  }

  try {
    const { invoke } = await import("@tauri-apps/api/core");
    if (name === "disk_list_dir") {
      return { ok: true, data: await invoke<DiskToolDirList>("disk_list_dir", { frn }) };
    }
    if (name === "disk_profile_dir") {
      return { ok: true, data: await invoke<DiskDirProfile>("disk_profile_dir", { frn }) };
    }
    if (name === "disk_find_signatures") {
      // depth 只有 1/2 两档（Rust 侧还会再次 clamp）
      const rawDepth = Number(args.depth);
      const depth = rawDepth === 1 ? 1 : 2;
      return {
        ok: true,
        data: await invoke<DiskSignatureScanResult>("disk_find_signatures", { frn, depth }),
      };
    }
    return { ok: true, data: await invoke<DiskFileVersionInfo>("disk_read_version", { frn }) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
