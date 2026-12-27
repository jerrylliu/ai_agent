/**
 * fundamentals/vector-store/text-splitter.spec.ts
 *
 * 文本切分器单元测试
 * 覆盖：textSplitter / codeSplitter / markdownSplitter / isMarkdownContent / getSplitterByFileType
 */

import {
  textSplitter,
  codeSplitter,
  markdownSplitter,
  isMarkdownContent,
  getSplitterByFileType,
  getAdaptiveChunkingProfile,
  parentChildSplit,
  detectListLikeStructure,
  detectTableRowsStructure,
  reflowBrokenEntries,
  splitParentByEntries,
  matchChildChunkToBlocks,
  normalizeEntryText,
  classifyNonEntryBlock,
  LIST_MIN_LINES,
  LIST_URL_RATIO,
  LIST_MAX_ENTRY_CHARS,
  ENTRY_GROUP_SIZE,
} from './text-splitter';

// ==================== Phase 2a 结构感知分块 ====================

describe('reflowBrokenEntries（行重组，plan 4.2b）', () => {
  it('URL 被折断：前半段无标点收尾 + 下一行 URL 开头 → 合并', () => {
    const lines = [
      '文档链接如下 https://z29gaa.xetslk',
      '.com/s/abc123 提取码： K1',
    ];
    expect(reflowBrokenEntries(lines)).toHaveLength(1);
    expect(reflowBrokenEntries(lines)[0]).toContain('.com/s/abc123');
  });

  it('凭据值折行：前行"密码："冒号悬空 → 与下一行合并', () => {
    const lines = ['https://x.com/s/abc123 提取码：', 'K1X9'];
    expect(reflowBrokenEntries(lines)).toHaveLength(1);
    expect(reflowBrokenEntries(lines)[0]).toBe(
      'https://x.com/s/abc123 提取码： K1X9',
    );
  });

  it('前行以句末标点收尾：不合并（完整行）', () => {
    const lines = ['第一段说明文字。', 'https://x.com/s/abc123'];
    expect(reflowBrokenEntries(lines)).toHaveLength(2);
  });

  it('两个完整 URL 各自成行：不合并', () => {
    const lines = [
      'https://x.com/s/aaa111 密码： A1',
      'https://x.com/s/bbb222 密码： B2',
    ];
    expect(reflowBrokenEntries(lines)).toHaveLength(2);
  });

  it('空输入返回空数组', () => {
    expect(reflowBrokenEntries([])).toEqual([]);
  });
});

describe('detectListLikeStructure（清单检测，plan 4.1）', () => {
  const makeList = (n: number, prefix = ''): string =>
    Array.from(
      { length: n },
      (_, i) =>
        `${prefix}资料 ${i + 1} https://z29gaa.xetslk.com/s/key${i + 1} 密码： PW${i + 1}`,
    ).join('\n');

  it('连续 ≥3 行含 URL → 判定为清单', () => {
    const result = detectListLikeStructure(makeList(4));
    expect(result).not.toBeNull();
    expect(result!.entries).toHaveLength(4);
    expect(result!.reason).toContain('连续');
  });

  it('少于 3 行 URL → 不判定（null）', () => {
    expect(detectListLikeStructure(makeList(2))).toBeNull();
  });

  it('叙述行混入：URL 行段被叙述行切断，≥3 连续段仍各自检出（占比 100%）', () => {
    // 叙述行断段后，连续 3 行 URL 成独立段（占比 100%）——按"URL 行连续性"
    // 单一判据该段就是清单，判定成功是预期行为（不是误判）
    const lines = [
      'https://x.com/s/aaa111 密码： A1',
      'https://x.com/s/bbb222 密码： B2',
      'https://x.com/s/ccc333 密码： C3',
      '这一行是普通叙述文字，讲述了一些内容，没有链接。',
      '这一行也是普通叙述文字，继续讲述一些别的内容。',
      '这还是一行普通叙述文字，补充说明了一些细节。',
    ];
    const result = detectListLikeStructure(lines.join('\n'));
    expect(result).not.toBeNull();
    expect(result!.entries).toHaveLength(3);
  });

  it('零散 URL（叙述中偶尔 1-2 个）不判定为清单', () => {
    const text =
      '参考这个链接 https://x.com/s/abc123 的内容。\n还有 https://x.com/s/def456。\n以上。';
    expect(detectListLikeStructure(text)).toBeNull();
  });

  it('代码围栏内的 URL 不参与检测', () => {
    const text =
      '示例：\n```\ncurl https://a.com/1\ncurl https://a.com/2\ncurl https://a.com/3\n```\n';
    expect(detectListLikeStructure(text)).toBeNull();
  });

  it('md 有序列表前缀不影响检测与条目切分', () => {
    const result = detectListLikeStructure(makeList(4, '1. '));
    // 前缀行 "1. 资料..." 含 URL，判定正常；条目文本保留前缀
    expect(result).not.toBeNull();
    expect(result!.entries.length).toBeGreaterThanOrEqual(4);
  });

  it('凭据折行条目（"密码：" 悬空行）并入所属条目，不独立成块', () => {
    const text = [
      'https://x.com/s/aaa111 密码：',
      'A1',
      'https://x.com/s/bbb222 密码：',
      'B2',
      'https://x.com/s/ccc333 密码：',
      'C3',
    ].join('\n');
    const result = detectListLikeStructure(text);
    expect(result).not.toBeNull();
    // 3 条 URL 行 + 3 行凭据折行 → 重组后 3 个条目
    expect(result!.entries).toHaveLength(3);
    expect(result!.entries[0].text).toContain('A1');
  });

  it('孤立凭据行（无 URL）不独立成条', () => {
    const text = [
      'https://x.com/s/aaa111 密码： A1',
      'https://x.com/s/bbb222 密码： B2',
      'https://x.com/s/ccc333 密码： C3',
      '以上资料均为内部使用。',
    ].join('\n');
    const result = detectListLikeStructure(text);
    // 尾行无 URL 不成条（占比 3/4=75% ≥60% 段成立，但条目只收 URL 行）
    expect(result).not.toBeNull();
    expect(result!.entries).toHaveLength(3);
  });
});

describe('splitParentByEntries（条目化子块切分，plan 4.1/4.2）', () => {
  it('每个条目独立成子块，entryIndex 连续编号', async () => {
    const listText = Array.from(
      { length: 5 },
      (_, i) => `资料 ${i + 1} https://x.com/s/key${i + 1} 密码： PW${i + 1}`,
    ).join('\n');
    const detection = detectListLikeStructure(listText)!;
    const result = await splitParentByEntries(
      listText,
      detection.entries,
      300,
      50,
    );
    expect(result).toHaveLength(5);
    expect(result.map((r) => r.entryIndex)).toEqual([0, 1, 2, 3, 4]);
    expect(result[2].text).toContain('key3');
  });

  it('超长条目（> LIST_MAX_ENTRY_CHARS）内部再切，共享同一 entryIndex', async () => {
    const longEntry = `https://x.com/s/long 长描述 ${'内容'.repeat(LIST_MAX_ENTRY_CHARS / 2 + 50)}`;
    const detection = detectListLikeStructure(
      [
        longEntry,
        'https://x.com/s/b 密码： B',
        'https://x.com/s/c 密码： C',
      ].join('\n'),
    )!;
    const result = await splitParentByEntries(
      'parent',
      detection.entries,
      300,
      50,
    );
    // 超长条目被切多片：总子块数 > 条目数（3 条目 → 1 长条目多片 + 2 短条目）
    expect(result.length).toBeGreaterThan(detection.entries.length);
    // 长条目的所有片段共享同一 entryIndex
    const longPieces = result.filter((r) => r.entryIndex === 0);
    expect(longPieces.length).toBeGreaterThanOrEqual(2);
    expect(longPieces.every((r) => r.entryIndex === 0)).toBe(true);
  });

  it('条目段之外的叙述文字不丢失（entryIndex=-1 兜底）', async () => {
    const detection = detectListLikeStructure(
      [
        '前言说明文字，无链接。',
        'https://x.com/s/a 密码： A',
        'https://x.com/s/b 密码： B',
        'https://x.com/s/c 密码： C',
      ].join('\n'),
    )!;
    const result = await splitParentByEntries(
      '前言说明文字，无链接。\nhttps://x.com/s/a 密码： A\nhttps://x.com/s/b 密码： B\nhttps://x.com/s/c 密码： C',
      detection.entries,
      300,
      50,
    );
    const narrative = result.filter((r) => r.text.includes('前言'));
    expect(narrative).toHaveLength(1);
    expect(narrative[0].entryIndex).toBe(-1);
  });
});

describe('parentChildSplit 条目化集成（Phase 2a）', () => {
  it('清单文档：每个条目 = 一个子块，父块背景机制不变', async () => {
    const listText = Array.from(
      { length: 6 },
      (_, i) =>
        `资源 ${i + 1}：https://z29gaa.xetslk.com/s/link${i + 1} 提取码： T${i + 1}`,
    ).join('\n');
    const result = await parentChildSplit(listText, {
      parentChunkSize: 1500,
      childChunkSize: 300,
    });
    expect(result).toHaveLength(1);
    expect(result[0].children).toHaveLength(6);
    // 条目子块各自独立（互不重叠、不合并）
    expect(result[0].children[2].text).toContain('link3');
    expect(result[0].children[2].text).not.toContain('link4');
    // entryIndex 已标注
    expect(result[0].children[3].entryIndex).toBe(3);
    // 父块仍是全文（背景区语义不变）
    expect(result[0].parent.text).toBe(listText);
  });

  it('非清单文档：走通用切分路径，children 无 entryIndex', async () => {
    const narrative = Array.from(
      { length: 10 },
      (_, i) =>
        `第 ${i + 1} 段：这是一段普通叙述文字，讲述某个主题的内容，没有链接地址。`,
    ).join('\n');
    const result = await parentChildSplit(narrative, {
      parentChunkSize: 400,
      childChunkSize: 150,
    });
    for (const pc of result) {
      for (const c of pc.children) {
        expect(c.entryIndex).toBeUndefined();
      }
    }
  });
});

describe('detectTableRowsStructure（表格行检测，plan 4.4）', () => {
  it('xlsx sheet 结构化文本：CSV 数据行逐行成条目（kind=table-row）', () => {
    const text = [
      'Sheet: 销售数据',
      'HeaderRow: 1',
      '月份,销售额,负责人',
      '1月,12000,张三',
      '2月,13500,李四',
      '3月,11000,王五',
    ].join('\n');
    const entries = detectTableRowsStructure(text);
    expect(entries).not.toBeNull();
    expect(entries).toHaveLength(4);
    // 全部条目带表格行标记
    for (const e of entries ?? []) {
      expect(e.kind).toBe('table-row');
    }
    // 表头行与数据行各自独立成条目
    expect(entries?.[0].text).toBe('月份,销售额,负责人');
    expect(entries?.[3].text).toBe('3月,11000,王五');
  });

  it('指令行（HeaderRow/TotalRow/LookupFill）排除，含逗号的 TotalRow 也不误判', () => {
    const text = [
      'Sheet: 汇总',
      'HeaderRow: 2',
      'TotalRow: 5,8',
      'LookupFill: 目标列|键列|源表|源键列|源值列',
      '名称,数量',
      '甲,10',
      '乙,20',
      '丙,30',
    ].join('\n');
    const entries = detectTableRowsStructure(text);
    expect(entries).not.toBeNull();
    expect(entries).toHaveLength(4);
    for (const e of entries ?? []) {
      // 指令行都以冒号指令词开头，数据行不含这些前缀
      expect(e.text.startsWith('HeaderRow')).toBe(false);
      expect(e.text.startsWith('TotalRow')).toBe(false);
      expect(e.text.startsWith('LookupFill')).toBe(false);
    }
  });

  it('无 Sheet 标题的叙述文字（含逗号）不判为表格', () => {
    const text = Array.from(
      { length: 5 },
      (_, i) => `第 ${i + 1} 段：这是一段叙述,里面有逗号,但没有表格标题。`,
    ).join('\n');
    expect(detectTableRowsStructure(text)).toBeNull();
  });

  it('CSV 行数不足下限（<3）不判为表格', () => {
    const text = ['Sheet: 小表', '名称,数量', '甲,10'].join('\n');
    expect(detectTableRowsStructure(text)).toBeNull();
  });

  it('单列表（数据行无逗号）不可检测，返回 null', () => {
    const text = ['Sheet: 名单', '张三', '李四', '王五'].join('\n');
    expect(detectTableRowsStructure(text)).toBeNull();
  });
});

describe('matchChildChunkToBlocks（plan 5.3 子块 → 编辑器块对齐）', () => {
  const blocks = [
    { nodeId: 'npara0000001', text: '这是第一个段落，讲述系统架构设计。' },
    { nodeId: 'npara0000002', text: '第二个段落内容完全不同。' },
    { nodeId: 'nrow00000001', text: '月份,销售额,负责人' },
  ];

  it('归一化相等（空白差异不影响）→ 唯一命中', () => {
    expect(
      matchChildChunkToBlocks('这是第一个段落，讲述系统架构设计。', blocks),
    ).toBe('npara0000001');
    // 空白差异被归一化消除（入库清洗漏斗会折叠空白）
    expect(
      matchChildChunkToBlocks('这是第一个段落，  讲述\n系统架构设计。', blocks),
    ).toBe('npara0000001');
  });

  it('块文本包含子块片段（≥8 字）→ 命中该块', () => {
    expect(matchChildChunkToBlocks('讲述系统架构设计', blocks)).toBe(
      'npara0000001',
    );
  });

  it('片段命中多个块 → 歧义放弃（宁缺勿错）', () => {
    const dupBlocks = [
      { nodeId: 'na', text: '重复内容出现在这里。' },
      { nodeId: 'nb', text: '重复内容出现在那里。' },
    ];
    expect(
      matchChildChunkToBlocks('重复内容出现在', dupBlocks),
    ).toBeUndefined();
  });

  it('过短片段（<8 字）不做包含匹配，只做全等', () => {
    // '讲述' 在块内但过短，不做包含匹配 → 无命中
    expect(matchChildChunkToBlocks('讲述', blocks)).toBeUndefined();
  });

  it('跨块子块 / 无关文本 → 无命中', () => {
    expect(
      matchChildChunkToBlocks(
        '这是第一个段落，讲述系统架构设计。第二个段落内容完全不同。',
        blocks,
      ),
    ).toBeUndefined();
    expect(matchChildChunkToBlocks('完全无关的内容', blocks)).toBeUndefined();
  });

  it('空子块 / 空块列表 → undefined', () => {
    expect(matchChildChunkToBlocks('', blocks)).toBeUndefined();
    expect(matchChildChunkToBlocks('任意', [])).toBeUndefined();
  });
});

describe('parentChildSplit 表格行条目化集成（plan 4.4）', () => {
  it('xlsx 文档：每行 = 一个子块（entryIndex + entryKind），标题/指令行归叙述', async () => {
    const sheetText = [
      'Sheet: 销售数据',
      'HeaderRow: 1',
      '月份,销售额,负责人',
      '1月,12000,张三',
      '2月,13500,李四',
      '3月,11000,王五',
    ].join('\n');
    const result = await parentChildSplit(sheetText, {
      parentChunkSize: 1500,
      childChunkSize: 300,
    });
    expect(result).toHaveLength(1);
    const rowChildren = result[0].children.filter(
      (c) => c.entryKind === 'table-row',
    );
    expect(rowChildren).toHaveLength(4);
    // 行子块互不串行：每块恰好一行 CSV
    expect(rowChildren[0].text).toBe('月份,销售额,负责人');
    expect(rowChildren[2].text).toBe('2月,13500,李四');
    expect(rowChildren[2].entryIndex).toBe(2);
    // 标题行 + 指令行不丢失：归入条目段外的叙述子块（无 entryIndex）
    const narrativeChildren = result[0].children.filter(
      (c) => c.entryIndex === undefined,
    );
    const narrativeText = narrativeChildren.map((c) => c.text).join('\n');
    expect(narrativeText).toContain('Sheet: 销售数据');
    expect(narrativeText).toContain('HeaderRow: 1');
  });
});

describe('textSplitter', () => {
  describe('textSplitter（通用切分）', () => {
    it('默认参数应创建 RecursiveCharacterTextSplitter', () => {
      const splitter = textSplitter();
      expect(splitter).toBeDefined();
    });

    it('自定义 chunkSize 和 chunkOverlap', () => {
      const s = textSplitter(1000, 200);
      expect(s).toBeDefined();
    });

    it('应能将文本分裂为多个块', async () => {
      const splitter = textSplitter(50, 10);
      const chunks = await splitter.splitText('A'.repeat(200));
      expect(chunks.length).toBeGreaterThan(1);
    });

    it('短文本不分裂', async () => {
      const splitter = textSplitter(500, 50);
      const chunks = await splitter.splitText('hello');
      expect(chunks).toHaveLength(1);
    });
  });

  describe('codeSplitter（代码切分）', () => {
    it('应为 Python 文件创建代码切分器', () => {
      const s = codeSplitter('.py');
      expect(s).toBeDefined();
    });

    it('应为 JS 文件创建代码切分器', () => {
      const s = codeSplitter('.js');
      expect(s).toBeDefined();
    });

    it('应为 TS 文件创建 JS 切分器', () => {
      const s = codeSplitter('.ts');
      expect(s).toBeDefined();
    });

    it('应为 Go 文件创建代码切分器', () => {
      const s = codeSplitter('.go');
      expect(s).toBeDefined();
    });

    it('未知文件类型应降级为通用切分器', () => {
      // 不会报错，只是用通用切分器
      const s = codeSplitter('.unknown');
      expect(s).toBeDefined();
    });

    it('C 文件使用 cpp 切分器', () => {
      const s = codeSplitter('.c');
      expect(s).toBeDefined();
    });
  });

  describe('markdownSplitter（Markdown 切分）', () => {
    it('应创建 Markdown 切分器', () => {
      const s = markdownSplitter();
      expect(s).toBeDefined();
    });

    it('应按标题层级切分', async () => {
      const splitter = markdownSplitter(200, 20);
      const md = [
        '# Title',
        'Content of title section.',
        '## Sub 1',
        'Some content here.',
        '## Sub 2',
        'Other content.',
      ].join('\n\n');
      const chunks = await splitter.splitText(md);
      expect(chunks.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('isMarkdownContent', () => {
    it('应识别含标题和链�的 Markdown', () => {
      expect(isMarkdownContent('# Hello\n\n[link](url)')).toBe(true);
    });

    it('应识别含粗体和列表的 Markdown', () => {
      expect(isMarkdownContent('**bold** text\n\n- item 1\n- item 2')).toBe(
        true,
      );
    });

    it('不应将普通文本识别为 Markdown', () => {
      expect(isMarkdownContent('This is just plain text.')).toBe(false);
    });

    it('仅含一种 Markdown 特征不应识别', () => {
      expect(isMarkdownContent('hello world [link](url) end')).toBe(false);
    });
  });

  describe('getAdaptiveChunkingProfile', () => {
    it('Markdown 内容应使用 markdown 配置', () => {
      const profile = getAdaptiveChunkingProfile({
        fileType: '.md',
        content: '# 标题\n\n- 列表',
      });
      expect(profile.documentType).toBe('markdown');
      expect(profile.chunkSize).toBeGreaterThan(500);
    });

    it('代码文件应使用更小的 child chunk', () => {
      const profile = getAdaptiveChunkingProfile({
        fileType: '.ts',
        content: 'function main() { return true; }',
      });
      expect(profile.documentType).toBe('code');
      expect(profile.childChunkSize).toBeLessThan(300);
    });

    it('PDF 应使用更大的父块', () => {
      const profile = getAdaptiveChunkingProfile({
        mimeType: 'application/pdf',
        content: 'plain text',
      });
      expect(profile.documentType).toBe('pdf');
      expect(profile.parentChunkSize).toBeGreaterThan(2000);
    });

    it('未知类型应使用默认配置', () => {
      const profile = getAdaptiveChunkingProfile({
        fileType: '.unknown',
        content: 'plain text',
      });
      expect(profile.documentType).toBe('default');
    });
  });

  describe('getSplitterByFileType', () => {
    it('.md 文件应返回 Markdown 切分器', () => {
      const s = getSplitterByFileType('.md');
      expect(s).toBeDefined();
    });

    it('isMarkdown=true 应返回 Markdown 切分器', () => {
      const s = getSplitterByFileType('.txt', true);
      expect(s).toBeDefined();
    });

    it('.py 文件应返回代码切分器', () => {
      const s = getSplitterByFileType('.py');
      expect(s).toBeDefined();
    });

    it('未知类型应返回通用切分器', () => {
      const s = getSplitterByFileType('.xyz');
      expect(s).toBeDefined();
    });
  });

  describe('parentChildSplit（Parent-Child 切分）', () => {
    // 构造一段带多个标题的 Markdown 文档，确保每个章节内容足够长以触发切分
    const markdownDoc = [
      '# 第一章 概述',
      '这是第一章的内容，' + '概述描述。'.repeat(50),
      '',
      '## 1.1 背景',
      '背景说明，' + '背景细节。'.repeat(50),
      '',
      '# 第二章 架构',
      '架构内容，' + '架构描述。'.repeat(50),
      '',
      '## 2.1 模块设计',
      '模块说明，' + '模块细节。'.repeat(50),
    ].join('\n');

    it('documentType=markdown 时父块应按标题切分', async () => {
      const result = await parentChildSplit(markdownDoc, {
        parentChunkSize: 800,
        parentChunkOverlap: 100,
        childChunkSize: 200,
        childChunkOverlap: 30,
        documentType: 'markdown',
      });

      // 至少切出多个父块
      expect(result.length).toBeGreaterThan(1);

      // Markdown 切分器会按标题边界切，父块文本应包含标题标记
      const parentTexts = result.map((pc) => pc.parent.text);
      const hasHeading = parentTexts.some((t) => /^#{1,6}\s/m.test(t));
      expect(hasHeading).toBe(true);

      // 每个父块都应有子块
      for (const pc of result) {
        expect(pc.children.length).toBeGreaterThan(0);
      }
    });

    it('documentType=default 时父块走通用切分', async () => {
      const result = await parentChildSplit(markdownDoc, {
        parentChunkSize: 800,
        parentChunkOverlap: 100,
        childChunkSize: 200,
        childChunkOverlap: 30,
        documentType: 'default',
      });

      expect(result.length).toBeGreaterThan(0);
      for (const pc of result) {
        expect(pc.children.length).toBeGreaterThan(0);
      }
    });

    it('documentType=code 时父块应按代码结构切分', async () => {
      const codeDoc = [
        'function foo() {',
        '  const a = 1;',
        '  ' + 'console.log(a);'.repeat(30),
        '}',
        '',
        'function bar() {',
        '  const b = 2;',
        '  ' + 'console.log(b);'.repeat(30),
        '}',
      ].join('\n');

      const result = await parentChildSplit(codeDoc, {
        parentChunkSize: 600,
        parentChunkOverlap: 80,
        childChunkSize: 200,
        childChunkOverlap: 30,
        documentType: 'code',
        fileType: '.js',
      });

      expect(result.length).toBeGreaterThan(0);
      for (const pc of result) {
        expect(pc.children.length).toBeGreaterThan(0);
      }
    });

    it('不传 documentType 时应降级为通用切分（向后兼容）', async () => {
      const result = await parentChildSplit(markdownDoc, {
        parentChunkSize: 800,
        parentChunkOverlap: 100,
        childChunkSize: 200,
        childChunkOverlap: 30,
      });

      expect(result.length).toBeGreaterThan(0);
      for (const pc of result) {
        expect(pc.children.length).toBeGreaterThan(0);
      }
    });
  });
});

// ==================== 逐条型切分升级（先切分 → 再溯源 Phase A） ====================

describe('normalizeEntryText（条目文本归一化）', () => {
  it('有序列表条目：剥序号与加粗标记，提取 entryNo', () => {
    expect(
      normalizeEntryText(
        '25. **正则调试**：https://regex101.com - 在线正则表达式调试与解释工具。',
      ),
    ).toEqual({
      text: '正则调试：https://regex101.com - 在线正则表达式调试与解释工具。',
      entryNo: 25,
    });
  });

  it('无序列表条目：剥项目符号与加粗标记，无 entryNo', () => {
    expect(
      normalizeEntryText('- **容器镜像**：https://hub.docker.com'),
    ).toEqual({
      text: '容器镜像：https://hub.docker.com',
      entryNo: undefined,
    });
  });

  it('无列表标记的纯文本条目保持原样', () => {
    expect(
      normalizeEntryText('资料 1 https://x.com/s/key1 密码： PW1'),
    ).toEqual({
      text: '资料 1 https://x.com/s/key1 密码： PW1',
      entryNo: undefined,
    });
  });

  it('URL 中的下划线不被误删（只剥成对强调标记）', () => {
    const { text } = normalizeEntryText(
      '1. **链接**：https://x.com/a__b__c 说明',
    );
    expect(text).toBe('链接：https://x.com/a__b__c 说明');
  });
});

describe('classifyNonEntryBlock（非条目块分类）', () => {
  it('标题/引用/普通段落识别', () => {
    expect(classifyNonEntryBlock('# 研发效率工具导航清单')).toBe('heading');
    expect(classifyNonEntryBlock('> 用途：团队开发常用工具索引')).toBe('quote');
    expect(classifyNonEntryBlock('前言说明文字，无链接。')).toBe('paragraph');
  });
});

describe('逐条型切分升级（heading 非证据 + 分组 + entryNo）', () => {
  const makeListDoc = (count: number): string =>
    [
      '# 研发效率工具导航清单',
      '> 用途：团队开发常用工具索引。',
      ...Array.from(
        { length: count },
        (_, i) =>
          `${i + 1}. **工具${i + 1}**：https://example.com/tool${i + 1} - 说明${i + 1}`,
      ),
    ].join('\n');

  it('条目子块文本为纯文本口径（对齐编辑器块），带 entryNo 与 groupIndex', async () => {
    const result = await parentChildSplit(makeListDoc(10), {
      parentChunkSize: 1800,
      childChunkSize: 420,
    });
    expect(result).toHaveLength(1);
    const children = result[0].children;
    const entries = children.filter((c) => c.searchable === true);
    expect(entries).toHaveLength(10);
    // 文本口径：无序号前缀、无 markdown 加粗标记（matchChildChunkToBlocks 才能命中）
    expect(entries[2].text).toBe('工具3：https://example.com/tool3 - 说明3');
    expect(entries[2].entryNo).toBe(3);
    expect(entries[2].blockType).toBe('list-item');
    // 分组：每 ENTRY_GROUP_SIZE 条一组
    expect(entries[0].groupIndex).toBe(0);
    expect(entries[ENTRY_GROUP_SIZE - 1].groupIndex).toBe(0);
    expect(entries[ENTRY_GROUP_SIZE].groupIndex).toBe(1);
  });

  it('标题/导语块 searchable=false（不进检索结果、不当来源），类型为 heading/quote', async () => {
    const result = await parentChildSplit(makeListDoc(5), {
      parentChunkSize: 1800,
      childChunkSize: 420,
    });
    const nonEntries = result[0].children.filter((c) => c.searchable === false);
    expect(nonEntries.length).toBeGreaterThanOrEqual(1);
    for (const c of nonEntries) {
      expect(c.entryIndex).toBeUndefined();
      expect(c.groupIndex).toBeUndefined();
      expect(['heading', 'quote', 'paragraph']).toContain(c.blockType);
    }
    const heading = result[0].children.find((c) => c.blockType === 'heading');
    expect(heading).toBeDefined();
    expect(heading!.searchable).toBe(false);
  });

  it('归一化后的条目文本可命中编辑器块（matchChildChunkToBlocks 口径一致）', async () => {
    const result = await parentChildSplit(makeListDoc(5), {
      parentChunkSize: 1800,
      childChunkSize: 420,
    });
    const entry = result[0].children.find((c) => c.entryNo === 3)!;
    // 编辑器 Tiptap 块文本：无序号、无加粗标记
    const blocks = [
      {
        nodeId: 'nblk00000003',
        text: '工具3：https://example.com/tool3 - 说明3',
      },
      {
        nodeId: 'nblk00000004',
        text: '工具4：https://example.com/tool4 - 说明4',
      },
    ];
    expect(matchChildChunkToBlocks(entry.text, blocks)).toBe('nblk00000003');
  });

  it('表格行条目保持 CSV 原文（不剥标记），groupIndex 与 blockType 正确', async () => {
    const sheetText = [
      'Sheet: 数据',
      ...Array.from(
        { length: ENTRY_GROUP_SIZE + 2 },
        (_, i) => `第${i + 1}行,值${i + 1}`,
      ),
    ].join('\n');
    const result = await parentChildSplit(sheetText, {
      parentChunkSize: 1800,
      childChunkSize: 420,
    });
    const entries = result[0].children.filter(
      (c) => c.entryKind === 'table-row',
    );
    expect(entries).toHaveLength(ENTRY_GROUP_SIZE + 2);
    expect(entries[0].text).toBe('第1行,值1');
    expect(entries[0].blockType).toBe('table-row');
    expect(entries[0].searchable).toBe(true);
    expect(entries[ENTRY_GROUP_SIZE].groupIndex).toBe(1);
  });
});

// ==================== 表格行确定性分段（plan 5.3 根因修复） ====================

describe('parentChildSplit 表格行分段（tableRowBlocks）', () => {
  /** docx 形态文本：叙述段 + CSV 表格行（与 contentText 再生产物同形态） */
  const docxText = [
    '重要时间节点',
    '以下是赛季关键安排。',
    '时间,事件',
    '6月26日,新赛季上线',
    '7月10日,联动活动上线',
    '8月,宝藏月',
    '六、总结',
    '新赛季为游戏注入了大量新鲜血液。',
  ].join('\n');

  const rowBlocks = [
    { nodeId: 'nrow00000001', text: '时间,事件' },
    { nodeId: 'nrow00000002', text: '6月26日,新赛季上线' },
    { nodeId: 'nrow00000003', text: '7月10日,联动活动上线' },
    { nodeId: 'nrow00000004', text: '8月,宝藏月' },
  ];

  it('命中行文本的行切为表格段：每行一个 table-row 条目子块', async () => {
    const result = await parentChildSplit(docxText, {
      tableRowBlocks: rowBlocks,
    });
    // 表格段：一个父块（4 行 CSV），4 个条目子块
    const tableParents = result.filter((pc) =>
      pc.children.every((c) => c.entryKind === 'table-row'),
    );
    expect(tableParents).toHaveLength(1);
    const tableChildren = tableParents[0].children;
    expect(tableChildren).toHaveLength(4);
    expect(tableChildren.map((c) => c.text)).toEqual([
      '时间,事件',
      '6月26日,新赛季上线',
      '7月10日,联动活动上线',
      '8月,宝藏月',
    ]);
    for (const c of tableChildren) {
      expect(c.entryKind).toBe('table-row');
      expect(c.blockType).toBe('table-row');
      expect(c.entryIndex).toBeGreaterThanOrEqual(0);
      expect(c.groupIndex).toBe(0);
    }
    // 叙述段：通用子块不带条目坐标（正文内容不丢失、照常可检索）
    const narrativeParents = result.filter((pc) =>
      pc.children.some((c) => c.entryKind === undefined),
    );
    expect(narrativeParents.length).toBeGreaterThanOrEqual(1);
    const narrativeTexts = narrativeParents.flatMap((pc) =>
      pc.children.map((c) => c.text),
    );
    expect(narrativeTexts.join('\n')).toContain(
      '新赛季为游戏注入了大量新鲜血液。',
    );
  });

  it('父块 index 跨段连续（parent_${docIdx}_${index} 唯一性前提）', async () => {
    const result = await parentChildSplit(docxText, {
      tableRowBlocks: rowBlocks,
    });
    const indices = result.map((pc) => pc.parent.index);
    expect(indices).toEqual(indices.slice().sort((a, b) => a - b));
    expect(new Set(indices).size).toBe(indices.length);
  });

  it('行文本与块列表不一致时不产生表格段（零误判，走原通用切分）', async () => {
    const result = await parentChildSplit(docxText, {
      tableRowBlocks: [{ nodeId: 'nrow00000009', text: '不存在,的行' }],
    });
    for (const pc of result) {
      for (const c of pc.children) {
        expect(c.entryKind).toBeUndefined();
      }
    }
  });

  it('nodeId 字节匹配保证：条目子块文本与块文本经 matchChildChunkToBlocks 命中', async () => {
    const result = await parentChildSplit(docxText, {
      tableRowBlocks: rowBlocks,
    });
    const tableChildren = result
      .flatMap((pc) => pc.children)
      .filter((c) => c.entryKind === 'table-row');
    for (const c of tableChildren) {
      const hit = matchChildChunkToBlocks(
        c.text,
        rowBlocks.map((b) => ({ nodeId: b.nodeId, text: b.text })),
      );
      expect(hit).toBeDefined();
    }
  });

  it('超长行内部再切：碎片共享同一 entryIndex / groupIndex', async () => {
    // LIST_MAX_ENTRY_CHARS = 800：1000 字符的行触发超长降级切分
    const longRow = `超长,${'数据'.repeat(500)}`;
    const result = await parentChildSplit(`前文\n${longRow}\n后文`, {
      tableRowBlocks: [{ nodeId: 'nrow00000010', text: longRow }],
    });
    const pieces = result
      .flatMap((pc) => pc.children)
      .filter((c) => c.text.includes('数据') || c.text.startsWith('超长'));
    expect(pieces.length).toBeGreaterThan(1);
    const entryIndexes = new Set(pieces.map((c) => c.entryIndex));
    expect(entryIndexes.size).toBe(1);
  });
});
