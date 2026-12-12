/**
 * fundamentals/document-access-token.spec.ts
 *
 * 生成文档访问令牌单测：签发/验签/过期/key 绑定/篡改拒绝。
 */

jest.mock('./config', () => ({
  config: { jwtSecret: 'test-doc-access-secret' },
}));

import {
  buildDocumentAccessUrls,
  signDocumentAccessToken,
  verifyDocumentAccessToken,
} from './document-access-token';

describe('document-access-token', () => {
  it('合法令牌应还原归属 userId', () => {
    const token = signDocumentAccessToken('k1', 'u1');
    expect(verifyDocumentAccessToken('k1', token)).toBe('u1');
  });

  it('令牌绑定的 key 不匹配时应拒绝（防跨文档重放）', () => {
    const token = signDocumentAccessToken('k1', 'u1');
    expect(verifyDocumentAccessToken('k2', token)).toBeNull();
  });

  it('过期令牌应拒绝', () => {
    const token = signDocumentAccessToken('k1', 'u1', -1000);
    expect(verifyDocumentAccessToken('k1', token)).toBeNull();
  });

  it('篡改载荷应拒绝（签名校验失败）', () => {
    const token = signDocumentAccessToken('k1', 'u1');
    const [body, sig] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({ k: 'k1', u: 'u2', e: Date.now() + 60_000 }),
      'utf-8',
    ).toString('base64url');
    expect(verifyDocumentAccessToken('k1', `${forged}.${sig}`)).toBeNull();
    // 原载荷 + 错误签名
    expect(verifyDocumentAccessToken('k1', `${body}.bad`)).toBeNull();
  });

  it('空令牌/畸形令牌应返回 null', () => {
    expect(verifyDocumentAccessToken('k1', undefined)).toBeNull();
    expect(verifyDocumentAccessToken('k1', '')).toBeNull();
    expect(verifyDocumentAccessToken('k1', 'no-separator')).toBeNull();
  });

  it('buildDocumentAccessUrls 生成带令牌的相对路径', () => {
    const { downloadUrl, previewUrl } = buildDocumentAccessUrls('k1', 'u1');
    expect(downloadUrl).toMatch(/^\/chat\/documents\/download\/k1\?t=.+/);
    expect(previewUrl).toMatch(/^\/chat\/documents\/preview\/k1\?t=.+/);

    const token = decodeURIComponent(downloadUrl.split('?t=')[1]);
    expect(verifyDocumentAccessToken('k1', token)).toBe('u1');
  });
});
