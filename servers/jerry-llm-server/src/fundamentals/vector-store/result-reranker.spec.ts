/**
 * rerankResults 单元测试（keyword 降级策略，不依赖外部 API）
 *
 * 核心契约：Parent-Child 命中子块时，重排打分文本必须是子块原文（_childContent），
 * 不能用已被替换为父块全文的 content——否则同父块所有条目打分文本完全相同，
 * 重排无法区分"第 3 条"与"第 8 条"，指定条目常被裁掉（清单对抗样本 P0 同源）。
 */

import { rerankResults, type RerankableResult } from './result-reranker.js';

describe('rerankResults 子块原文打分', () => {
  const PARENT =
    '1. 代码托管 https://github.com\n3. 包管理 https://www.npmjs.com\n8. 类型系统 https://www.typescriptlang.org';

  const childResult = (child: string, score: number): RerankableResult => ({
    content: PARENT,
    metadata: { chunk_hash: child, _childContent: child },
    score,
  });

  it('同父块多条目（content 相同、_childContent 不同）→ 按子块原文命中排序', async () => {
    const results = await rerankResults(
      'npmjs 包管理',
      [
        childResult('8. 类型系统 https://www.typescriptlang.org', 0.5),
        childResult('3. 包管理 https://www.npmjs.com', 0.5),
      ],
      { strategy: 'keyword', originalScoreWeight: 0 },
    );

    // 命中 "包管理 / npmjs" 的子块应排第一
    expect(results[0].metadata._childContent).toContain('www.npmjs.com');
    expect(results[1].metadata._childContent).toContain('typescriptlang');
  });

  it('无 _childContent（普通块）时退化为 content 打分（不影响既有行为）', async () => {
    const results = await rerankResults(
      'npmjs',
      [
        { content: '完全无关的说明文本', metadata: {}, score: 0.5 },
        { content: '包管理 npmjs 官方入口', metadata: {}, score: 0.5 },
      ],
      { strategy: 'keyword', originalScoreWeight: 0 },
    );

    expect(results[0].content).toContain('npmjs');
  });
});
