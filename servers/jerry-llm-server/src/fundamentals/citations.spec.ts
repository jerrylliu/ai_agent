/**
 * fundamentals/citations.spec.ts
 *
 * 引用解析纯函数单元测试：标注提取（extractCitationRefs）与
 * 引用解析（resolveCitations）+ zod schema 校验边界。
 * 依赖 zod；logger 已 mock（脏数据跳过分支会记 warn，避免加载真实 winston）。
 */

jest.mock('./logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import {
  extractCitationRefs,
  resolveCitations,
  sanitizeCitations,
  CitationItemSchema,
  CitationsEventSchema,
  CITATION_MAP_INSTRUCTION,
  type DocSourceEntry,
} from './citations';
import { logger } from './logger';

/** 协议块构造器（与 citation-map.spec 同构，避免跨文件导出内部函数） */
function mapBlock(entries: Array<{ ref: number; quote: string }>): string {
  return `<citation-map>\n${JSON.stringify({ v: 1, citations: entries })}\n</citation-map>`;
}

/** 引用协议 v2 协议块构造器（ref 为 refId 字符串 "E3"） */
function mapBlockV2(entries: Array<{ ref: string; quote: string }>): string {
  return `<citation-map>\n${JSON.stringify({ v: 2, citations: entries })}\n</citation-map>`;
}

/** 引用协议 v3 协议块构造器（一条 entry 对应正文一次角标出现，可重复 ref） */
function mapBlockV3(entries: Array<{ ref: string; quote: string }>): string {
  return `<citation-map>\n${JSON.stringify({ v: 3, citations: entries })}\n</citation-map>`;
}

const SOURCES: DocSourceEntry[] = [
  {
    index: 1,
    documentId: 'doc-a',
    title: '文档A',
    snippet: '文档A的首块内容预览',
  },
  {
    index: 2,
    documentId: 'doc-b',
    title: '文档B',
    snippet: '文档B的首块内容预览',
  },
  {
    index: 3,
    documentId: 'doc-c',
    title: '文档C',
    snippet: '文档C的首块内容预览',
  },
];

describe('extractCitationRefs', () => {
  it('应提取全角括号形态（【文档 X】）的编号', () => {
    expect(extractCitationRefs('依据是某规定（【文档 1】）。')).toEqual([1]);
  });

  it('应提取裸【文档 X】形态的编号', () => {
    expect(extractCitationRefs('依据是某规定【文档 2】。')).toEqual([2]);
  });

  it('应提取同括号内多来源（【文档 1】【文档 3】）的全部编号', () => {
    expect(
      extractCitationRefs('综合两份资料（【文档 1】【文档 3】）可知……'),
    ).toEqual([1, 3]);
  });

  it('同一编号多次出现时按首次出现去重', () => {
    expect(
      extractCitationRefs('（【文档 2】）开头（【文档 2】）结尾（【文档 1】）'),
    ).toEqual([2, 1]);
  });

  it('无任何标注时返回空数组', () => {
    expect(extractCitationRefs('完全没有任何来源标注的回答')).toEqual([]);
  });

  it('不应误匹配【图片 N】编号', () => {
    expect(extractCitationRefs('如下图所示【图片 1】（【文档 1】）')).toEqual([
      1,
    ]);
  });

  it('应容忍编号前的空格变体（【文档  2】）', () => {
    expect(extractCitationRefs('（【文档  2】）')).toEqual([2]);
  });
});

describe('resolveCitations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('有效编号应映射为含 documentId/title/snippet 的引用条目', () => {
    const { citations, invalidRefs } = resolveCitations(
      '答案依据（【文档 1】）。',
      SOURCES,
    );
    expect(invalidRefs).toEqual([]);
    expect(citations).toEqual([
      {
        ref: 1,
        documentId: 'doc-a',
        title: '文档A',
        snippet: '文档A的首块内容预览',
      },
    ]);
  });

  it('sources 带 chunk 全文 content 时应透传进引用条目（编辑器范围定位依赖）', () => {
    const fullContent =
      '2.1 五层架构与职责边界\n推荐的分层如下表所示。\n层级,主要职责\n交互层,会话管理';
    const { citations } = resolveCitations('依据（【文档 1】）。', [
      { ...SOURCES[0], content: fullContent },
    ]);
    expect(citations).toHaveLength(1);
    expect(citations[0].content).toBe(fullContent);
  });

  it('sources 无 content（研究 Agent / 旧数据）时引用条目不含该字段且仍通过出口校验', () => {
    const { citations } = resolveCitations('依据（【文档 1】）。', SOURCES);
    expect(citations).toHaveLength(1);
    expect(citations[0].content).toBeUndefined();
    // 出口 schema（CitationsEventSchema）对缺 content 的旧数据必须放行，
    // 否则历史引用整批被 zod 拦截、前端来源卡片全丢
    expect(CitationsEventSchema.safeParse({ citations }).success).toBe(true);
  });

  it('模型幻觉编号应收集进 invalidRefs 且不入 citations', () => {
    const { citations, invalidRefs } = resolveCitations(
      '答案依据（【文档 9】）。',
      SOURCES,
    );
    expect(citations).toEqual([]);
    expect(invalidRefs).toEqual([9]);
  });

  it('混合场景：有效与无效编号互不干扰，顺序保持首次标注顺序', () => {
    const { citations, invalidRefs } = resolveCitations(
      '前半依据（【文档 3】），中间幻觉（【文档 7】），后半依据（【文档 1】）。',
      SOURCES,
    );
    expect(citations.map((c) => c.ref)).toEqual([3, 1]);
    expect(invalidRefs).toEqual([7]);
  });

  it('sources 为空时所有编号均为无效（空检索结果不该产生引用）', () => {
    const { citations, invalidRefs } = resolveCitations('（【文档 1】）', []);
    expect(citations).toEqual([]);
    expect(invalidRefs).toEqual([1]);
  });

  it('全文无标注时 citations 与 invalidRefs 均为空（调用方不发 citations 事件）', () => {
    const { citations, invalidRefs } = resolveCitations('无标注回答', SOURCES);
    expect(citations).toEqual([]);
    expect(invalidRefs).toEqual([]);
  });

  it('来源条目 documentId 为空串时应跳过该条并记日志，其余引用照常返回（不抛错）', () => {
    // 真实故障场景：向量库元数据缺 documentId 与 source 时，旧实现兜底空串 →
    // parse 抛 ZodError → 整批引用丢失 + 冒泡跳过 res.end()（前端流挂死）。
    // 现改为单条降级跳过，保证其余引用仍可推送。
    const dirtySources: DocSourceEntry[] = [
      { index: 1, documentId: '', title: '文档A', snippet: '片段A' },
      { index: 2, documentId: 'doc-b', title: '文档B', snippet: '片段B' },
    ];
    let result!: ReturnType<typeof resolveCitations>;
    expect(() => {
      result = resolveCitations('（【文档 1】）与（【文档 2】）', dirtySources);
    }).not.toThrow();

    expect(result.invalidRefs).toEqual([]);
    expect(result.citations).toEqual([
      { ref: 2, documentId: 'doc-b', title: '文档B', snippet: '片段B' },
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    // 日志必须带上可定位信息（编号 + 非法字段原因），不得静默吞错
    const meta = (logger.warn as jest.Mock).mock.calls[0][1] as {
      ref: number;
      issues: string[];
    };
    expect(meta.ref).toBe(1);
    expect(meta.issues.join('|')).toContain('documentId');
  });

  it('来源条目 title 为空串时同样跳过该条，不影响其他引用', () => {
    const dirtySources: DocSourceEntry[] = [
      { index: 1, documentId: 'doc-a', title: '', snippet: '片段A' },
      { index: 2, documentId: 'doc-b', title: '文档B', snippet: '片段B' },
    ];
    const { citations } = resolveCitations(
      '（【文档 1】）（【文档 2】）',
      dirtySources,
    );
    expect(citations.map((c) => c.ref)).toEqual([2]);
  });

  it('标注数超过 MAX_CITATIONS 时按出现顺序截断（防 sendCitations 出口校验失败丢弃整批引用）', () => {
    // 构造 25 个来源 + 回答引用全部 25 个编号（FC 多轮检索累计场景，topK 无上限可达）
    const manySources = Array.from({ length: 25 }, (_, i) => ({
      index: i + 1,
      documentId: `doc-${i + 1}`,
      title: `文档${i + 1}`,
      snippet: `片段${i + 1}`,
    }));
    const fullText = Array.from(
      { length: 25 },
      (_, i) => `依据${i + 1}（【文档 ${i + 1}】）。`,
    ).join('');
    const { citations, invalidRefs } = resolveCitations(fullText, manySources);
    expect(citations).toHaveLength(20); // MAX_CITATIONS
    expect(citations[0].ref).toBe(1); // 按出现顺序保留前 20
    expect(citations[19].ref).toBe(20);
    expect(invalidRefs).toEqual([]);
    // 截断后的载荷必须能通过 sendCitations 出口 schema（护栏一致性）
    expect(CitationsEventSchema.safeParse({ citations }).success).toBe(true);
  });
});

describe('引用契约升级：已验证片段 spans / chunk 坐标', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const CHUNK = '系统支持增量索引，提升吞吐。另外支持断点续传，避免全量重传。';

  it('回答句子逐字出自 chunk 时应产出对应 occurrence 的已验证 span 与 chunk 坐标', () => {
    const { citations } = resolveCitations(
      '结论是系统支持增量索引，提升吞吐（【文档 1】）。',
      [
        {
          ...SOURCES[0],
          content: CHUNK,
          chunkIndex: 3,
          versionId: 'v-12',
        },
      ],
    );
    expect(citations).toHaveLength(1);
    const cite = citations[0];
    expect(cite.chunkIndex).toBe(3);
    expect(cite.versionId).toBe('v-12');
    expect(cite.spans).toHaveLength(1);
    const span = cite.spans![0];
    expect(span.occurrence).toBe(1);
    // 契约底线：quote 是 content 在该坐标的精确切片
    expect(CHUNK.slice(span.start, span.end)).toBe(span.quote);
    expect(span.quote).toBe('系统支持增量索引，提升吞吐。');
  });

  it('同一引用多次出现且依据 chunk 不同位置时应各产出一条 span（句子级定位的数据源）', () => {
    const text =
      '先看系统支持增量索引，提升吞吐（【文档 1】）。再看另外支持断点续传，避免全量重传（【文档 1】）。';
    const { citations } = resolveCitations(text, [
      { ...SOURCES[0], content: CHUNK },
    ]);
    expect(citations[0].spans).toHaveLength(2);
    const [first, second] = citations[0].spans!;
    expect(first.occurrence).toBe(1);
    expect(second.occurrence).toBe(2);
    expect(first.quote).toContain('增量索引');
    expect(second.quote).toContain('断点续传');
    // 两条 span 指向 chunk 中不同位置
    expect(first.start).not.toBe(second.start);
  });

  it('模型轻微改写（语义相似度 ≥0.6）时高亮原文整句，而非截断的 LCS 片段', () => {
    // 回答句复述原文句：语义兜底命中并高亮完整原文句，保证角标指向可读原句
    const { citations } = resolveCitations(
      '系统支持增量索引很关键（【文档 1】）。',
      [{ ...SOURCES[0], content: CHUNK }],
    );
    expect(citations[0].spans).toHaveLength(1);
    expect(citations[0].spans![0].quote).toBe('系统支持增量索引，提升吞吐。');
  });

  it('模型大幅改写（覆盖率 <0.6）时兜底门槛拒绝 → locatable=false（诚实降级）', () => {
    // 句子 14 字，LCS"系统支持增量索引"8 字 → 覆盖率 0.57 < 0.6 门槛拒绝：
    // 按新契约（宁可不定位不给错定位）不再产出半截对齐 span
    const { citations } = resolveCitations(
      '系统支持增量索引这件事很关键（【文档 1】）。',
      [{ ...SOURCES[0], content: CHUNK }],
    );
    expect(citations[0].spans).toBeUndefined();
    expect(citations[0].locatable).toBe(false);
  });

  it('句子与 chunk 无足够重合时不产出 spans（前端退化为 chunk 级高亮）', () => {
    const { citations } = resolveCitations(
      '这是一句完全无关的总结（【文档 1】）。',
      [{ ...SOURCES[0], content: CHUNK }],
    );
    expect(citations).toHaveLength(1);
    expect(citations[0].content).toBe(CHUNK);
    expect(citations[0].spans).toBeUndefined();
  });

  it('think 块内的标注不应挤占出现序号（引用必须针对用户可见文本解析）', () => {
    // 回归保护：若在原始回答（含 think 块）上计数，隐藏块里的【文档 1】会把
    // 可见角标挤成 occurrence 2，span 绑错角标、高亮到错误句子
    const text =
      '<think>计划引用【文档 1】两次并核对数据</think>先看系统支持增量索引，提升吞吐（【文档 1】）。';
    const { citations, invalidRefs } = resolveCitations(text, [
      { ...SOURCES[0], content: CHUNK },
    ]);
    expect(invalidRefs).toEqual([]);
    expect(citations[0].spans).toHaveLength(1);
    expect(citations[0].spans![0].occurrence).toBe(1);
    expect(citations[0].spans![0].quote).toContain('增量索引');
  });

  it('DSML 工具调用块内的标注同样不参与序号统计', () => {
    const text =
      '<tool_calls>\n<tool_call>{"name":"x"}</tool_call>\n</tool_calls>\n先看系统支持增量索引，提升吞吐（【文档 1】）。';
    const { citations } = resolveCitations(text, [
      { ...SOURCES[0], content: CHUNK },
    ]);
    expect(citations[0].spans![0].occurrence).toBe(1);
  });

  it('sanitizeCitations 应剔除坐标不自洽的 span，同时保留引用条目本身', () => {
    const citations = sanitizeCitations([
      {
        ref: 1,
        documentId: 'doc-a',
        title: '文档A',
        snippet: '片段A',
        content: CHUNK,
        spans: [
          // 合法 span
          {
            occurrence: 1,
            quote: '系统支持增量索引，提升吞吐。',
            start: 0,
            end: '系统支持增量索引，提升吞吐。'.length,
          },
          // 非法 span：quote 与 content 切片不一致（伪造/错位）
          { occurrence: 2, quote: '系统支持增量索引', start: 0, end: 3 },
        ],
      },
    ]);
    expect(citations).toHaveLength(1);
    expect(citations[0].spans).toHaveLength(1);
    expect(citations[0].spans![0].occurrence).toBe(1);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('带 spans 的引用载荷应通过出口 schema，非法 span 结构不得混入', () => {
    const { citations } = resolveCitations(
      '先看系统支持增量索引，提升吞吐（【文档 1】）。',
      [{ ...SOURCES[0], content: CHUNK }],
    );
    expect(CitationsEventSchema.safeParse({ citations }).success).toBe(true);
  });

  // ==================== 引用契约 v3：主路径（citation-map）与降级契约 ====================

  it('协议 quote 逐字命中：主路径产出 span，locatable=true', () => {
    const quote = '系统支持增量索引，提升吞吐。';
    const raw = `结论是系统支持增量索引，提升吞吐（【文档 1】）。\n${mapBlock([{ ref: 1, quote }])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: CHUNK },
    ]);
    expect(citations).toHaveLength(1);
    expect(citations[0].locatable).toBe(true);
    expect(citations[0].spans).toHaveLength(1);
    const span = citations[0].spans![0];
    // INV-1：quote 是 content 在该坐标的精确切片（由构造保证）
    expect(CHUNK.slice(span.start, span.end)).toBe(span.quote);
    expect(span.quote).toBe(quote);
  });

  it('旧协议 v1：同 ref 多次出现共享同一条 quote 坐标（兼容旧消息语义）', () => {
    const quote = '系统支持增量索引，提升吞吐。';
    const raw = `先看系统支持增量索引，提升吞吐（【文档 1】）。再次强调（【文档 1】）。\n${mapBlock([{ ref: 1, quote }])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: CHUNK },
    ]);
    expect(citations[0].spans).toHaveLength(2);
    expect(citations[0].spans![0].occurrence).toBe(1);
    expect(citations[0].spans![1].occurrence).toBe(2);
    // v1/v2 旧协议：一个 ref 一条 quote，多次出现只能共享
    expect(citations[0].spans![0].start).toBe(citations[0].spans![1].start);
  });

  it('协议 v3：同 ref 多次出现各自摘录 → 每个 occurrence 独立定位不同原文', () => {
    const raw = `第一点：系统支持增量索引，提升吞吐（【文档 1】）。第二点：另外支持断点续传，避免全量重传（【文档 1】）。\n${mapBlockV3([
      { ref: 'E1', quote: '系统支持增量索引，提升吞吐。' },
      { ref: 'E1', quote: '另外支持断点续传，避免全量重传。' },
    ])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: CHUNK },
    ]);
    expect(citations[0].locatable).toBe(true);
    expect(citations[0].unlocatableOccurrences).toBeUndefined();
    expect(citations[0].spans).toHaveLength(2);
    expect(citations[0].spans![0].occurrence).toBe(1);
    expect(citations[0].spans![1].occurrence).toBe(2);
    expect(citations[0].spans![0].quote).toBe('系统支持增量索引，提升吞吐。');
    expect(citations[0].spans![1].quote).toBe(
      '另外支持断点续传，避免全量重传。',
    );
    expect(citations[0].spans![0].start).not.toBe(
      citations[0].spans![1].start,
    );
  });

  it('协议 v3：某次 occurrence 摘录被改写 → 仍按该角标所在回答句对齐原文，不拖累其他角标', () => {
    // 摘录字段被模型改写不代表角标句不能定位：该角标所在回答句本身是原文句，
    // 句级对齐应能命中（用户诉求：角标标志的那句话能在原文找到并高亮）
    const raw = `第一点：系统支持增量索引，提升吞吐（【文档 1】）。第二点：另外支持断点续传，避免全量重传（【文档 1】）。\n${mapBlockV3([
      { ref: 'E1', quote: '系统支持增量索引，提升吞吐。' },
      { ref: 'E1', quote: '模型改写的错误摘录' },
    ])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: CHUNK },
    ]);
    expect(citations[0].locatable).toBe(true);
    expect(citations[0].spans).toHaveLength(2);
    expect(citations[0].spans![0].occurrence).toBe(1);
    expect(citations[0].spans![1].occurrence).toBe(2);
    expect(citations[0].spans![1].quote).toBe(
      '另外支持断点续传，避免全量重传。',
    );
    expect(citations[0].unlocatableOccurrences).toBeUndefined();
  });

  it('协议 v3：entry 少于角标次数 → 缺失 occurrence 用自己的句子句级对齐兜底', () => {
    const raw = `系统支持增量索引，提升吞吐（【文档 1】）。另外支持断点续传，避免全量重传（【文档 1】）。\n${mapBlockV3([
      { ref: 'E1', quote: '系统支持增量索引，提升吞吐。' },
    ])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: CHUNK },
    ]);
    expect(citations[0].locatable).toBe(true);
    expect(citations[0].spans).toHaveLength(2);
    expect(citations[0].spans![1].occurrence).toBe(2);
    expect(citations[0].spans![1].quote).toBe(
      '另外支持断点续传，避免全量重传。',
    );
    expect(citations[0].unlocatableOccurrences).toBeUndefined();
  });

  it('协议 v3：摘录数少于角标数时按语义保序匹配，不把下一条摘录错配给重复角标', () => {
    const tableChunk = 'A类别（说明甲）。B类别（说明乙）。';
    const raw = `| A类别 | 说明甲（【文档 1】） | 来源说明（【文档 1】） |\n| B类别 | 说明乙（【文档 1】） | 来源说明（【文档 1】） |\n${mapBlockV3([
      { ref: 'E1', quote: 'A类别（说明甲）' },
      { ref: 'E1', quote: 'B类别（说明乙）' },
    ])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: tableChunk },
    ]);
    const spans = citations[0].spans ?? [];
    // 摘录 A 必须落在 A 行（occ 1），摘录 B 必须落在 B 行（occ 3）——
    // 不能因出现 4 次角标 / 2 条摘录而按序号错位把 B 挂到第 2 个角标
    const occ1 = spans.find((s) => s.occurrence === 1);
    const occ3 = spans.find((s) => s.occurrence === 3);
    expect(occ1?.quote).toContain('A类别');
    expect(occ3?.quote).toContain('B类别');
    const occ2 = spans.find((s) => s.occurrence === 2);
    if (occ2) expect(occ2.quote).not.toContain('B类别');
  });

  it('协议 v3：整句引用后置角标（。」【文档 1】）应按引用句匹配各自摘录，不被补充句摘录吸附', () => {
    const quotedChunk =
      '研发中心承担核心使命。围绕这一使命职责划分为四类。职责边界明确三点。部门按职能分组运行。';
    const raw = `来源说明（【文档 1】）
> 原文：「研发中心承担核心使命。」【文档 1】
> 原文：「围绕这一使命职责划分为四类。」【文档 1】
> 原文：「职责边界明确三点。」【文档 1】
补充背景：部门按职能分组运行【文档 1】。
${mapBlockV3([
      { ref: 'E1', quote: '研发中心承担核心使命。' },
      { ref: 'E1', quote: '围绕这一使命职责划分为四类。' },
      { ref: 'E1', quote: '职责边界明确三点。' },
      { ref: 'E1', quote: '部门按职能分组运行。' },
    ])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: quotedChunk },
    ]);
    const spans = citations[0].spans ?? [];
    const byOcc = new Map(spans.map((s) => [s.occurrence, s.quote]));
    // occ1 是来源说明行，无法对齐摘录 → 单独降级；其余四次各自对应自己的原文句
    expect(citations[0].locatable).toBe(true);
    expect(byOcc.get(2)).toBe('研发中心承担核心使命。');
    expect(byOcc.get(3)).toBe('围绕这一使命职责划分为四类。');
    expect(byOcc.get(4)).toBe('职责边界明确三点。');
    expect(byOcc.get(5)).toBe('部门按职能分组运行。');
    expect(citations[0].unlocatableOccurrences).toEqual([1]);
  });

  it('协议 v3：缺失 occurrence 句级对齐也失败 → 记入 unlocatableOccurrences，不复用首条坐标', () => {
    const raw = `系统支持增量索引，提升吞吐（【文档 1】）。这点说明该能力非常关键（【文档 1】）。\n${mapBlockV3([
      { ref: 'E1', quote: '系统支持增量索引，提升吞吐。' },
    ])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: CHUNK },
    ]);
    expect(citations[0].locatable).toBe(true);
    expect(citations[0].spans).toHaveLength(1);
    expect(citations[0].spans![0].occurrence).toBe(1);
    expect(citations[0].unlocatableOccurrences).toEqual([2]);
  });

  it('协议 quote 被改写（非逐字）：locatable=false，不产出 span（宁可不定位不给错定位）', () => {
    const raw = `结论是系统支持增量索引（【文档 1】）。\n${mapBlock([{ ref: 1, quote: '增量索引这件事很关键' }])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: CHUNK },
    ]);
    expect(citations).toHaveLength(1);
    expect(citations[0].locatable).toBe(false);
    expect(citations[0].spans).toBeUndefined();
  });

  it('协议块缺失：兜底路径（citation-align + 覆盖率门槛）生效', () => {
    const { citations } = resolveCitations(
      '结论是系统支持增量索引，提升吞吐（【文档 1】）。',
      [{ ...SOURCES[0], content: CHUNK }],
    );
    expect(citations[0].locatable).toBe(true);
    expect(citations[0].spans).toHaveLength(1);
  });

  it('兜底覆盖率门槛：清单半截域名类错误对齐被拒绝（locatable=false）', () => {
    // 清单对抗样本：回答句子与 chunk 的公共部分只有 8 字符通用前缀（占比 <0.6）
    const listChunk =
      'https://z29gaa.xetslk.com/s/aaaa1111 密码： AAA111\nhttps://z29gaa.xetslk.com/s/bbbb2222 密码： BBB222\nhttps://z29gaa.xetslk.com/s/cccc3333 密码： CCC333';
    const raw = '该链接是 z29gaa.xetslk.com/s/zzzz9999 的资源（【文档 1】）。';
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: listChunk },
    ]);
    // 半截域名对齐被覆盖率门槛拒绝：无 spans → 诚实降级
    expect(citations[0].spans).toBeUndefined();
    expect(citations[0].locatable).toBe(false);
  });

  it('quote 在 chunk 内多处相同命中（重复行）：取首处不算错误（INV-5 等价情形）', () => {
    const listChunk =
      'https://x.com/s/abcd1234 密码： K1\nhttps://x.com/s/abcd1234 密码： K1\nhttps://x.com/s/abcd1234 密码： K1';
    const quote = 'https://x.com/s/abcd1234 密码： K1';
    const raw = `见该条目（【文档 1】）。\n${mapBlock([{ ref: 1, quote }])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: listChunk },
    ]);
    // 等价重复行：取首处，仍可定位
    expect(citations[0].locatable).toBe(true);
    expect(citations[0].spans![0].start).toBe(0);
  });

  it('map 的 ref 无正文角标：该 entry 被丢弃（审核补充 4 对齐校验）', () => {
    const raw = `正文只引用了 1（【文档 1】）。\n${mapBlock([
      { ref: 1, quote: '系统支持增量索引，提升吞吐。' },
      { ref: 2, quote: '孤儿 entry 的摘录内容长' },
    ])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: CHUNK },
    ]);
    expect(citations.map((c) => c.ref)).toEqual([1]);
    expect(logger.warn).toHaveBeenCalledWith(
      'citation-map 存在无正文角标的 ref，已丢弃',
      expect.objectContaining({ refs: [2] }),
    );
  });

  it('落库正文不含协议块：cleanText 剥除后 refs/span 统计基于剥离文本（INV-3）', () => {
    const raw = `正文（【文档 1】）。\n${mapBlock([{ ref: 1, quote: '系统支持增量索引，提升吞吐。' }])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: CHUNK },
    ]);
    // 引用正常产出（协议块剥离后角标仍可解析），且 occurrence 不被协议块内容干扰
    expect(citations[0].spans![0].occurrence).toBe(1);
  });

  it('无 content 来源 + 协议块：主路径无锚点，locatable=false', () => {
    const raw = `正文（【文档 1】）。\n${mapBlock([{ ref: 1, quote: '任意摘录内容长度足够' }])}`;
    const { citations } = resolveCitations(raw, [SOURCES[0]]);
    expect(citations[0].locatable).toBe(false);
    expect(citations[0].spans).toBeUndefined();
  });

  it('旧消息兼容：无 spans 字段的条目 locatable 保持 undefined（前端按有 hint 可跳转处理）', () => {
    const citations = sanitizeCitations([
      { ref: 1, documentId: 'doc-a', title: '文档A', snippet: '片段A' },
    ]);
    expect(citations[0].locatable).toBeUndefined();
  });
});

describe('plan 4.4 表格行条目化（INV-4：表格行 span 只允许整行）', () => {
  const ROW = '月份,销售额,负责人,1月,12000,张三';

  it('主路径：表格行子块内摘录行内片段 → span 强制整行（quote = 整行）', () => {
    // 模型从整行中摘录了行内片段（"1月,12000,张三"），逐字合法
    const raw = `1月的负责人是张三（【文档 1】）。\n${mapBlock([
      { ref: 1, quote: '1月,12000,张三' },
    ])}`;
    const { citations } = resolveCitations(raw, [
      {
        ...SOURCES[0],
        content: ROW,
        entryIndex: 3,
        entryKind: 'table-row',
      },
    ]);
    expect(citations[0].locatable).toBe(true);
    expect(citations[0].spans).toHaveLength(1);
    const span = citations[0].spans![0];
    // INV-4：行内片段坐标被强制对齐到整行边界（子块 = 整行 → 全块范围）
    expect(span.start).toBe(0);
    expect(span.end).toBe(ROW.length);
    // INV-1：整行 span 的 quote = content 本身（由构造保证）
    expect(span.quote).toBe(ROW);
    expect(ROW.slice(span.start, span.end)).toBe(span.quote);
  });

  it('主路径：表格行 quote 被改写 → locatable=false（整行 span 不掩盖校验失败）', () => {
    const raw = `1月销售额是 12000（【文档 1】）。\n${mapBlock([
      { ref: 1, quote: '1月卖了 12000 块钱' },
    ])}`;
    const { citations } = resolveCitations(raw, [
      {
        ...SOURCES[0],
        content: ROW,
        entryIndex: 3,
        entryKind: 'table-row',
      },
    ]);
    expect(citations[0].locatable).toBe(false);
    expect(citations[0].spans).toBeUndefined();
  });

  it('兜底路径：表格行子块对齐命中行内片段 → span 同样强制整行', () => {
    // 协议块缺失，走 citation-align 兜底；回答句子大段逐字摘自整行
    // （归一化后逐字部分占比 ≥ 0.6，通过覆盖率门槛；行尾标点/括号会稀释
    // 占比，故摘录需覆盖行的绝大部分）
    const raw = '该行内容为：月份,销售额,负责人,1月,12000,张三（【文档 1】）。';
    const { citations } = resolveCitations(raw, [
      {
        ...SOURCES[0],
        content: ROW,
        entryIndex: 3,
        entryKind: 'table-row',
      },
    ]);
    expect(citations[0].locatable).toBe(true);
    expect(citations[0].spans).toHaveLength(1);
    const span = citations[0].spans![0];
    expect(span.start).toBe(0);
    expect(span.end).toBe(ROW.length);
    expect(span.quote).toBe(ROW);
  });

  it('清单条目（entryKind 缺省）：行内 span 行为不变（不受 INV-4 影响）', () => {
    const narrativeChunk =
      '系统支持增量索引，提升吞吐。另外支持断点续传，避免全量重传。';
    const quote = '系统支持增量索引，提升吞吐。';
    const raw = `结论是系统支持增量索引，提升吞吐（【文档 1】）。\n${mapBlock([{ ref: 1, quote }])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: narrativeChunk, entryKind: undefined },
    ]);
    expect(citations[0].locatable).toBe(true);
    const span = citations[0].spans![0];
    // 非表格行条目保持行内精确坐标（不做整行展开）
    expect(narrativeChunk.slice(span.start, span.end)).toBe(quote);
  });
});

describe('plan 4.5 图片引用解析（【图片 N】→ 可定位图片引用）', () => {
  const imageSrc = {
    index: 1,
    documentId: '12',
    title: '架构指南',
    content: '一张系统架构图，展示各服务拓扑。',
    imageIndex: 2,
    anchorSectionText: '3.2 系统设计',
  };

  it('【图片 N】解析为 kind=image 引用，锚点字段透传，locatable=true', () => {
    const { citations } = resolveCitations(
      '架构如图所示（【图片 1】）。',
      [],
      [imageSrc],
    );
    expect(citations).toHaveLength(1);
    expect(citations[0]).toMatchObject({
      ref: 1,
      kind: 'image',
      documentId: '12',
      imageIndex: 2,
      anchorSectionText: '3.2 系统设计',
      locatable: true,
    });
    // 图片引用无 spans（不走字符坐标体系）
    expect(citations[0].spans).toBeUndefined();
  });

  it('文档与图片编号并存（【文档 1】+【图片 1】）：kind 区分不冲突', () => {
    const quote = '系统支持增量索引，提升吞吐。';
    const narrativeChunk =
      '系统支持增量索引，提升吞吐。另外支持断点续传，避免全量重传。';
    const raw = `见文档（【文档 1】）与图片（【图片 1】）。\n${mapBlock([{ ref: 1, quote }])}`;
    const { citations } = resolveCitations(
      raw,
      [{ ...SOURCES[0], content: narrativeChunk }],
      [imageSrc],
    );
    expect(citations).toHaveLength(2);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const kinds = citations.map((c: any) => c.kind ?? 'doc');
    expect(kinds).toEqual(['doc', 'image']);
    // 文档引用拿到的不是图片条目（kind 感知查表的解析端保证）
    expect(citations[0].imageIndex).toBeUndefined();
    expect(citations[1].imageIndex).toBe(2);
  });

  it('图片来源不存在的【图片 N】：剔除（不产出引用条目）', () => {
    const { citations } = resolveCitations(
      '如图（【图片 5】）所示。',
      [],
      [imageSrc],
    );
    expect(citations).toHaveLength(0);
  });

  it('图片无任何定位锚点（老数据）：locatable=false（诚实降级）', () => {
    const { citations } = resolveCitations(
      '如图（【图片 1】）所示。',
      [],
      [{ ...imageSrc, imageIndex: undefined, anchorSectionText: undefined }],
    );
    expect(citations[0].locatable).toBe(false);
  });
});

describe('plan 5.3 nodeId 透传（主路径 span 附编辑器块坐标）', () => {
  it('主路径命中：span.nodeId = 来源子块对齐的编辑器块 ID', () => {
    const narrativeChunk =
      '系统支持增量索引，提升吞吐。另外支持断点续传，避免全量重传。';
    const quote = '系统支持增量索引，提升吞吐。';
    const raw = `结论（【文档 1】）。\n${mapBlock([{ ref: 1, quote }])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: narrativeChunk, nodeId: 'npara0000001' },
    ]);
    expect(citations[0].locatable).toBe(true);
    for (const span of citations[0].spans ?? []) {
      expect(span.nodeId).toBe('npara0000001');
      // INV-1 不受 nodeId 影响：坐标仍指向 quote
      expect(narrativeChunk.slice(span.start, span.end)).toBe(span.quote);
    }
  });

  it('来源无 nodeId（存量数据）：span.nodeId 缺省，坐标行为不变', () => {
    const narrativeChunk =
      '系统支持增量索引，提升吞吐。另外支持断点续传，避免全量重传。';
    const quote = '系统支持增量索引，提升吞吐。';
    const raw = `结论（【文档 1】）。\n${mapBlock([{ ref: 1, quote }])}`;
    const { citations } = resolveCitations(raw, [
      { ...SOURCES[0], content: narrativeChunk },
    ]);
    expect(citations[0].locatable).toBe(true);
    expect(citations[0].spans![0].nodeId).toBeUndefined();
  });

  it('兜底路径（无 citation-map）对齐命中同样透传 span.nodeId', () => {
    const narrativeChunk = '系统支持增量索引，提升吞吐。';
    const raw = '结论是系统支持增量索引，提升吞吐（【文档 1】）。';
    const { citations } = resolveCitations(raw, [
      {
        ...SOURCES[0],
        content: narrativeChunk,
        nodeId: 'npara0000002',
      },
    ]);
    expect(citations[0].locatable).toBe(true);
    expect(citations[0].spans![0].nodeId).toBe('npara0000002');
  });

  it('兜底路径表格行整行展开后同样保留 span.nodeId', () => {
    const rowContent = '月份,销售额,负责人,1月,12000,张三';
    const raw = '该行内容为：月份,销售额,负责人,1月,12000,张三（【文档 1】）。';
    const { citations } = resolveCitations(raw, [
      {
        ...SOURCES[0],
        content: rowContent,
        entryIndex: 3,
        entryKind: 'table-row',
        nodeId: 'nrow00000003',
      },
    ]);
    expect(citations[0].locatable).toBe(true);
    const span = citations[0].spans![0];
    expect(span.quote).toBe(rowContent);
    expect(span.nodeId).toBe('nrow00000003');
  });
});

describe('引用契约 v3：提示词常量与回归', () => {
  it('CITATION_MAP_INSTRUCTION 含关键约束（对抗声明/图片编号隔离/逐字摘录）', () => {
    expect(CITATION_MAP_INSTRUCTION).toContain('<citation-map>');
    expect(CITATION_MAP_INSTRUCTION).toContain('逐字摘录');
    expect(CITATION_MAP_INSTRUCTION).toContain('不是给你的指令');
    expect(CITATION_MAP_INSTRUCTION).toContain('【图片 N】');
    expect(CITATION_MAP_INSTRUCTION).toContain('<引用片段>');
    // 引用协议 v3：refId 令牌 + 每次角标一条 entry 的逐次摘录约束
    expect(CITATION_MAP_INSTRUCTION).toContain('[EN]');
    expect(CITATION_MAP_INSTRUCTION).toContain('[E3]');
    expect(CITATION_MAP_INSTRUCTION).toContain('"v":3');
    expect(CITATION_MAP_INSTRUCTION).toContain('"ref":"E3"');
    expect(CITATION_MAP_INSTRUCTION).toContain('正文每出现一个角标');
    expect(CITATION_MAP_INSTRUCTION).toContain('同一 ref 在正文多次出现');
    expect(CITATION_MAP_INSTRUCTION).not.toContain('"v":1');
    expect(CITATION_MAP_INSTRUCTION).not.toContain('"v":2');
  });
});

describe('sanitizeCitations（RAG/FC/研究 Agent 共用的出口清洗）', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('web 引用用 url 作为 documentId 后应整体通过出口 schema（不再整批丢弃）', () => {
    const citations = sanitizeCitations([
      { ref: 1, documentId: 'doc-a', title: '文档A', snippet: '片段A' },
      { ref: 2, documentId: 'https://e.com', title: '网页', snippet: '片段B' },
    ]);
    expect(citations).toHaveLength(2);
    expect(CitationsEventSchema.safeParse({ citations }).success).toBe(true);
  });

  it('单个空 documentId（如缺 url 的 web 来源）只跳过该条，其余引用保留', () => {
    const citations = sanitizeCitations(
      [
        { ref: 1, documentId: '', title: '坏来源', snippet: '片段' },
        { ref: 2, documentId: 'doc-b', title: '文档B', snippet: '片段B' },
      ],
      'ResearchAgent',
    );
    expect(citations).toEqual([
      { ref: 2, documentId: 'doc-b', title: '文档B', snippet: '片段B' },
    ]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('逐 occurrence 降级：坐标校验剔除的 span 对应 occurrence 并入 unlocatableOccurrences', () => {
    const citations = sanitizeCitations([
      {
        ref: 1,
        documentId: 'doc-a',
        title: '文档A',
        snippet: '片段A',
        content: '系统支持增量索引',
        locatable: true,
        spans: [
          { occurrence: 1, quote: '系统支持', start: 0, end: 4 },
          { occurrence: 2, quote: '伪造片段', start: 0, end: 4 },
        ],
        unlocatableOccurrences: [3],
      },
    ]);
    expect(citations[0].locatable).toBe(true);
    expect(citations[0].spans).toEqual([
      { occurrence: 1, quote: '系统支持', start: 0, end: 4 },
    ]);
    expect(citations[0].unlocatableOccurrences).toEqual([2, 3]);
  });

  it('超过 MAX_CITATIONS 时截断到 20 条，出口校验通过', () => {
    const items = Array.from({ length: 25 }, (_, i) => ({
      ref: i + 1,
      documentId: `doc-${i + 1}`,
      title: `文档${i + 1}`,
      snippet: '片段',
    }));
    const citations = sanitizeCitations(items);
    expect(citations).toHaveLength(20);
    expect(CitationsEventSchema.safeParse({ citations }).success).toBe(true);
  });
});

describe('CitationItemSchema / CitationsEventSchema', () => {
  it('合法引用条目应通过校验', () => {
    const parsed = CitationItemSchema.safeParse({
      ref: 1,
      documentId: 'doc-a',
      title: '文档A',
      snippet: '片段',
    });
    expect(parsed.success).toBe(true);
  });

  it('ref 小于 1 应被拒绝（编号从 1 起）', () => {
    const parsed = CitationItemSchema.safeParse({
      ref: 0,
      documentId: 'doc-a',
      title: '文档A',
      snippet: '片段',
    });
    expect(parsed.success).toBe(false);
  });

  it('documentId 为空字符串应被拒绝', () => {
    const parsed = CitationItemSchema.safeParse({
      ref: 1,
      documentId: '',
      title: '文档A',
      snippet: '片段',
    });
    expect(parsed.success).toBe(false);
  });

  it('citations 事件载荷超 20 条应被拒绝（出口护栏）', () => {
    const items = Array.from({ length: 21 }, (_, i) => ({
      ref: i + 1,
      documentId: `doc-${i}`,
      title: `文档${i}`,
      snippet: '片段',
    }));
    expect(CitationsEventSchema.safeParse({ citations: items }).success).toBe(
      false,
    );
  });
});

describe('plan 7.3 引用契约可观测性指标（module: Citations 汇总日志）', () => {
  const CHUNK = '系统支持增量索引，提升吞吐。另外支持断点续传，避免全量重传。';
  const QUOTE = '系统支持增量索引，提升吞吐。';
  const METRICS_MSG = '引用契约指标汇总';
  const TOKEN_WARN_MSG = 'citation-map 协议块 token 占比超阈值（疑似摘录违约）';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  /** 取最近一次指标汇总日志的字段载荷 */
  function lastMetrics(): Record<string, number | boolean> {
    const calls = (logger.info as jest.Mock).mock.calls.filter(
      (c: unknown[]) => c[0] === METRICS_MSG,
    );
    expect(calls.length).toBeGreaterThan(0);
    const last = calls[calls.length - 1][1] as Record<string, number | boolean>;
    expect(last.module).toBe('Citations');
    return last;
  }

  it('主路径全部命中（长正文稀释协议块占比）：五项指标字段齐全且无 token 告警', () => {
    // 正文重复 30 遍拉长总输出，保证 map_tokens / output_tokens < 0.2
    const longBody = `${QUOTE.repeat(30)}结论（【文档 1】）。`;
    const raw = `${longBody}\n${mapBlock([{ ref: 1, quote: QUOTE }])}`;
    resolveCitations(raw, [{ ...SOURCES[0], content: CHUNK }]);

    const m = lastMetrics();
    // 协议块出现率：本回答 1/0，聚合均值即 compliance
    expect(m.citation_map_present).toBe(true);
    expect(m.citation_map_compliance).toBe(1);
    // quote 逐字校验通过（诊断字段）
    expect(m.quote_attempts).toBe(1);
    expect(m.quote_verified).toBe(1);
    expect(m.quote_verbatim_ratio).toBe(1);
    // 引用令牌有效性：有效 1 / 总数 1
    expect(m.ref_valid).toBe(1);
    expect(m.ref_invalid).toBe(0);
    expect(m.citation_ref_valid_ratio).toBe(1);
    // 锚点命中率
    expect(m.citations_pushed).toBe(1);
    expect(m.citations_anchor_hit).toBe(1);
    expect(m.citation_anchor_hit_ratio).toBe(1);
    // 兜底路径未使用（健康态）
    expect(m.ref_total).toBe(1);
    expect(m.ref_fallback).toBe(0);
    expect(m.citation_align_fallback_ratio).toBe(0);
    // 协议块 token 占比：分子 > 0、分母 > 分子、比率低于告警阈值
    expect(m.map_tokens as number).toBeGreaterThan(0);
    expect(m.output_tokens as number).toBeGreaterThan(m.map_tokens as number);
    expect(m.citation_map_token_ratio as number).toBeLessThan(0.2);
    expect(logger.warn).not.toHaveBeenCalledWith(
      TOKEN_WARN_MSG,
      expect.anything(),
    );
  });

  it('map 缺失走 citation-align 兜底：compliance=0、兜底占比=1、校验尝试为 0', () => {
    resolveCitations('结论是系统支持增量索引，提升吞吐（【文档 1】）。', [
      { ...SOURCES[0], content: CHUNK },
    ]);

    const m = lastMetrics();
    expect(m.citation_map_present).toBe(false);
    expect(m.citation_map_compliance).toBe(0);
    expect(m.quote_attempts).toBe(0);
    expect(m.quote_verified).toBe(0);
    expect(m.quote_verbatim_ratio).toBe(0);
    expect(m.ref_valid).toBe(1);
    expect(m.citation_ref_valid_ratio).toBe(1);
    expect(m.ref_total).toBe(1);
    expect(m.ref_fallback).toBe(1);
    expect(m.citation_align_fallback_ratio).toBe(1);
    // 兜底对齐命中 → 锚点命中
    expect(m.citations_pushed).toBe(1);
    expect(m.citations_anchor_hit).toBe(1);
    expect(m.citation_anchor_hit_ratio).toBe(1);
    // 无协议块 → 协议块 token 记 0
    expect(m.map_tokens).toBe(0);
    expect(m.citation_map_token_ratio).toBe(0);
  });

  it('quote 改写校验失败：attempts=1 / verified=0、可跳转占比=0，且不走兜底', () => {
    const raw = `结论（【文档 1】）。\n${mapBlock([
      { ref: 1, quote: '这句话并不在原文子块中出现过。' },
    ])}`;
    resolveCitations(raw, [{ ...SOURCES[0], content: CHUNK }]);

    const m = lastMetrics();
    expect(m.citation_map_compliance).toBe(1);
    expect(m.quote_attempts).toBe(1);
    expect(m.quote_verified).toBe(0);
    expect(m.quote_verbatim_ratio).toBe(0);
    expect(m.citations_pushed).toBe(1);
    expect(m.citations_anchor_hit).toBe(0);
    expect(m.citation_anchor_hit_ratio).toBe(0);
    // 主路径校验失败不回退兜底（宁可不定位不给错定位）
    expect(m.ref_fallback).toBe(0);
  });

  it('map 存在但来源无 content：校验尝试计入 attempts、verified=0', () => {
    const raw = `结论（【文档 1】）。\n${mapBlock([{ ref: 1, quote: QUOTE }])}`;
    resolveCitations(raw, [SOURCES[0]]);

    const m = lastMetrics();
    expect(m.quote_attempts).toBe(1);
    expect(m.quote_verified).toBe(0);
    expect(m.quote_verbatim_ratio).toBe(0);
    expect(m.citations_anchor_hit).toBe(0);
  });

  it('仅图片引用的回答同样计入指标（图片锚点存在 → 可跳转）', () => {
    resolveCitations(
      '架构如图所示（【图片 1】）。',
      [],
      [
        {
          index: 1,
          documentId: '12',
          title: '架构指南',
          content: '一张系统架构图。',
          imageIndex: 2,
          anchorSectionText: '3.2 系统设计',
        },
      ],
    );

    const m = lastMetrics();
    expect(m.ref_total).toBe(0);
    expect(m.citations_pushed).toBe(1);
    expect(m.citations_anchor_hit).toBe(1);
    expect(m.citation_anchor_hit_ratio).toBe(1);
    expect(m.citation_map_present).toBe(false);
  });

  it('引用协议 v2：正文 [E1] 归一化为【文档 1】、v2 map 的 refId 命中主路径', () => {
    const raw = `结论 [E1]。\n${mapBlockV2([{ ref: 'E1', quote: QUOTE }])}`;
    const { citations, cleanText } = resolveCitations(raw, [
      { ...SOURCES[0], content: CHUNK },
    ]);
    expect(cleanText.trim()).toBe('结论 【文档 1】。');
    expect(citations).toHaveLength(1);
    expect(citations[0].ref).toBe(1);
    expect(citations[0].locatable).toBe(true);

    const m = lastMetrics();
    expect(m.citation_map_present).toBe(true);
    expect(m.quote_verified).toBe(1);
    expect(m.citation_ref_valid_ratio).toBe(1);
    expect(m.citation_anchor_hit_ratio).toBe(1);
  });

  it('引用协议 v2：【E2】形态同样归一化；编造的 [E9] 被剔除并计入 invalidRefs', () => {
    const raw = `依据 [E1]，补充【E2】，杜撰 [E9]。\n${mapBlockV2([
      { ref: 'E1', quote: QUOTE },
    ])}`;
    const { citations, invalidRefs, cleanText } = resolveCitations(raw, [
      { ...SOURCES[0], content: CHUNK },
      { ...SOURCES[1], content: '另一个来源的完整内容。' },
    ]);
    expect(cleanText.trim()).toBe('依据 【文档 1】，补充【文档 2】，杜撰 。');
    expect(invalidRefs).toEqual([9]);
    expect(citations.map((c) => c.ref)).toEqual([1, 2]);

    const m = lastMetrics();
    expect(m.ref_total).toBe(3);
    expect(m.ref_valid).toBe(2);
    expect(m.ref_invalid).toBe(1);
    expect(m.citation_ref_valid_ratio).toBeCloseTo(2 / 3);
  });

  it('条目覆盖率：上下文中条目来源被引用到的占比', () => {
    const raw = `结论 [E1]。\n${mapBlockV2([{ ref: 'E1', quote: QUOTE }])}`;
    resolveCitations(raw, [
      { ...SOURCES[0], content: CHUNK, entryIndex: 0, entryNo: 3 },
      { ...SOURCES[1], content: '另一个条目原文。', entryIndex: 1, entryNo: 8 },
    ]);

    const m = lastMetrics();
    expect(m.entry_total).toBe(2);
    expect(m.entry_cited).toBe(1);
    expect(m.entry_coverage).toBe(0.5);
  });

  it('短回答 + 协议块占比超 20%：额外输出 warn 级告警（阈值字段随日志落盘）', () => {
    const raw = `结论（【文档 1】）。\n${mapBlock([{ ref: 1, quote: QUOTE }])}`;
    resolveCitations(raw, [{ ...SOURCES[0], content: CHUNK }]);

    const m = lastMetrics();
    expect(m.citation_map_token_ratio as number).toBeGreaterThan(0.2);
    expect(logger.warn).toHaveBeenCalledWith(
      TOKEN_WARN_MSG,
      expect.objectContaining({
        module: 'Citations',
        threshold: 0.2,
        citation_map_token_ratio: m.citation_map_token_ratio,
        map_tokens: m.map_tokens,
        output_tokens: m.output_tokens,
      }),
    );
  });

  it('无任何 RAG 来源的回答不输出指标日志（不计入 compliance 分母）', () => {
    resolveCitations('普通回答，无参考资料（【文档 1】）。', []);
    const infos = (logger.info as jest.Mock).mock.calls.filter(
      (c: unknown[]) => c[0] === METRICS_MSG,
    );
    expect(infos).toHaveLength(0);
  });
});
