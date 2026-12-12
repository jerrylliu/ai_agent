/**
 * fundamentals/artifacts/artifact-registry.ts
 *
 * 【会话资产注册表】
 *
 * 目的：把"模型自由拼接附件 URL"改为"模型只能引用已注册资产 ID"。
 * - 每个资产有稳定 ID（由 kind + url 哈希得到，同一资产跨轮不变）
 * - send_notification 接收 attachmentIds，服务端解析并校验归属
 * - 未注册 / 不属于本会话的 ID 直接拒绝，避免误发与跨会话串资产
 */
import { logger } from '../logger.js';
import { MultiLevelCache } from '../multi-level-cache.js';

export type ArtifactKind = 'image' | 'chart' | 'mindmap' | 'document';

export interface SessionArtifact {
  id: string;
  kind: ArtifactKind;
  url: string;
  title?: string;
  createdAt: number;
}

const ARTIFACT_TTL_SEC = 24 * 60 * 60; // 24 小时
const MAX_ARTIFACTS_PER_SESSION = 50;

const cache = new MultiLevelCache<SessionArtifact[]>({
  namespace: 'session-artifacts',
  ttlSec: ARTIFACT_TTL_SEC,
  l1MaxSize: 500,
  ttlJitterRatio: 0.1,
});

const ID_PREFIX: Readonly<Record<ArtifactKind, string>> = {
  image: 'img',
  chart: 'chart',
  mindmap: 'mm',
  document: 'doc',
};

/** FNV-1a 32 位哈希，足够稳定且无依赖 */
function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** 生成稳定资产 ID：同一 kind + url 永远得到同一 ID */
export function makeArtifactId(kind: ArtifactKind, url: string): string {
  const digest = fnv1a(`${kind}:${url}`).toString(36).slice(-6).padStart(6, '0');
  return `${ID_PREFIX[kind]}_${digest}`;
}

/** 登记一批资产（按 kind+url 去重，保留最近 50 个） */
export async function registerArtifacts(
  sessionId: string | undefined,
  items: Array<{ kind: ArtifactKind; url: string; title?: string }>,
): Promise<SessionArtifact[]> {
  if (!sessionId || items.length === 0) return [];

  const existing = (await cache.get(sessionId)) ?? [];
  const byKey = new Map<string, SessionArtifact>();
  for (const artifact of existing) {
    byKey.set(`${artifact.kind}:${artifact.url}`, artifact);
  }

  let added = 0;
  for (const item of items) {
    if (!item?.url) continue;
    const key = `${item.kind}:${item.url}`;
    if (byKey.has(key)) continue;
    byKey.set(key, {
      id: makeArtifactId(item.kind, item.url),
      kind: item.kind,
      url: item.url,
      title: item.title,
      createdAt: Date.now(),
    });
    added += 1;
  }

  if (added === 0 && existing.length > 0) {
    // 仅续期，避免空写覆盖
    await cache.touch(sessionId);
    return existing;
  }

  const merged = [...byKey.values()].slice(-MAX_ARTIFACTS_PER_SESSION);
  await cache.set(sessionId, merged);
  logger.debug('资产注册表：已登记', {
    module: 'ArtifactRegistry',
    sessionId,
    added,
    total: merged.length,
  });
  return merged;
}

/** 读取会话内全部资产 */
export async function listArtifacts(
  sessionId: string | undefined,
): Promise<SessionArtifact[]> {
  if (!sessionId) return [];
  return (await cache.get(sessionId)) ?? [];
}

/**
 * 把模型给出的 attachmentIds 解析为真实资产。
 * 不存在 / 不属于本会话的 ID 会进入 missing，由调用方决定拒绝策略。
 */
export async function resolveArtifactIds(
  sessionId: string | undefined,
  ids: string[],
): Promise<{ found: SessionArtifact[]; missing: string[] }> {
  const all = await listArtifacts(sessionId);
  const byId = new Map(all.map((a) => [a.id, a]));
  const found: SessionArtifact[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const hit = byId.get(id);
    if (hit) found.push(hit);
    else missing.push(id);
  }
  return { found, missing };
}
