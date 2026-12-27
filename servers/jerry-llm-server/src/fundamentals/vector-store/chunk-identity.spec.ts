/**
 * chunkIdentityKey 单元测试
 *
 * 契约：检索结果身份键优先级 chunk_id → chunk_hash → 文档键 + 子块原文前缀。
 * 关键不变量：Parent-Child 展开后同父块多子块 content 完全相同，但身份键必须互异。
 */

import { chunkIdentityKey } from './chunk-identity.js';

describe('chunkIdentityKey', () => {
  it('chunk_id 优先于 chunk_hash（入库稳定 id 为首选）', () => {
    expect(
      chunkIdentityKey({
        content: '父块全文',
        metadata: { chunk_id: 'id-1', chunk_hash: 'hash-1' },
      }),
    ).toBe('id-1');
  });

  it('chunk_id 缺失时退化到 chunk_hash（存量数据携带）', () => {
    expect(
      chunkIdentityKey({
        content: '父块全文',
        metadata: { chunk_hash: 'hash-2' },
      }),
    ).toBe('hash-2');
  });

  it('同父块不同子块（content 相同、chunk_hash 不同）→ 身份键互异', () => {
    const a = chunkIdentityKey({
      content: '同一个父块全文',
      metadata: { chunk_hash: 'hash-a', _childContent: '条目 A' },
    });
    const b = chunkIdentityKey({
      content: '同一个父块全文',
      metadata: { chunk_hash: 'hash-b', _childContent: '条目 B' },
    });
    expect(a).not.toBe(b);
  });

  it('同一子块跨路径（content/metadata 拷贝）→ 身份键一致', () => {
    const a = chunkIdentityKey({
      content: '父块全文',
      metadata: { chunk_hash: 'hash-a' },
    });
    const b = chunkIdentityKey({
      content: '父块全文（另一份拷贝）',
      metadata: { chunk_hash: 'hash-a' },
    });
    expect(a).toBe(b);
  });

  it('无 hash 的历史数据：退化到文档键 + 子块原文前缀（不用父块 content）', () => {
    const a = chunkIdentityKey({
      content: '父块全文',
      metadata: { documentId: 'doc-1', _childContent: '条目一...' },
    });
    const b = chunkIdentityKey({
      content: '父块全文',
      metadata: { documentId: 'doc-1', _childContent: '条目二...' },
    });
    expect(a).toContain('doc-1#');
    expect(a).not.toBe(b);
  });

  it('无任何 metadata 时退化到 content 前缀（不抛错）', () => {
    expect(chunkIdentityKey({ content: '纯文本块' })).toBe('#纯文本块');
    expect(chunkIdentityKey({})).toBe('#');
  });
});
