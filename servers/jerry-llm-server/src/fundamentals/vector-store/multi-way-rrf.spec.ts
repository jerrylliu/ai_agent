/**
 * mergeRankedListsByRRF 单元测试
 *
 * 核心契约：多路合并的"同一条结果"判定用 chunk 身份键（chunk_id/chunk_hash），
 * 不是 content。Parent-Child 展开后同父块多条目 content 相同，用 content 合并
 * 会把清单多条目坍缩为 1 条（多跳/子查询链路 P0 回归）。
 */

import { mergeRankedListsByRRF } from './multi-way-rrf.js';

interface RrfResult {
  content: string;
  metadata: Record<string, unknown>;
  score: number;
  sources: string[];
}

const makeResult = (
  content: string,
  metadata: Record<string, unknown>,
  score = 0.5,
): RrfResult => ({
  content,
  metadata,
  score,
  sources: [],
});

describe('mergeRankedListsByRRF', () => {
  const PARENT = '同一个父块全文（含多个条目）';

  it('不同路命中同父块不同子块（content 相同、chunk_hash 不同）→ 全部保留', () => {
    const listA = [
      makeResult(
        PARENT,
        { chunk_hash: 'hash-a', _childContent: '条目 A' },
        0.2,
      ),
    ];
    const listB = [
      makeResult(
        PARENT,
        { chunk_hash: 'hash-b', _childContent: '条目 B' },
        0.3,
      ),
    ];

    const merged = mergeRankedListsByRRF([listA, listB]);

    expect(merged).toHaveLength(2);
    expect(merged.map((r) => r.metadata.chunk_hash)).toEqual(
      expect.arrayContaining(['hash-a', 'hash-b']),
    );
  });

  it('不同路命中同一子块（chunk_hash 一致）→ 合并为一条，RRF 分数叠加排前', () => {
    const shared = makeResult(
      PARENT,
      { chunk_hash: 'hash-shared', _childContent: '条目 A' },
      0.4,
    );
    const listA = [
      makeResult(
        PARENT,
        { chunk_hash: 'hash-a', _childContent: '条目 0' },
        0.1,
      ),
      shared,
    ];
    const listB = [
      shared,
      makeResult(
        PARENT,
        { chunk_hash: 'hash-b', _childContent: '条目 B' },
        0.2,
      ),
    ];

    const merged = mergeRankedListsByRRF([listA, listB]);

    expect(merged).toHaveLength(3);
    // 两路都命中的条目分数叠加，应排第一
    expect(merged[0].metadata.chunk_hash).toBe('hash-shared');
  });

  it('chunk_id 优先参与判定（与 chunk_hash 等价语义）', () => {
    const listA = [
      makeResult(PARENT, { chunk_id: 'id-1', chunk_hash: 'ignored' }, 0.2),
    ];
    const listB = [
      makeResult(PARENT, { chunk_id: 'id-1', chunk_hash: 'ignored' }, 0.3),
    ];

    const merged = mergeRankedListsByRRF([listA, listB]);

    expect(merged).toHaveLength(1);
  });

  it('无 hash 历史数据：按文档键 + 子块原文前缀判定（不因父块 content 相同而坍缩）', () => {
    const listA = [
      makeResult(PARENT, { documentId: 'doc-1', _childContent: '条目一' }, 0.2),
    ];
    const listB = [
      makeResult(PARENT, { documentId: 'doc-1', _childContent: '条目二' }, 0.3),
    ];

    const merged = mergeRankedListsByRRF([listA, listB]);

    expect(merged).toHaveLength(2);
  });
});
