/**
 * 检索结果身份键（chunk identity）
 *
 * 解决的问题：Parent-Child 架构下子块命中后，content 已被替换为**父块全文**
 * （vector-search.ts Parent-Child 展开）。同一父块的所有子块（如清单 25 个条目）
 * content 完全相同——任何以 content 判定"是否同一条结果"的合并/去重/归属逻辑
 * 都会把它们当成重复项坍缩为 1 条（2026-12-25 清单对抗样本 P0：21 条向量命中
 * 经 RRF 融合后只剩 1 条来源）。
 *
 * 身份判定必须用"检索真正命中的子块"的稳定标识，优先级：
 *   1. chunk_id —— 入库时的 chunk 级稳定 id（vector-crud 写入，内容 hash）；
 *   2. chunk_hash —— 内容级 hash（存量数据已有，与 chunk_id 同值等价）；
 *   3. 兜底 = 文档键 + 子块原文前缀（_childContent）。缺 _childContent 的历史
 *      数据（非 Parent-Child）退化为 content 前缀，语义正确。
 *
 * 注意：同一子块跨轮/跨路命中时键一致（复用编号 / RRF 分数叠加），
 * 不同子块（同父块不同条目）键互异（各自独立编号 / 独立结果）。
 */
export interface ChunkIdentityInput {
  content?: string;
  metadata?: unknown;
}

/**
 * 计算检索结果的 chunk 身份键
 *
 * @param result 检索结果（content + metadata，metadata 需保留原样以便携带 chunk_id/chunk_hash）
 * @returns 稳定的身份键字符串；同一子块跨路径一致，不同子块互异
 */
export function chunkIdentityKey(result: ChunkIdentityInput): string {
  const meta = (result.metadata || {}) as Record<string, unknown>;
  const stableId = meta.chunk_id ?? meta.chunk_hash;
  if (typeof stableId === 'string' && stableId) return stableId;

  const docKey = String(meta.documentId ?? meta.source ?? '');
  const childBody = String(meta._childContent ?? result.content ?? '');
  return `${docKey}#${childBody.slice(0, 80)}`;
}
