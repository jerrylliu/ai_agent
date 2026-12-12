/**
 * fundamentals/document-access-token.ts
 *
 * 生成文档下载/预览 URL 的访问令牌（HMAC-SHA256 签名）。
 *
 * 为什么需要此模块：
 *   浏览器原生 <a download> / <iframe> / window.open 无法携带 Authorization 或
 *   X-Anon-Token 请求头。若仅凭 key 作为能力凭证（capability URL），一旦 key
 *   通过日志、转发链接、导出文件等途径泄漏，任何人都能越权下载他人文档。
 *   因此把「key + 归属 userId + 过期时间」签名后编入 URL，服务端验签还原
 *   userId 再做归属比对——key 泄漏本身不再构成越权。
 *
 * 为什么不复用登录 JWT：
 *   登录/匿名 JWT 是长期全权凭证，放进 URL 会流入访问日志、浏览器历史与
 *   Referer；本令牌仅授权单个文档、有效期短，泄漏影响面被限制在单文件。
 */

import * as crypto from 'crypto';
import { config } from './config.js';

/** 令牌有效期：7 天（与生成文档默认 TTL 同量级；过期后前端重新拉历史即可刷新） */
const ACCESS_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface AccessTokenPayload {
  /** 文档 key */
  k: string;
  /** 归属 userId */
  u: string;
  /** 过期时间（毫秒时间戳） */
  e: number;
}

function sign(body: string): string {
  return crypto
    .createHmac('sha256', config.jwtSecret)
    .update(body)
    .digest('base64url');
}

/**
 * 为文档签发访问令牌。
 * @param key 文档 key
 * @param userId 文档归属 userId
 * @param ttlMs 有效期，默认 7 天
 */
export function signDocumentAccessToken(
  key: string,
  userId: string,
  ttlMs: number = ACCESS_TOKEN_TTL_MS,
): string {
  const payload: AccessTokenPayload = {
    k: key,
    u: userId,
    e: Date.now() + ttlMs,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf-8').toString(
    'base64url',
  );
  return `${body}.${sign(body)}`;
}

/**
 * 校验访问令牌，成功返回归属 userId，失败返回 null。
 * 校验项：签名一致、key 匹配、未过期。
 */
export function verifyDocumentAccessToken(
  key: string,
  token: string | null | undefined,
): string | null {
  if (!token) return null;
  const sep = token.lastIndexOf('.');
  if (sep <= 0) return null;

  const body = token.slice(0, sep);
  const provided = token.slice(sep + 1);
  const expected = sign(body);

  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  // 长度不一致时 timingSafeEqual 会抛错，先做长度短路
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  let payload: AccessTokenPayload;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf-8'),
    );
    if (!parsed || typeof parsed !== 'object') return null;
    payload = parsed as AccessTokenPayload;
  } catch {
    return null;
  }

  if (payload.k !== key) return null;
  if (typeof payload.e !== 'number' || payload.e < Date.now()) return null;
  if (typeof payload.u !== 'string' || payload.u.length === 0) return null;
  return payload.u;
}

/**
 * 构造带令牌的下载/预览相对路径（前端拼接 baseUrl，保持既有口径）。
 * 所有对外暴露这两个 URL 的位置都必须走此函数，避免出现裸 key 链接。
 */
export function buildDocumentAccessUrls(
  key: string,
  userId: string,
): { downloadUrl: string; previewUrl: string } {
  const t = encodeURIComponent(signDocumentAccessToken(key, userId));
  return {
    downloadUrl: `/chat/documents/download/${key}?t=${t}`,
    previewUrl: `/chat/documents/preview/${key}?t=${t}`,
  };
}
