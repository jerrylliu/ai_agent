/**
 * fundamentals/vector-store/doc-tree.spec.ts
 *
 * Doc Tree 多层化纯函数单元测试：
 *   1. splitMarkdownSections：H2/H3 切分、围栏代码块跳过、无标题返回空、path 拼接、offset 区间
 *   2. isSectionPathUnder：前缀判定
 *   3. applySectionBudget：最小长度门槛、H2/H3 超限最长优先、被删 H2 连带删 H3、输出顺序
 *   4. buildSectionChunkMetadata：哨兵值 -2/-3、chunk_role、section_path
 *
 * 重依赖（ChromaDB / BM25 / LLM / 全局 config）全部 mock，
 * 只验证切分与预算这类纯逻辑（这些是让位链与摘要成本控制的前提）。
 */

jest.mock('../logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

// config 整体 mock：避免 zod fail-fast 依赖完整环境变量
jest.mock('../config', () => ({
  config: {
    docTreeEnabled: false,
    docTreeSectionSummaryEnabled: false,
    docTreeMinSectionChars: 200,
    docTreeMaxH2PerDoc: 12,
    docTreeMaxH3PerH2: 8,
    retrievalMaxHops: 2,
  },
}));

jest.mock('../event-bus', () => ({
  eventBus: { emit: jest.fn() },
}));

jest.mock('./store-state', () => ({
  BATCH_SIZE: 20,
  initializeVectorStore: jest.fn(),
  getEmbeddingSemaphore: jest.fn(() => ({
    acquire: jest.fn().mockResolvedValue('id'),
    release: jest.fn(),
  })),
  getBM25Index: jest.fn(),
  getBM25DocumentStore: jest.fn(() => new Map()),
}));

jest.mock('./bm25-index', () => ({
  initializeBM25Index: jest.fn().mockResolvedValue(undefined),
  addToBM25Index: jest.fn().mockResolvedValue(undefined),
  saveBM25Index: jest.fn().mockResolvedValue(undefined),
  deleteFromBM25Index: jest.fn(),
}));

jest.mock('./vector-crud', () => ({
  computeChunkHash: (text: string) => `hash-${text.length}`,
}));

jest.mock('./doc-summary', () => ({
  addDocSummaryChunk: jest.fn().mockResolvedValue(false),
  generateSummaryText: jest.fn().mockResolvedValue({
    summary: 'mock summary',
    byLLM: false,
  }),
  truncateSummarySource: (text: string, maxChars: number) =>
    text.length > maxChars ? text.slice(0, maxChars) : text,
  SUMMARY_SOURCE_MAX_CHARS: 6000,
  SUMMARY_MAX_CHARS: 500,
}));

import {
  splitMarkdownSections,
  isSectionPathUnder,
  findSectionPathByOffset,
  applySectionBudget,
  buildSectionChunkMetadata,
  SECTION_PATH_SEPARATOR,
  type MarkdownSection,
} from './doc-tree';

/** 构造测试用章节（applySectionBudget / 元数据测试） */
function mkSection(
  level: 2 | 3,
  title: string,
  path: string,
  charCount: number,
): MarkdownSection {
  return {
    level,
    title,
    path,
    text: `${title} 正文`,
    charCount,
    startOffset: 0,
    endOffset: charCount,
  };
}

describe('splitMarkdownSections', () => {
  const text = [
    '# 文档标题',
    '',
    '## 第一节',
    '第一节正文内容',
    '',
    '### 1.1 小节',
    '小节正文内容',
    '',
    '## 第二节',
    '第二节正文内容',
  ].join('\n');

  it('应按 H2/H3 切分并保持原文顺序', () => {
    const sections = splitMarkdownSections(text);
    expect(sections.map((s) => s.level)).toEqual([2, 3, 2]);
    expect(sections.map((s) => s.title)).toEqual([
      '第一节',
      '1.1 小节',
      '第二节',
    ]);
  });

  it('H2 path 为标题本身，H3 path 为 `H2 > H3`', () => {
    const sections = splitMarkdownSections(text);
    expect(sections[0].path).toBe('第一节');
    expect(sections[1].path).toBe(`第一节${SECTION_PATH_SEPARATOR}1.1 小节`);
    expect(sections[2].path).toBe('第二节');
  });

  it('offset 区间应精确对应原文切片', () => {
    const sections = splitMarkdownSections(text);
    for (const section of sections) {
      expect(text.slice(section.startOffset, section.endOffset)).toBe(
        section.text,
      );
    }
    // H2 区间到下一个同级/更高级标题为止（包含其下 H3）；H3 到下一个 H3/H2 为止
    expect(sections[0].startOffset).toBe(text.indexOf('## 第一节'));
    expect(sections[0].endOffset).toBe(text.indexOf('## 第二节'));
    expect(sections[1].startOffset).toBe(text.indexOf('### 1.1 小节'));
    expect(sections[1].endOffset).toBe(text.indexOf('## 第二节'));
    expect(sections[2].endOffset).toBe(text.length);
  });

  it('charCount 为章节文本（去首尾空白后）的长度', () => {
    const sections = splitMarkdownSections(text);
    for (const section of sections) {
      expect(section.charCount).toBe(section.text.trim().length);
      expect(section.charCount).toBeGreaterThan(0);
    }
  });

  it('围栏代码块内的 # 行不应被识别为标题', () => {
    const withFence = [
      '# 标题',
      '## 真章节',
      '正文',
      '```bash',
      '# 代码注释不是标题',
      '## 也不是标题',
      '```',
      '### 真小节',
      '小节正文',
    ].join('\n');
    const sections = splitMarkdownSections(withFence);
    expect(sections.map((s) => s.title)).toEqual(['真章节', '真小节']);
    expect(sections.map((s) => s.path)).toEqual([
      '真章节',
      `真章节${SECTION_PATH_SEPARATOR}真小节`,
    ]);
  });

  it('~~~ 围栏同样应跳过内部 # 行', () => {
    const withTilde = [
      '## 章节',
      '正文',
      '~~~',
      '## 不是标题',
      '~~~',
      '### 小节',
    ].join('\n');
    const sections = splitMarkdownSections(withTilde);
    expect(sections.map((s) => s.title)).toEqual(['章节', '小节']);
  });

  it('无 H2/H3 的纯文本应返回空数组', () => {
    expect(splitMarkdownSections('只有一行正文，没有任何标题')).toEqual([]);
    expect(splitMarkdownSections('# 只有 H1\n正文')).toEqual([]);
    expect(splitMarkdownSections('')).toEqual([]);
  });

  it('H1 应重置 H2 上下文（新 H1 下的 H3 不继承旧 H2 前缀）', () => {
    const multiH1 = ['## 旧章节', '### 旧小节', '# 新文档', '### 新小节'].join(
      '\n',
    );
    const sections = splitMarkdownSections(multiH1);
    const newH3 = sections.find((s) => s.title === '新小节');
    expect(newH3).toBeDefined();
    // H1 之后未出现 H2，新 H3 退化为自身标题
    expect(newH3?.path).toBe('新小节');
  });
});

describe('isSectionPathUnder', () => {
  it('相同 path 视为在自身之下', () => {
    expect(isSectionPathUnder('A', 'A')).toBe(true);
  });

  it('以 `parent > ` 开头的子路径应命中', () => {
    expect(isSectionPathUnder(`A${SECTION_PATH_SEPARATOR}B`, 'A')).toBe(true);
    expect(
      isSectionPathUnder(
        `A${SECTION_PATH_SEPARATOR}B${SECTION_PATH_SEPARATOR}C`,
        'A',
      ),
    ).toBe(true);
  });

  it('仅标题前缀相同但非层级关系不应命中', () => {
    expect(isSectionPathUnder('AB', 'A')).toBe(false);
    expect(isSectionPathUnder('A > B', 'A > BC')).toBe(false);
  });

  it('空路径一律不命中', () => {
    expect(isSectionPathUnder('', 'A')).toBe(false);
    expect(isSectionPathUnder('A', '')).toBe(false);
  });
});

describe('findSectionPathByOffset', () => {
  const sections: MarkdownSection[] = [
    {
      level: 2,
      title: 'A',
      path: 'A',
      text: 'A section',
      charCount: 9,
      startOffset: 0,
      endOffset: 100,
    },
    {
      level: 3,
      title: 'A1',
      path: `A${SECTION_PATH_SEPARATOR}A1`,
      text: 'A1 section',
      charCount: 10,
      startOffset: 20,
      endOffset: 50,
    },
  ];

  it('命中 H3 区间应返回 H3 path（更深层级优先）', () => {
    expect(findSectionPathByOffset(sections, 30)).toBe(
      `A${SECTION_PATH_SEPARATOR}A1`,
    );
  });

  it('仅在 H2 区间内应返回 H2 path', () => {
    expect(findSectionPathByOffset(sections, 70)).toBe('A');
  });

  it('未命中任何区间返回 undefined', () => {
    expect(findSectionPathByOffset(sections, 150)).toBeUndefined();
  });
});

describe('applySectionBudget', () => {
  const opts = { minChars: 200, maxH2PerDoc: 2, maxH3PerH2: 2 };

  it('charCount < minChars 的章节应被剔除', () => {
    const sections = [
      mkSection(2, 'A', 'A', 300),
      mkSection(2, 'B', 'B', 100),
    ];
    const result = applySectionBudget(sections, opts);
    expect(result.map((s) => s.title)).toEqual(['A']);
  });

  it('每文档 H2 超限时按 charCount 降序保留前 N，且输出保持原文顺序', () => {
    const sections = [
      mkSection(2, 'A', 'A', 300),
      mkSection(2, 'B', 'B', 500),
      mkSection(2, 'C', 'C', 400),
    ];
    const result = applySectionBudget(sections, opts);
    // 保留 B(500) 与 C(400)，输出顺序仍为原文 B → C
    expect(result.map((s) => s.title)).toEqual(['B', 'C']);
  });

  it('每 H2 下 H3 超限时按 charCount 降序保留前 N', () => {
    const sections = [
      mkSection(2, 'P', 'P', 1000),
      mkSection(3, 'p1', `P${SECTION_PATH_SEPARATOR}p1`, 100),
      mkSection(3, 'p2', `P${SECTION_PATH_SEPARATOR}p2`, 500),
      mkSection(3, 'p3', `P${SECTION_PATH_SEPARATOR}p3`, 300),
    ];
    const result = applySectionBudget(sections, opts);
    expect(result.map((s) => s.title)).toEqual(['P', 'p2', 'p3']);
  });

  it('被剔除的 H2 应连带剔除其下 H3', () => {
    const sections = [
      mkSection(2, 'A', 'A', 100), // 低于 minChars，被剔除
      mkSection(3, 'A1', `A${SECTION_PATH_SEPARATOR}A1`, 500),
      mkSection(2, 'B', 'B', 300),
    ];
    const result = applySectionBudget(sections, opts);
    expect(result.map((s) => s.title)).toEqual(['B']);
  });

  it('无对应 H2 的孤立 H3 只做门槛过滤', () => {
    const sections = [
      mkSection(3, 'orphan-ok', 'orphan-ok', 300),
      mkSection(3, 'orphan-short', 'orphan-short', 100),
    ];
    const result = applySectionBudget(sections, opts);
    expect(result.map((s) => s.title)).toEqual(['orphan-ok']);
  });
});

describe('buildSectionChunkMetadata', () => {
  const baseMetadata = {
    documentId: 'doc-1',
    versionId: 'v-1',
    versionStatus: 'active',
  };

  it('H2 摘要块 chunk_index 哨兵应为 -2', () => {
    const section = mkSection(2, '章节', '章节', 300);
    const meta = buildSectionChunkMetadata(baseMetadata, '摘要文本', section);
    expect(meta.chunk_index).toBe(-2);
    expect(meta.chunk_role).toBe('section_summary');
    expect(meta.doc_type).toBe('summary');
    expect(meta.section_level).toBe(2);
    expect(meta.section_title).toBe('章节');
    expect(meta.section_path).toBe('章节');
  });

  it('H3 摘要块 chunk_index 哨兵应为 -3，且保留 section_path', () => {
    const section = mkSection(
      3,
      '小节',
      `章节${SECTION_PATH_SEPARATOR}小节`,
      300,
    );
    const meta = buildSectionChunkMetadata(baseMetadata, '摘要文本', section);
    expect(meta.chunk_index).toBe(-3);
    expect(meta.section_level).toBe(3);
    expect(meta.section_path).toBe(`章节${SECTION_PATH_SEPARATOR}小节`);
  });

  it('应继承 baseMetadata 并写入内容 hash', () => {
    const section = mkSection(2, '章节', '章节', 300);
    const meta = buildSectionChunkMetadata(baseMetadata, '摘要文本', section);
    expect(meta.documentId).toBe('doc-1');
    expect(meta.versionId).toBe('v-1');
    expect(meta.versionStatus).toBe('active');
    expect(typeof meta.chunk_hash).toBe('string');
  });

  it('summary_by_llm：传入时写入生成方式标记，缺省不写入（兼容旧数据）', () => {
    const section = mkSection(2, '章节', '章节', 300);
    // 评测定向重试 / 生产死信补偿按该字段定位降级摘要
    const tagged = buildSectionChunkMetadata(
      baseMetadata,
      '摘要文本',
      section,
      false,
    );
    expect(tagged.summary_by_llm).toBe(false);
    const legacy = buildSectionChunkMetadata(baseMetadata, '摘要文本', section);
    expect('summary_by_llm' in legacy).toBe(false);
  });
});
