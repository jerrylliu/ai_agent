/**
 * 文件卡片引用工具（chat_history.fileCards 的统一编解码）
 *
 * 文档归属必须显式记录在本轮 assistant 消息上：
 * - 落库时把 FileCardPayload 压缩成 [{ key }]，避免把带时效的下载 URL 写进聊天记录
 * - 读历史 / Web→飞书同步时按 key 还原，确保文档只归属/同步到真正生成它的那一轮
 */

/**
 * 从文件卡片数组/对象中提取文档 key（去重、保序）。
 * 兼容三种形态：FileCardPayload 对象、{ key } 精简引用、纯 key 字符串。
 */
export function normalizeFileCardKeys(items: unknown[]): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    let key: string | undefined;
    if (typeof item === 'string') {
      key = item;
    } else if (item && typeof item === 'object') {
      const candidate = (item as { key?: unknown }).key;
      if (typeof candidate === 'string') key = candidate;
    }
    if (key && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

/**
 * 解析 chat_history.fileCards。
 * - null/undefined：存量或旧链路，无显式归属（返回 undefined，走兼容兜底）
 * - 有效 JSON 数组：显式归属（空数组表示明确无文档）
 * - 脏数据：按显式空归属处理，避免重新落入时间兜底吸附到别的文档
 */
export function parseStoredFileCardKeys(
  raw: string | null | undefined,
): string[] | undefined {
  if (raw == null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? normalizeFileCardKeys(parsed) : [];
  } catch {
    return [];
  }
}

/** 落库前压缩为 [{ key }] 引用 */
export function serializeFileCardRefs(cards: unknown[]): string {
  return JSON.stringify(normalizeFileCardKeys(cards).map((key) => ({ key })));
}
