/**
 * fundamentals/citation-align.spec.ts
 *
 * 引用片段对齐纯函数单元测试：归一化映射 / 回答切片（出现序号与围栏跳过）/
 * chunk 内对齐（逐字命中与改写容错）/ span 产出坐标一致性。
 */

import {
  MIN_QUOTE_CHARS,
  alignSentenceToChunk,
  alignSentenceToChunkSemantic,
  buildCitationSpans,
  extractAnswerCitationSlices,
  normalizeWithIndexMap,
} from './citation-align';

describe('normalizeWithIndexMap', () => {
  it('应剥 HTML 标签、markdown 符号与全部空白，并保留原文下标映射', () => {
    const { normalized, rawIndices } = normalizeWithIndexMap(
      '**系 统** <b>支持</b> 增量\n索引',
    );
    expect(normalized).toBe('系统支持增量索引');
    // 每个归一化字符都能映射回原文对应字符
    for (let i = 0; i < normalized.length; i++) {
      expect('**系 统** <b>支持</b> 增量\n索引'[rawIndices[i]]).toBe(
        normalized[i],
      );
    }
    // 下标单调递增
    for (let i = 1; i < rawIndices.length; i++) {
      expect(rawIndices[i]).toBeGreaterThan(rawIndices[i - 1]);
    }
  });

  it('未闭合的 < 不应被当作标签吞掉后续文本', () => {
    const { normalized } = normalizeWithIndexMap('a < b 的结论');
    expect(normalized).toContain('a<b的结论');
  });
});

describe('extractAnswerCitationSlices', () => {
  it('同一 ref 多次出现应递增出现序号，并各自框出所在句子', () => {
    const slices = extractAnswerCitationSlices(
      '第一句依据【文档 1】来自上文。第二句依据【文档 1】成立。',
    );
    expect(slices).toHaveLength(2);
    expect(slices[0]).toMatchObject({
      ref: 1,
      occurrence: 1,
      sentence: '第一句依据来自上文。',
    });
    expect(slices[1]).toMatchObject({
      ref: 1,
      occurrence: 2,
      sentence: '第二句依据成立。',
    });
  });

  it('同句多个标注应各自计数，且句子内不残留任何标注字样', () => {
    const slices = extractAnswerCitationSlices(
      '综合两份资料【文档 1】【文档 2】可知结论。',
    );
    expect(slices.map((s) => [s.ref, s.occurrence])).toEqual([
      [1, 1],
      [2, 1],
    ]);
    for (const slice of slices) {
      expect(slice.sentence).toBe('综合两份资料可知结论。');
    }
  });

  it('代码围栏内的标注不计入出现序号也不产出切片', () => {
    const slices = extractAnswerCitationSlices(
      '前文【文档 5】。\n```\n示例【文档 5】\n```\n后文【文档 5】。',
    );
    expect(slices.map((s) => s.occurrence)).toEqual([1, 2]);
  });

  it('角标紧跟在整句引用之后时应框住被引用句，而非只切片到闭合引号', () => {
    const slices = extractAnswerCitationSlices(
      '> 原文：「研发中心承担核心使命。」【文档 1】\n补充背景说明【文档 1】。',
    );
    expect(slices).toHaveLength(2);
    expect(slices[0].sentence).toContain('研发中心承担核心使命');
    expect(slices[0].sentence).not.toBe('」');
    expect(slices[1].sentence).toContain('补充背景说明');
  });
});

describe('alignSentenceToChunk', () => {
  it('分号是复述句内部停顿而非句界：带分号的多点说明应整句切片', () => {
    const slices = extractAnswerCitationSlices(
      '补充说明：研发不承担业务决策职责；研发负责线上系统可用性；跨部门协作以接口人机制对接【文档 1】。',
    );
    expect(slices).toHaveLength(1);
    expect(slices[0].sentence).toContain('研发不承担业务决策职责');
    expect(slices[0].sentence).toContain('研发负责线上系统可用性');
    expect(slices[0].sentence).toContain('跨部门协作以接口人机制对接');
  });

  it('句子逐字出自 chunk（含格式差异）时应整句命中并返回原文坐标', () => {
    const chunk = '背景介绍。\n**系统支持增量索引**，提升吞吐。\n其他内容';
    const aligned = alignSentenceToChunk('系统支持增量索引，提升吞吐。', chunk);
    expect(aligned).not.toBeNull();
    // 切片必须恰好是原文中对应片段（含 markdown 符号的原样文本）
    expect(chunk.slice(aligned!.start, aligned!.end)).toBe(
      '系统支持增量索引**，提升吞吐。',
    );
  });

  it('模型改写句子时应取最长公共子串作为已验证片段', () => {
    const chunk = '附录。系统支持增量索引，可按需扩展到分布式部署。';
    const aligned = alignSentenceToChunk(
      '也就是说系统支持增量索引并提升了整体吞吐量',
      chunk,
    );
    expect(aligned).not.toBeNull();
    const quote = chunk.slice(aligned!.start, aligned!.end);
    expect(quote).toBe('系统支持增量索引');
  });

  it('公共子串短于最小长度时不应产出坐标（防通用词误命中）', () => {
    const chunk = '系统支持增量索引';
    expect(alignSentenceToChunk('提升', chunk)).toBeNull();
    // 仅共享 4 个字符（"系统支持"），低于 MIN_QUOTE_CHARS
    expect(alignSentenceToChunk('文档说明系统支持多种格式', chunk)).toBeNull();
    expect(MIN_QUOTE_CHARS).toBeGreaterThan(4);
  });

  it('句子归一化后过短时不产出坐标', () => {
    expect(
      alignSentenceToChunk('很短。', '很短的一段原文内容很长很长'),
    ).toBeNull();
  });
});

describe('alignSentenceToChunkSemantic', () => {
  it('复述句（LCS 覆盖率不足）应命中原文整句', () => {
    const chunk =
      '职责边界上需明确三点区别：其一，研发不承担业务决策职责，需求优先级由产品与业务方共同确认，研发提供技术可行性评估与工作量估算；其二，研发负责线上系统可用性，但不直接承担业务指标，需与业务方共同定义 SLO。';
    const sentence =
      '补充说明：研发不承担业务决策职责，需求优先级由产品与业务方共同确认；研发负责线上系统可用性，需与业务方共同定义 SLO。';
    const result = alignSentenceToChunkSemantic(sentence, chunk);
    expect(result).not.toBeNull();
    expect(chunk.slice(result!.start, result!.end)).toBe(chunk);
  });

  it('来源说明行指向章节标题时应命中标题段', () => {
    const chunk = '第一章　部门定位与组织架构\n1.1 部门使命与职责边界\n研发中心承担公司全部自研产品的设计、开发、交付责任。';
    const sentence =
      '**来源**：知识库文档《研发部门工作手册 V2.0》第一章「部门定位与组织架构」1.1 部门使命与职责边界。';
    const result = alignSentenceToChunkSemantic(sentence, chunk);
    expect(result).not.toBeNull();
    const quote = chunk.slice(result!.start, result!.end);
    expect(quote).toContain('部门定位与组织架构');
    expect(quote).toContain('部门使命与职责边界');
  });

  it('无关句与半截域名句不应命中（宁可不定位不给错定位）', () => {
    const listChunk =
      'https://z29gaa.xetslk.com/s/aaaa1111 密码： AAA111\nhttps://z29gaa.xetslk.com/s/bbbb2222 密码： BBB222';
    expect(alignSentenceToChunkSemantic('完全不同的一段总结。', listChunk)).toBeNull();
    expect(
      alignSentenceToChunkSemantic(
        '该链接是 z29gaa.xetslk.com/s/zzzz9999 的资源。',
        listChunk,
      ),
    ).toBeNull();
  });
});

describe('buildCitationSpans', () => {
  it('应为同一引用的多次出现分别产出已验证 span，未对齐的出现跳过', () => {
    const chunk =
      '系统支持增量索引，提升吞吐。另外支持断点续传，避免全量重传。';
    const text =
      '第一点系统支持增量索引【文档 1】。第二点完全无关的表述【文档 1】。第三点另外支持断点续传，避免全量重传【文档 1】。';
    const slices = extractAnswerCitationSlices(text);
    const spans = buildCitationSpans(slices, 1, chunk);
    expect(spans).toHaveLength(2);
    expect(spans[0].occurrence).toBe(1);
    expect(spans[1].occurrence).toBe(3);
    for (const span of spans) {
      // 契约底线：quote 必须是 chunk 原文在该坐标的精确切片
      expect(chunk.slice(span.start, span.end)).toBe(span.quote);
      expect(span.end).toBe(span.start + span.quote.length);
    }
    expect(spans[0].quote).toContain('增量索引');
    expect(spans[1].quote).toContain('断点续传');
  });

  it('回答句是复述时也产出可定位 span，且 quote 严格等于原文切片', () => {
    const sourceSentence =
      '职责边界上需明确三点区别：研发不承担业务决策职责，需求优先级由产品与业务方共同确认；研发负责线上系统可用性，需与业务方共同定义 SLO；跨部门协作通过接口人机制对接。';
    const chunk = `# 手册\n${sourceSentence}`;
    const text =
      '补充说明：研发不承担业务决策职责，需求优先级由产品与业务方共同确认；研发负责线上系统可用性，需与业务方共同定义 SLO；跨部门协作以接口人机制对接【文档 1】。';
    const slices = extractAnswerCitationSlices(text);
    const spans = buildCitationSpans(slices, 1, chunk);
    expect(spans).toHaveLength(1);
    expect(spans[0].quote).toContain('研发不承担业务决策职责');
    expect(spans[0].quote).toContain('跨部门协作');
    expect(chunk.slice(spans[0].start, spans[0].end)).toBe(spans[0].quote);
  });
});
