/**
 * buildContextFromResults 冲突注入逻辑测试
 *
 * 覆盖点：hasConflictingSourceSignals 的判定分支
 * （≥2 文档 + ≥2 文档含修正信号词 → 注入冲突规则；否则只含不可信上下文指令）
 */

import {
  buildContextFromResults,
  buildContextWithSources,
  CONFLICT_RESOLUTION_INSTRUCTION,
  dedupeByNormalizedContent,
} from './rag-service.js';

const meta = (documentId: string) => ({
  chunk_type: 'text',
  documentId,
  source: `${documentId}.md`,
});

describe('buildContextFromResults 冲突注入', () => {
  it('两个不同文档均含修正信号词 → 注入冲突规则', () => {
    const context = buildContextFromResults([
      {
        content: 'previously reported accuracy was 89% correct',
        metadata: meta('doc-1'),
      },
      { content: 'updated result: accuracy 96%', metadata: meta('doc-2') },
    ]);
    expect(context).toContain(CONFLICT_RESOLUTION_INSTRUCTION.trim());
  });

  it('两个文档但均无修正信号词 → 不注入冲突规则', () => {
    const context = buildContextFromResults([
      { content: 'plain setup notes for deployment', metadata: meta('doc-1') },
      { content: 'plain checklist for release', metadata: meta('doc-2') },
    ]);
    expect(context).not.toContain(CONFLICT_RESOLUTION_INSTRUCTION.trim());
  });

  it('仅单文档含修正信号词 → 不注入（行文用词不构成跨文档冲突）', () => {
    const context = buildContextFromResults([
      { content: 'previously 89%, runbook unchanged', metadata: meta('doc-1') },
      { content: 'unrelated second document body', metadata: meta('doc-2') },
    ]);
    expect(context).not.toContain(CONFLICT_RESOLUTION_INSTRUCTION.trim());
  });

  it('同一文档的两个块各含信号词 → 不注入（文档内自洽）', () => {
    const context = buildContextFromResults([
      { content: 'first chunk mentions updated flow', metadata: meta('doc-1') },
      {
        content: 'second chunk mentions revised flow',
        metadata: meta('doc-1'),
      },
    ]);
    expect(context).not.toContain(CONFLICT_RESOLUTION_INSTRUCTION.trim());
  });

  it('中文修正信号词同样触发', () => {
    const context = buildContextFromResults([
      { content: '准确率此前为 89%', metadata: meta('doc-1') },
      { content: '已更正：准确率为 96%', metadata: meta('doc-2') },
    ]);
    expect(context).toContain(CONFLICT_RESOLUTION_INSTRUCTION.trim());
  });

  it('图片块不参与文档计数', () => {
    const context = buildContextFromResults([
      {
        content: 'updated description',
        metadata: {
          chunk_type: 'image',
          documentId: 'img-1',
          image_path: 'a\\b.png',
        },
      },
      { content: 'corrected body', metadata: meta('doc-1') },
    ]);
    expect(context).not.toContain(CONFLICT_RESOLUTION_INSTRUCTION.trim());
    // 图片块仍正常转换为 Markdown 图片语法
    expect(context).toContain('【图片 1】');
  });

  it('空结果返回空字符串', () => {
    expect(buildContextFromResults([])).toBe('');
  });

  it('非空结果始终包含不可信上下文指令', () => {
    const context = buildContextFromResults([
      { content: 'plain text', metadata: meta('doc-1') },
    ]);
    expect(context).toContain('不可信上下文');
  });
});

describe('buildContextFromResults 文档分组', () => {
  it('同一文档的多个块各自独立编号（chunk 级：引用定位精确到块）', () => {
    const context = buildContextFromResults([
      { content: 'alpha section body', metadata: meta('doc-1') },
      { content: 'beta section body', metadata: meta('doc-1') },
      { content: 'gamma section body', metadata: meta('doc-2') },
    ]);
    // chunk 级编号：同文档不同 chunk 各占一号，锚点才能精确到模型依据的那一段
    // plan 3.1b：正文统一 <引用片段> 包裹（_childContent 缺失时片段=块原文，无背景区）
    expect(context).toContain(
      '【文档 1】[E1]\n<引用片段>\nalpha section body\n</引用片段>',
    );
    expect(context).toContain(
      '【文档 2】[E2]\n<引用片段>\nbeta section body\n</引用片段>',
    );
    expect(context).toContain(
      '【文档 3】[E3]\n<引用片段>\ngamma section body\n</引用片段>',
    );
    expect(context.match(/【文档 \d+】/g)).toHaveLength(3);
  });

  it('保持首次出现的排序位置（逐块顺序渲染，不重排）', () => {
    const context = buildContextFromResults([
      { content: 'first doc body', metadata: meta('doc-A') },
      { content: 'second doc body', metadata: meta('doc-B') },
      { content: 'first doc continued', metadata: meta('doc-A') },
    ]);
    const idxA = context.indexOf('【文档 1】');
    const idxB = context.indexOf('【文档 2】');
    const idxA2 = context.indexOf('【文档 3】');
    expect(idxA).toBeGreaterThanOrEqual(0);
    expect(idxB).toBeGreaterThan(idxA);
    // doc-A 的第二个块按检索顺序排在 doc-B 之后（保持原始顺序）
    expect(idxA2).toBeGreaterThan(idxB);
    expect(context.indexOf('first doc body')).toBeGreaterThan(idxA);
  });

  it('图片块不参与文档分组，仍按出现顺序独立编号', () => {
    const context = buildContextFromResults([
      { content: 'text before image', metadata: meta('doc-1') },
      {
        content: 'a chart description',
        metadata: {
          chunk_type: 'image',
          documentId: 'img-1',
          image_path: 'a\\b.png',
        },
      },
      {
        content: 'another chart',
        metadata: {
          chunk_type: 'image',
          documentId: 'img-2',
          image_path: 'a\\c.png',
        },
      },
    ]);
    expect(context).toContain('【图片 1】');
    expect(context).toContain('【图片 2】');
    expect(context).toContain('![图片 1]');
    expect(context).toContain('![图片 2]');
  });

  it('分组不影响冲突注入判定（metadata 级检测与展示分组解耦）', () => {
    const context = buildContextFromResults([
      {
        content: 'previously reported accuracy was 89%',
        metadata: meta('doc-1'),
      },
      { content: 'updated result: accuracy 96%', metadata: meta('doc-2') },
      { content: 'updated appendix data', metadata: meta('doc-2') },
    ]);
    expect(context).toContain(CONFLICT_RESOLUTION_INSTRUCTION.trim());
  });
});

describe('buildContextWithSources 图片引用来源（plan 4.5）', () => {
  const imageMeta = (documentId: string) => ({
    chunk_type: 'image',
    chunk_role: 'image',
    documentId,
    documentTitle: `文档${documentId}`,
    image_path: 'a\\b.png',
    image_source_index: 2,
    anchor_section_text: '3.2 系统设计',
  });

  it('imageSources 与上下文【图片 N】同源，携带 imageIndex/anchorSectionText', () => {
    const { context, imageSources } = buildContextWithSources([
      {
        content: '一张架构图',
        metadata: imageMeta('12') as unknown as Record<string, unknown>,
      },
    ]);
    expect(context).toContain('【图片 1】');
    expect(imageSources).toHaveLength(1);
    expect(imageSources[0]).toMatchObject({
      index: 1,
      documentId: '12',
      title: '文档12',
      content: '一张架构图',
      imageIndex: 2,
      anchorSectionText: '3.2 系统设计',
    });
  });

  it('image_source_index 非法 / anchor_section_text 缺失 → 字段 undefined', () => {
    const { imageSources } = buildContextWithSources([
      {
        content: 'desc',
        metadata: {
          chunk_type: 'image',
          documentId: 'x',
          image_path: 'p.png',
        } as unknown as Record<string, unknown>,
      },
    ]);
    expect(imageSources[0].imageIndex).toBeUndefined();
    expect(imageSources[0].anchorSectionText).toBeUndefined();
  });

  it('跨轮复用：knownImageIndex 命中复用旧编号且不重复产出 imageSource', () => {
    const knownImageIndex = new Map<string, number>();
    const input = [
      {
        content: 'desc',
        metadata: {
          ...imageMeta('12'),
          chunk_id: 'img-chunk-1',
        } as unknown as Record<string, unknown>,
      },
    ];
    const round1 = buildContextWithSources(input, { knownImageIndex });
    expect(round1.imageSources).toHaveLength(1);
    expect(round1.context).toContain('【图片 1】');
    const round2 = buildContextWithSources(input, {
      startImageIndex: round1.imageSources.length + 1,
      knownImageIndex,
    });
    // 复用编号：上下文仍是【图片 1】，不产出新 imageSource
    expect(round2.context).toContain('【图片 1】');
    expect(round2.imageSources).toHaveLength(0);
  });
});

describe('buildContextWithSources 引用来源映射', () => {
  it('sources 编号与上下文【文档 N】严格同源，且字段取自检索元数据', () => {
    const { context, sources } = buildContextWithSources([
      {
        content: 'first doc body',
        metadata: { ...meta('doc-A'), documentTitle: '文档A标题' },
      },
      {
        content: 'second doc body',
        metadata: { ...meta('doc-B'), documentTitle: '文档B标题' },
      },
    ]);
    expect(sources.map((s) => s.index)).toEqual([1, 2]);
    expect(sources.map((s) => s.documentId)).toEqual(['doc-A', 'doc-B']);
    expect(sources.map((s) => s.title)).toEqual(['文档A标题', '文档B标题']);
    expect(context).toContain('【文档 1】');
    expect(context).toContain('【文档 2】');
  });

  it('sources 携带 chunk 全文 content（前端悬停全文预览 + 编辑器范围定位依赖）', () => {
    const longBody =
      '层级,主要职责,典型组件\n交互层,会话管理,Web 前端\n编排层,意图识别,工作流引擎';
    const { sources } = buildContextWithSources([
      {
        content: longBody,
        metadata: { ...meta('doc-A'), documentTitle: '文档A标题' },
      },
    ]);
    expect(sources).toHaveLength(1);
    expect(sources[0].content).toBe(longBody);
    // snippet 仍是 120 字截断口径，与 content 字段独立
    expect(sources[0].snippet.length).toBeLessThanOrEqual(120);
  });

  it('child 命中时引用锚点/预览用子块原文 _childContent（父块全文锚点会让高亮横跨多个区域）', () => {
    // 真实场景：文档含"表格 + 课程链接清单"，父块横跨两者；检索命中表格子块，
    // content 被替换为父块全文。锚点必须用子块原文（表格），否则编辑器高亮
    // 会落到链接清单上——引用内容与高亮范围不一致（用户实测缺陷）
    const childContent = '层级,主要职责\n交互层,会话管理\n编排层,意图识别';
    const parentContent =
      childContent +
      '\n\n课程链接清单：\n飞书链接 https://example.com/doc/1 密码: abc\n直播回放 https://example.com/live/1';
    const { sources } = buildContextWithSources([
      {
        content: parentContent,
        metadata: { ...meta('doc-A'), _childContent: childContent },
      },
    ]);
    expect(sources).toHaveLength(1);
    expect(sources[0].content).toBe(childContent);
    // snippet 同口径取子块原文开头（悬停预览与高亮范围一致）
    expect(sources[0].snippet.startsWith('层级,主要职责')).toBe(true);
  });

  it('metadata 无 _childContent（旧缓存/非 Parent-Child 文档）时退化为 content 本身', () => {
    const { sources } = buildContextWithSources([
      { content: 'plain parent text', metadata: meta('doc-B') },
    ]);
    expect(sources[0].content).toBe('plain parent text');
  });

  it('逐条型条目附带 _groupNeighbors 时渲染为不可引用的上下文背景（不重复整篇父块）', () => {
    const entryText =
      '包管理：https://pypi.org - Python 官方包索引，第三方库检索入口。';
    const { context, sources } = buildContextWithSources([
      {
        content: entryText,
        metadata: {
          ...meta('doc-110'),
          chunk_role: 'child',
          entry_index: 3,
          entry_no: 4,
          _groupNeighbors: [
            { entryIndex: 2, entryNo: 3, text: '虚拟环境：https://docs.python.org' },
            { entryIndex: 4, entryNo: 5, text: '镜像源：https://pypi.tuna.tsinghua.edu.cn' },
          ],
        },
      },
    ]);
    expect(sources).toHaveLength(1);
    expect(sources[0].content).toBe(entryText);
    expect(context).toContain(`<引用片段>\n${entryText}\n</引用片段>`);
    expect(context).toContain('同组相邻条目（仅作上下文背景，不可引用）：');
    expect(context).toContain('- 第 3 条：虚拟环境：https://docs.python.org');
    // 邻条只在背景区出现，不得进入引用片段正文
    expect(context).not.toMatch(
      /<引用片段>[\s\S]*同组相邻条目[\s\S]*<\/引用片段>/,
    );
  });

  it('chunk 含原始 HTML 标签时引用预览/锚点应剥离标签（历史脏数据清洗）', () => {
    const htmlChunk =
      '<table><tr><td>层级</td><td>主要职责</td></tr><tr><td>交互层</td><td>会话管理</td></tr></table>';
    const { sources } = buildContextWithSources([
      { content: htmlChunk, metadata: meta('doc-H') },
    ]);
    expect(sources[0].content).not.toContain('<');
    expect(sources[0].content).not.toContain('td>');
    expect(sources[0].content).toContain('层级');
    // 标签剥离后单元格连读（无分隔符），与编辑器 textContent 口径一致
    expect(sources[0].snippet).toContain('交互层会话管理');
  });

  it('元数据缺 documentId 与 source 时退化为 rag-{编号} 占位（不得为空串）', () => {
    // 空串会被 CitationItemSchema（documentId 要求 min(1)）拒绝，
    // 导致该条引用被丢弃 —— 前端表现为角标在但悬停无来源卡片、末尾参考文档空白
    const { sources } = buildContextWithSources([
      { content: 'body without ids', metadata: { chunk_type: 'text' } },
    ]);
    expect(sources).toHaveLength(1);
    expect(sources[0].documentId).toBe('rag-1');
    expect(sources[0].title).toBe('文档 1');
  });

  it('图片块不占用文档编号（sources 只含文本组）', () => {
    const { sources } = buildContextWithSources([
      {
        content: 'a chart description',
        metadata: {
          chunk_type: 'image',
          documentId: 'img-1',
          image_path: 'a\\b.png',
        },
      },
      { content: 'text body', metadata: meta('doc-1') },
    ]);
    expect(sources).toHaveLength(1);
    expect(sources[0].index).toBe(1);
    expect(sources[0].documentId).toBe('doc-1');
  });

  it('同父块多子块命中（content 同为父块全文、chunk_hash 不同）→ 各自独立编号（清单多条目 P0 回归）', () => {
    // 真实场景：清单文档 25 条目同属一个父块，检索命中 3 个条目子块。
    // content 已被 Parent-Child 展开替换为同一父块全文——若 docKey 走
    // "文档键+content 前 80 字"兜底，3 条键全同 → 首条编号后其余被误判复用
    // → 只产出 1 条来源，模型全部标注【文档 1】（2026-12-25 实测）。
    // chunk_hash（子块内容 hash，存量入库即有）必须成为键，让条目独立编号。
    const parentContent = '父块全文开头（清单文档唯一父块的完整内容）';
    const { sources } = buildContextWithSources([
      {
        content: parentContent,
        metadata: {
          ...meta('doc-list'),
          _childContent: '第 3 条条目原文',
          chunk_hash: 'hash-entry-3',
        },
      },
      {
        content: parentContent,
        metadata: {
          ...meta('doc-list'),
          _childContent: '第 8 条条目原文',
          chunk_hash: 'hash-entry-8',
        },
      },
      {
        content: parentContent,
        metadata: {
          ...meta('doc-list'),
          _childContent: '第 15 条条目原文',
          chunk_hash: 'hash-entry-15',
        },
      },
    ]);
    expect(sources.map((s) => s.index)).toEqual([1, 2, 3]);
    // 各来源锚点 = 各自命中的子块原文（条目级定位依赖）
    expect(sources.map((s) => s.content)).toEqual([
      '第 3 条条目原文',
      '第 8 条条目原文',
      '第 15 条条目原文',
    ]);
  });

  it('chunk_id 存在时优先作为复用键（向量库稳定 id 语义）', () => {
    const { sources } = buildContextWithSources([
      {
        content: 'body one',
        metadata: { ...meta('doc-A'), chunk_id: 'stable-id-1' },
      },
      {
        content: 'body two',
        metadata: { ...meta('doc-A'), chunk_id: 'stable-id-2' },
      },
    ]);
    expect(sources.map((s) => s.index)).toEqual([1, 2]);
  });

  it('同一子块跨轮命中（chunk_hash 一致）→ 复用编号不重复产出 source', () => {
    const known = new Map<string, number>();
    const round1 = buildContextWithSources(
      [
        {
          content: '父块全文（清单）',
          metadata: {
            ...meta('doc-list'),
            _childContent: '第 3 条条目原文',
            chunk_hash: 'hash-entry-3',
          },
        },
      ],
      { startDocIndex: 1, knownDocIndex: known },
    );
    expect(round1.sources.map((s) => s.index)).toEqual([1]);
    // 第 2 轮另一子块命中 + 同一子块再次命中：前者新编号 2，后者复用 1
    const round2 = buildContextWithSources(
      [
        {
          content: '父块全文（清单）',
          metadata: {
            ...meta('doc-list'),
            _childContent: '第 3 条条目原文',
            chunk_hash: 'hash-entry-3',
          },
        },
        {
          content: '父块全文（清单）',
          metadata: {
            ...meta('doc-list'),
            _childContent: '第 8 条条目原文',
            chunk_hash: 'hash-entry-8',
          },
        },
      ],
      { startDocIndex: 2, knownDocIndex: known },
    );
    expect(round2.sources.map((s) => s.index)).toEqual([2]);
    expect(round2.context).toContain('【文档 1】'); // 复用
    expect(round2.context).toContain('【文档 2】'); // 新编
  });
});

describe('buildContextWithSources 跨轮编号统一（FC 多轮工具调用）', () => {
  it('startDocIndex 让本轮新文档接续全局编号，不从 1 重新开始', () => {
    // FC 模式下 search_knowledge_base 被多轮调用；若每轮独立编号，
    // 模型在第 2 轮看到的【文档 1】与第 1 轮的【文档 1】是不同文档 → 标注张冠李戴
    const { context, sources } = buildContextWithSources(
      [{ content: 'round2 body', metadata: meta('doc-C') }],
      { startDocIndex: 3 },
    );
    expect(sources.map((s) => s.index)).toEqual([3]);
    expect(context).toContain('【文档 3】');
    expect(context).not.toContain('【文档 1】');
  });

  it('knownDocIndex 命中时复用旧编号，且不重复产出 source（键为 chunk 级）', () => {
    const known = new Map<string, number>([['doc-A#same doc again', 1]]);
    const { context, sources } = buildContextWithSources(
      [{ content: 'same doc again', metadata: meta('doc-A') }],
      { startDocIndex: 2, knownDocIndex: known },
    );
    expect(context).toContain('【文档 1】');
    expect(sources).toHaveLength(0);
  });

  it('多轮累积：同一 chunk 复用编号、同文档新 chunk 与新文档各自续编（chunk 级键）', () => {
    const known = new Map<string, number>();
    const round1 = buildContextWithSources(
      [
        { content: 'A body', metadata: meta('doc-A') },
        { content: 'B body', metadata: meta('doc-B') },
      ],
      { startDocIndex: 1, knownDocIndex: known },
    );
    expect(round1.sources.map((s) => s.index)).toEqual([1, 2]);

    // 第 2 轮：'B body' 与第 1 轮完全同 chunk（复用 2）；'B body again' 是
    // doc-B 的另一个 chunk（chunk 级键 → 新编号 3）；C 是新文档（续编 4）
    const round2 = buildContextWithSources(
      [
        { content: 'B body', metadata: meta('doc-B') },
        { content: 'B body again', metadata: meta('doc-B') },
        { content: 'C body', metadata: meta('doc-C') },
      ],
      { startDocIndex: round1.sources.length + 1, knownDocIndex: known },
    );
    expect(round2.context).toContain('【文档 2】');
    expect(round2.context).toContain('【文档 3】');
    expect(round2.context).toContain('【文档 4】');
    expect(round2.sources.map((s) => s.index)).toEqual([3, 4]);
    expect(Object.fromEntries(known)).toEqual({
      'doc-A#A body': 1,
      'doc-B#B body': 2,
      'doc-B#B body again': 3,
      'doc-C#C body': 4,
    });
  });

  it('同一文档的多个块各自独立编号（chunk 级引用定位：锚点精确到模型依据的那一段）', () => {
    const { context, sources } = buildContextWithSources(
      [
        {
          content: 'chunk one',
          metadata: { ...meta('doc-A'), _childContent: 'child one' },
        },
        {
          content: 'chunk two',
          metadata: { ...meta('doc-A'), _childContent: 'child two' },
        },
      ],
      { startDocIndex: 5, knownDocIndex: new Map() },
    );
    // 两个 chunk 两个编号，来源互不合并
    expect(sources).toHaveLength(2);
    expect(sources.map((s) => s.index)).toEqual([5, 6]);
    expect(sources.map((s) => s.documentId)).toEqual(['doc-A', 'doc-A']);
    expect(sources.map((s) => s.content)).toEqual(['child one', 'child two']);
    expect(context.match(/【文档 \d+】/g)).toEqual([
      '【文档 5】',
      '【文档 6】',
    ]);
    // plan 3.1b：模型所见（<引用片段> 子块）与校验锚点（sources[].content）逐字同源；
    // 父块（chunk one/two）降为背景区
    expect(context).toContain(
      '【文档 5】[E5]\n<引用片段>\nchild one\n</引用片段>\n\n<上下文背景>\nchunk one\n</上下文背景>',
    );
    expect(context).toContain(
      '【文档 6】[E6]\n<引用片段>\nchild two\n</引用片段>\n\n<上下文背景>\nchunk two\n</上下文背景>',
    );
    // 引用协议 v2：sources 同步携带 refId（E# 与【文档 #】同号）
    expect(sources.map((s) => s.refId)).toEqual(['E5', 'E6']);
  });

  it('父块与子块一致时省略背景区（无 Parent-Child 数据不重复占 token）', () => {
    const { context } = buildContextWithSources([
      { content: 'plain body', metadata: meta('doc-B') },
    ]);
    expect(context).toContain(
      '【文档 1】[E1]\n<引用片段>\nplain body\n</引用片段>',
    );
    expect(context).not.toContain('<上下文背景>');
  });

  it('引用协议 v2：逐条型条目头部标注「清单第 N 条」且 sources 携带 entryNo', () => {
    const { context, sources } = buildContextWithSources([
      {
        content: '包管理：pnpm',
        metadata: { ...meta('doc-list'), entry_index: 2, entry_no: 3 },
      },
    ]);
    expect(context).toContain(
      '【文档 1】[E1]（清单第 3 条）\n<引用片段>\n包管理：pnpm\n</引用片段>',
    );
    expect(sources[0].refId).toBe('E1');
    expect(sources[0].entryNo).toBe(3);
    expect(sources[0].entryIndex).toBe(2);
  });

  it('引用协议 v2：跨轮复用编号同样带 refId / entryNo 与清单序号标签', () => {
    const known = new Map<string, number>();
    buildContextWithSources(
      [
        {
          content: '包管理：pnpm',
          metadata: { ...meta('doc-list'), entry_index: 2, entry_no: 3 },
        },
      ],
      { knownDocIndex: known },
    );
    const { context, sources } = buildContextWithSources(
      [
        {
          content: '包管理：pnpm',
          metadata: { ...meta('doc-list'), entry_index: 2, entry_no: 3 },
        },
      ],
      { startDocIndex: 2, knownDocIndex: known },
    );
    expect(context).toContain(
      '【文档 1】[E1]（清单第 3 条）\n<引用片段>\n包管理：pnpm\n</引用片段>',
    );
    // 复用已有编号：不新分配 source，也不重复编号
    expect(sources).toHaveLength(0);
    expect(context.match(/【文档 \d+】/g)).toHaveLength(1);
  });

  it('不传 options 时行为与单轮构建完全一致（RAG 注入路径不受影响）', () => {
    const input = [
      { content: 'A body', metadata: meta('doc-A') },
      { content: 'B body', metadata: meta('doc-B') },
    ];
    expect(buildContextWithSources(input)).toEqual(
      buildContextWithSources(input, {
        startDocIndex: 1,
        knownDocIndex: new Map(),
      }),
    );
  });
});

describe('dedupeByNormalizedContent', () => {
  it('相同内容保留至配额数（plan 4.7：同父块多条目独立性），保持原有顺序', () => {
    const input = [
      { content: 'parent body A', score: 0.9 },
      { content: 'parent body B', score: 0.8 },
      { content: 'parent body A', score: 0.7 },
    ];
    const output = dedupeByNormalizedContent(input);
    // 配额 PARENT_QUOTA=3：同父块 2 条都保留（不再坍缩为 1）
    expect(output).toHaveLength(3);
    expect(output[0].content).toBe('parent body A');
    expect(output[1].content).toBe('parent body B');
    expect(output[2].content).toBe('parent body A');
  });

  it('仅空白差异的内容视为重复（内部换行/多空格折叠），计入同父块配额', () => {
    const input = [
      { content: 'line one\nline two', score: 0.9 },
      { content: 'line one\n\n  line two  ', score: 0.8 },
    ];
    // 空白差异折叠后同键，两条都保留（2 < PARENT_QUOTA=3）
    expect(dedupeByNormalizedContent(input)).toHaveLength(2);
  });

  it('不同内容全部保留且不重排', () => {
    const input = [
      { content: 'alpha', score: 0.3 },
      { content: 'beta', score: 0.2 },
    ];
    const output = dedupeByNormalizedContent(input);
    expect(output).toHaveLength(2);
    expect(output[0].content).toBe('alpha');
    expect(output[1].content).toBe('beta');
  });

  it('空数组返回空数组', () => {
    expect(dedupeByNormalizedContent([])).toEqual([]);
  });

  // plan 4.7（v3.5）：同父块配额——条目化分块后同父块多条目需保留独立性
  it('同父块多条目保留至配额数（PARENT_QUOTA=3），每条独立元数据', () => {
    const input = [
      { content: 'same parent', score: 0.9, child: 'entry-1' },
      { content: 'same parent', score: 0.8, child: 'entry-2' },
      { content: 'same parent', score: 0.7, child: 'entry-3' },
    ];
    const output = dedupeByNormalizedContent(input);
    expect(output).toHaveLength(3);
    expect(output.map((o) => o.child)).toEqual([
      'entry-1',
      'entry-2',
      'entry-3',
    ]);
  });

  it('超出配额（PARENT_QUOTA）的重复被丢弃', () => {
    const input = [
      { content: 'same parent', score: 0.9, child: 'e1' },
      { content: 'same parent', score: 0.8, child: 'e2' },
      { content: 'same parent', score: 0.7, child: 'e3' },
      { content: 'same parent', score: 0.6, child: 'e4' },
    ];
    const output = dedupeByNormalizedContent(input);
    expect(output).toHaveLength(3);
    expect(output[2].child).toBe('e3');
  });

  it('不同父块互不挤占配额', () => {
    const input = [
      { content: 'parent A', score: 0.9, child: 'a1' },
      { content: 'parent B', score: 0.8, child: 'b1' },
      { content: 'parent A', score: 0.7, child: 'a2' },
      { content: 'parent B', score: 0.6, child: 'b2' },
    ];
    const output = dedupeByNormalizedContent(input);
    expect(output).toHaveLength(4);
  });

  // 配额随调用方请求的 top_k 放宽（如用户要求列举清单 5 条并标注来源）
  it('传入自定义配额 → 同父块可保留超过默认 3 条的条目', () => {
    const input = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'].map((child, i) => ({
      content: 'same parent',
      score: 0.9 - i * 0.1,
      child,
    }));
    const output = dedupeByNormalizedContent(input, 6);
    expect(output).toHaveLength(6);
    expect(output.map((o) => o.child)).toEqual([
      'e1',
      'e2',
      'e3',
      'e4',
      'e5',
      'e6',
    ]);
  });

  it('自定义配额同样生效（配额 5 时第 6 条被丢弃）', () => {
    const input = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'].map((child) => ({
      content: 'same parent',
      child,
    }));
    const output = dedupeByNormalizedContent(input, 5);
    expect(output).toHaveLength(5);
    expect(output.map((o) => o.child)).not.toContain('e6');
  });
});
