/**
 * SearchResultDedupTracker 单元测试
 *
 * 核心契约：结果指纹用 chunk 身份（chunk_id/chunk_hash）判定，
 * 不能用 content——Parent-Child 展开后同父块多子块 content 相同，
 * 用 content 会让"补检索其余条目"被误判为高度重叠并触发阻断式警告。
 */

import { SearchResultDedupTracker } from './search-result-dedup.js';

describe('SearchResultDedupTracker', () => {
  const PARENT = '同一个父块全文（含 25 个条目）';

  it('同父块不同子块（content 相同、chunk_hash 不同）跨轮检索 → 不判重叠', () => {
    const tracker = new SearchResultDedupTracker();

    // 第 1 轮：命中条目 1、2
    tracker.record('s1', '清单条目', [
      { documentId: 'doc-1', content: PARENT, metadata: { chunk_hash: 'h1' } },
      { documentId: 'doc-1', content: PARENT, metadata: { chunk_hash: 'h2' } },
    ]);

    // 第 2 轮：补检索命中条目 3、4（content 仍是同一父块全文）
    const overlap = tracker.check('s1', '继续检索其余条目', [
      { documentId: 'doc-1', content: PARENT, metadata: { chunk_hash: 'h3' } },
      { documentId: 'doc-1', content: PARENT, metadata: { chunk_hash: 'h4' } },
    ]);

    expect(overlap.isHighOverlap).toBe(false);
    expect(overlap.overlapCount).toBe(0);
    expect(overlap.currentCount).toBe(2);
  });

  it('同一批子块重复检索（chunk_hash 一致）→ 正常判高度重叠', () => {
    const tracker = new SearchResultDedupTracker();
    const batch = [
      { documentId: 'doc-1', content: PARENT, metadata: { chunk_hash: 'h1' } },
      { documentId: 'doc-1', content: PARENT, metadata: { chunk_hash: 'h2' } },
    ];
    tracker.record('s1', '清单条目', batch);

    const overlap = tracker.check('s1', '清单条目重试', batch);

    expect(overlap.isHighOverlap).toBe(true);
    expect(overlap.overlapRate).toBe(1);
    expect(overlap.overlapCount).toBe(2);
  });

  it('同轮结果按 chunk 身份计数，不被 content 去重压成 1 条', () => {
    const tracker = new SearchResultDedupTracker();
    tracker.record('s1', '清单条目', [
      { documentId: 'doc-1', content: PARENT, metadata: { chunk_hash: 'h1' } },
      { documentId: 'doc-1', content: PARENT, metadata: { chunk_hash: 'h2' } },
      { documentId: 'doc-1', content: PARENT, metadata: { chunk_hash: 'h3' } },
    ]);

    const overlap = tracker.check('s1', '新查询', [
      { documentId: 'doc-1', content: PARENT, metadata: { chunk_hash: 'h4' } },
      { documentId: 'doc-1', content: PARENT, metadata: { chunk_hash: 'h1' } },
      { documentId: 'doc-1', content: PARENT, metadata: { chunk_hash: 'h5' } },
    ]);

    // 3 条里 1 条重复 → 1/3 < 0.6，不判高度重叠
    expect(overlap.currentCount).toBe(3);
    expect(overlap.overlapCount).toBe(1);
    expect(overlap.isHighOverlap).toBe(false);
  });

  it('无 hash 历史数据：退化到 _childContent 区分同父块子块', () => {
    const tracker = new SearchResultDedupTracker();
    tracker.record('s1', '清单条目', [
      {
        documentId: 'doc-1',
        content: PARENT,
        metadata: { _childContent: '1. 条目一' },
      },
    ]);

    const overlap = tracker.check('s1', '继续检索', [
      {
        documentId: 'doc-1',
        content: PARENT,
        metadata: { _childContent: '2. 条目二' },
      },
    ]);

    expect(overlap.isHighOverlap).toBe(false);
  });

  it('无 metadata 时保持旧行为（documentId + content 前缀 hash）', () => {
    const tracker = new SearchResultDedupTracker();
    tracker.record('s1', 'q1', [
      { documentId: 'doc-1', content: '正文 A 内容' },
    ]);

    const overlap = tracker.check('s1', 'q2', [
      { documentId: 'doc-1', content: '正文 A 内容' },
    ]);

    expect(overlap.isHighOverlap).toBe(true);
  });

  it('chunk_id 优先于 chunk_hash（与检索侧身份口径一致）', () => {
    const tracker = new SearchResultDedupTracker();
    tracker.record('s1', 'q1', [
      {
        documentId: 'doc-1',
        content: PARENT,
        metadata: { chunk_id: 'id-1', chunk_hash: 'h1' },
      },
    ]);

    const overlap = tracker.check('s1', 'q2', [
      {
        documentId: 'doc-1',
        content: PARENT,
        metadata: { chunk_id: 'id-1', chunk_hash: 'h1' },
      },
    ]);

    expect(overlap.isHighOverlap).toBe(true);
  });
});
