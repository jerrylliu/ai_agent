/**
 * citation-map 协议解析单元测试（plan 3.3）
 * 覆盖：正常解析 / 坏 JSON / v 不符 / 未闭合截断 / quote 空 / ref 越界形态 /
 * 多 ref / 正文冒充块（取末块）/ 块后尾随正文保留 / 重复 ref 去重
 */
import {
  extractCitationMap,
  splitCitationMapBlock,
  CITATION_MAP_OPEN_TAG,
} from './citation-map';

function block(json: string): string {
  return `${CITATION_MAP_OPEN_TAG}\n${json}\n</citation-map>`;
}

describe('extractCitationMap', () => {
  it('正常解析：map 按 ref 产出，cleanText 剥除协议块', () => {
    const raw = `回答正文【文档 1】。\n${block('{"v":1,"citations":[{"ref":1,"quote":"abcdef12345"}]}')}`;
    const { map, cleanText, truncated } = extractCitationMap(raw);
    expect(truncated).toBe(false);
    expect(map).toEqual([{ ref: 1, quote: 'abcdef12345' }]);
    expect(cleanText).not.toContain('<citation-map>');
    expect(cleanText).toContain('回答正文【文档 1】。');
  });

  it('坏 JSON：map=null，正文保留（不吞正文）', () => {
    const raw = `正文\n${block('{not valid json}')}`;
    const { map, cleanText } = extractCitationMap(raw);
    expect(map).toBeNull();
    expect(cleanText).toContain('正文');
    expect(cleanText).not.toContain('<citation-map>');
  });

  it('v 不匹配：map=null 走兜底', () => {
    const raw = `正文\n${block('{"v":4,"citations":[{"ref":1,"quote":"abc"}]}')}`;
    const { map, version } = extractCitationMap(raw);
    expect(map).toBeNull();
    expect(version).toBeNull();
  });

  it('引用协议 v3：同一 ref 多次出现时保留全部 entry 且顺序不变', () => {
    const json =
      '{"v":3,"citations":[{"ref":"E1","quote":"第一次摘录"},{"ref":"E2","quote":"另一来源"},{"ref":"E1","quote":"第二次摘录"}]}';
    const { map, version, cleanText } = extractCitationMap(
      `正文 [E1][E2][E1]\n${block(json)}`,
    );
    expect(version).toBe(3);
    expect(map).toEqual([
      { ref: 1, quote: '第一次摘录' },
      { ref: 2, quote: '另一来源' },
      { ref: 1, quote: '第二次摘录' },
    ]);
    expect(cleanText).toContain('[E1][E2][E1]');
    expect(cleanText).not.toContain('<citation-map>');
  });

  it('引用协议 v3：单条非法 entry 丢弃，不影响其余同 ref 条目', () => {
    const json =
      '{"v":3,"citations":[{"ref":"E1","quote":"第一条"},{"ref":"E1","quote":""},{"ref":"E1","quote":"第三条"}]}';
    const { map, version } = extractCitationMap(`正文\n${block(json)}`);
    expect(version).toBe(3);
    expect(map).toEqual([
      { ref: 1, quote: '第一条' },
      { ref: 1, quote: '第三条' },
    ]);
  });

  it('引用协议 v2：ref 支持 refId 字符串（"E3" → 3），与数字同号', () => {
    const raw = `回答正文 [E3]。\n${block('{"v":2,"citations":[{"ref":"E3","quote":"abcdef12345"},{"ref":5,"quote":"numref00005"}]}')}`;
    const { map, cleanText } = extractCitationMap(raw);
    expect(map).toEqual([
      { ref: 3, quote: 'abcdef12345' },
      { ref: 5, quote: 'numref00005' },
    ]);
    expect(cleanText).toContain('回答正文 [E3]。');
    expect(cleanText).not.toContain('<citation-map>');
  });

  it('引用协议 v2：非法 refId 字符串（非 E<数字>）整 payload 判非法 map=null', () => {
    const raw = `正文\n${block('{"v":2,"citations":[{"ref":"X3","quote":"abc"}]}')}`;
    expect(extractCitationMap(raw).map).toBeNull();
  });

  it('引用协议 v2：E0 越界单条丢弃，其余合法 entry 保留', () => {
    const raw = `正文\n${block('{"v":2,"citations":[{"ref":"E0","quote":"zero00000"},{"ref":"E2","quote":"valid0002"}]}')}`;
    expect(extractCitationMap(raw).map).toEqual([
      { ref: 2, quote: 'valid0002' },
    ]);
  });

  it('citations 结构非法（缺 quote / ref 非整数）：map=null', () => {
    const raw = `正文\n${block('{"v":1,"citations":[{"ref":1}]}')}`;
    expect(extractCitationMap(raw).map).toBeNull();
    const raw2 = `正文\n${block('{"v":1,"citations":[{"ref":1.5,"quote":"abc"}]}')}`;
    expect(extractCitationMap(raw2).map).toBeNull();
  });

  it('流式未闭合（只有开标记）：truncated=true，cleanText 截断半块', () => {
    const raw = `回答正文\n${CITATION_MAP_OPEN_TAG}\n{"v":1,"citi`;
    const { map, cleanText, truncated } = extractCitationMap(raw);
    expect(truncated).toBe(true);
    expect(map).toBeNull();
    expect(cleanText).not.toContain('<citation-map>');
    expect(cleanText).toContain('回答正文');
  });

  it('正文冒充块：取最后一个完整块为协议块，前面的保留在正文', () => {
    const fake = block('{"v":1,"citations":[{"ref":9,"quote":"fakefake"}]}');
    const real = block('{"v":1,"citations":[{"ref":1,"quote":"realquote1"}]}');
    const raw = `正文提到 ${fake} 后续正文\n${real}`;
    const { map, cleanText } = extractCitationMap(raw);
    expect(map).toEqual([{ ref: 1, quote: 'realquote1' }]);
    // 冒充块保留在正文（不吞正文），末块被剥除
    expect(cleanText).toContain('fakefake');
    expect(cleanText).not.toContain('realquote1');
  });

  it('quote 为空串：entry 非法（min(1)），整 payload 判非法 map=null', () => {
    const raw = `正文\n${block('{"v":1,"citations":[{"ref":1,"quote":""}]}')}`;
    expect(extractCitationMap(raw).map).toBeNull();
  });

  it('多 ref 各自产出，重复 ref 取首条', () => {
    const json =
      '{"v":1,"citations":[{"ref":2,"quote":"first00002"},{"ref":3,"quote":"third00003"},{"ref":2,"quote":"dup0000002"}]}';
    const { map } = extractCitationMap(`正文\n${block(json)}`);
    expect(map).toHaveLength(2);
    const ref2 = map?.find((e) => e.ref === 2);
    expect(ref2?.quote).toBe('first00002');
  });

  it('全部 entry 非法 → map=null（走兜底）', () => {
    const raw = `正文\n${block('{"v":1,"citations":[]}')}`;
    expect(extractCitationMap(raw).map).toBeNull();
  });
});

describe('splitCitationMapBlock（审核前剥离 / 重写后回填协议块）', () => {
  it('有完整协议块：cleanText 仅保留可见正文，block 为含标签原文', () => {
    const proto = block('{"v":3,"citations":[{"ref":"E1","quote":"原句"}]}');
    const raw = `回答正文 [E1]。\n${proto}`;
    const { cleanText, block: returnedBlock, truncated } =
      splitCitationMapBlock(raw);
    expect(truncated).toBe(false);
    expect(returnedBlock).toBe(proto);
    expect(cleanText).toBe('回答正文 [E1]。\n');
    expect(cleanText).not.toContain(CITATION_MAP_OPEN_TAG);
    expect(cleanText).not.toContain('原句');
  });

  it('无协议块：原样返回可见正文，block=null', () => {
    const raw = '纯正文回答，没有协议块';
    expect(splitCitationMapBlock(raw)).toEqual({
      cleanText: raw,
      block: null,
      truncated: false,
    });
  });

  it('未闭合半块：cleanText 截断到开标签前，block=null，truncated=true', () => {
    const raw = `正文内容\n${CITATION_MAP_OPEN_TAG}\n{"v":3,"citations":[`;
    const { cleanText, block: returnedBlock, truncated } =
      splitCitationMapBlock(raw);
    expect(truncated).toBe(true);
    expect(returnedBlock).toBeNull();
    expect(cleanText).toBe('正文内容\n');
  });
});
