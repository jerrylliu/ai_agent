/**
 * lib/citation-markdown.test.ts
 *
 * 引用标注前处理与锚点载荷解析的单元测试（句子级引用定位的数据源头）
 * - prepareChatMarkdown: 出现序号分配 / 句子提取 / 代码围栏跳过
 * - parseCitationAnchorPayload: 组合载荷 / 纯串兼容 / 坏 JSON 降级
 */

import { describe, it, expect } from 'vitest';
import {
  buildCitationAnchorPayload,
  parseCitationAnchorPayload,
  prepareChatMarkdown,
} from './citation-markdown';

describe('lib/citation-markdown', () => {
  /* ====================================================================
   * prepareChatMarkdown —— 引用替换与出现序号
   * ==================================================================*/
  describe('prepareChatMarkdown 引用替换', () => {
    it('单次引用应替换为带序号 1 的占位链接', () => {
      const { markdown } = prepareChatMarkdown('知识库支持【文档 2】解析。');
      expect(markdown).toBe('知识库支持[2](#cite-2-1)解析。');
    });

    it('全角括号包裹的标注（（【文档 X】））应整体替换', () => {
      const { markdown } = prepareChatMarkdown('依据（【文档 1】）得出结论。');
      expect(markdown).toBe('依据[1](#cite-1-1)得出结论。');
    });

    it('同一 refNum 多次出现应递增序号（句子级定位的前提）', () => {
      const content =
        '第一点依据【文档 1】说明。第二点依据【文档 1】展开。第三点见【文档 1】。';
      const { markdown } = prepareChatMarkdown(content);
      expect(markdown).toContain('[1](#cite-1-1)');
      expect(markdown).toContain('[1](#cite-1-2)');
      expect(markdown).toContain('[1](#cite-1-3)');
      expect(markdown).not.toContain('【文档 1】');
    });

    it('不同 refNum 的序号应各自独立计数', () => {
      const content = '对比【文档 1】与【文档 2】，再看【文档 1】。';
      const { markdown } = prepareChatMarkdown(content);
      expect(markdown).toBe(
        '对比[1](#cite-1-1)与[2](#cite-2-1)，再看[1](#cite-1-2)。',
      );
    });

    it('引用协议 v2：正文 [EN] /【EN】令牌归一化为【文档 N】并渲染角标与句子', () => {
      const content = '包管理依据[E1]。\n类型系统见【E2】。';
      const { markdown, sentences } = prepareChatMarkdown(content);
      expect(markdown).toBe(
        '包管理依据[1](#cite-1-1)。\n类型系统见[2](#cite-2-1)。',
      );
      expect(sentences['1-1']).toBe('包管理依据。');
      expect(sentences['2-1']).toBe('类型系统见。');
      // 同一编号先 [E1] 后【文档 1】：共用角标编号、出现序号递增
      const mixed = prepareChatMarkdown('先 [E3]，后【文档 3】。').markdown;
      expect(mixed).toBe('先 [3](#cite-3-1)，后[3](#cite-3-2)。');
    });

    it('代码围栏内的 [EN] 原样保留（不归一化为引用角标）', () => {
      const content = '示例：\n```js\nconst x = arr[E1];\n```\n正文依据 [E1]。';
      const { markdown } = prepareChatMarkdown(content);
      expect(markdown).toContain('const x = arr[E1];');
      expect(markdown).toContain('正文依据 [1](#cite-1-1)。');
      expect(markdown).not.toContain('arr【文档 1】');
    });
  });

  /* ====================================================================
   * prepareChatMarkdown —— 句子提取
   * ==================================================================*/
  describe('prepareChatMarkdown 句子提取', () => {
    it('应框出角标所在句子并移除标注本身', () => {
      const content = '知识库支持Excel解析【文档 2】，可以保留表格结构。';
      const { sentences } = prepareChatMarkdown(content);
      expect(sentences['2-1']).toBe(
        '知识库支持Excel解析，可以保留表格结构。',
      );
    });

    it('同一 refNum 的多次出现应各自对应各自的句子', () => {
      const content =
        '第一句的依据【文档 1】来自上文。第二句依据【文档 1】成立。';
      const { sentences } = prepareChatMarkdown(content);
      expect(sentences['1-1']).toBe('第一句的依据来自上文。');
      expect(sentences['1-2']).toBe('第二句依据成立。');
    });

    it('句子边界应包含句末标点、且不越过前一句的句号', () => {
      const content = '前一句结束。角标所在句【文档 3】带句号。后一句不受影响。';
      const { sentences } = prepareChatMarkdown(content);
      expect(sentences['3-1']).toBe('角标所在句带句号。');
    });

    it('换行应作为句子边界', () => {
      const content = '列表第一项【文档 4】\n第二行内容';
      const { sentences } = prepareChatMarkdown(content);
      expect(sentences['4-1']).toBe('列表第一项');
    });

    it('同句多个引用标注时，句子提示不应残留其它标注字样', () => {
      const content = '综合两份资料（【文档 1】【文档 2】）可知结论。';
      const { sentences } = prepareChatMarkdown(content);
      expect(sentences['1-1']).toBe('综合两份资料可知结论。');
      expect(sentences['2-1']).toBe('综合两份资料可知结论。');
    });

    it('来源说明行按 occurrence 提取为编辑器搜索线索（章节标题信息不丢失）', () => {
      const content =
        '正文结论【文档 1】。\n\n**来源**：以上内容均出自知识库文档《研发部门工作手册 V2》第一章「部门定位与组织架构」1.1 节「部门使命与职责边界」【文档 1】。';
      const { sentences } = prepareChatMarkdown(content);
      expect(sentences['1-2']).toContain('第一章「部门定位与组织架构」');
      expect(sentences['1-2']).toContain('1.1 节「部门使命与职责边界」');
    });
  });

  /* ====================================================================
   * prepareChatMarkdown —— 代码围栏跳过
   * ==================================================================*/
  describe('prepareChatMarkdown 代码围栏', () => {
    it('围栏内的引用标注不应被替换', () => {
      const content = '正文引用【文档 1】。\n```\n代码里【文档 9】\n```';
      const { markdown, sentences } = prepareChatMarkdown(content);
      expect(markdown).toContain('[1](#cite-1-1)');
      // 围栏块原样保留
      expect(markdown).toContain('代码里【文档 9】');
      // 围栏内的标注不参与序号计数与句子提取
      expect(sentences['9-1']).toBeUndefined();
    });

    it('围栏内的标注不应推进后续出现的序号', () => {
      const content = '前文【文档 5】。\n```\n示例【文档 5】\n```\n后文【文档 5】。';
      const { markdown } = prepareChatMarkdown(content);
      expect(markdown).toContain('[5](#cite-5-1)');
      // 后文是 refNum 5 的第 2 次出现（围栏内那次不计数）
      expect(markdown).toContain('[5](#cite-5-2)');
    });

    it('流式未闭合的围栏（尾部无 ```）同样跳过', () => {
      const content = '正文【文档 1】。\n```python\nprint("【文档 7】")';
      const { markdown, sentences } = prepareChatMarkdown(content);
      expect(markdown).toContain('print("【文档 7】")');
      expect(sentences['7-1']).toBeUndefined();
    });
  });

  /* ====================================================================
   * 锚点载荷 v2：buildCitationAnchorPayload / parseCitationAnchorPayload
   * ==================================================================*/  describe('图片角标替换（plan 4.5）', () => {
    it('【图片 N】替换为 [图N](#cite-img-N-occ) 占位链接，occ 独立计数', () => {
      const { markdown } = prepareChatMarkdown(
        '如图【图片 1】与【图片 2】，再看【图片 1】。',
      );
      expect(markdown).toContain('[图1](#cite-img-1-1)');
      expect(markdown).toContain('[图2](#cite-img-2-1)');
      expect(markdown).toContain('[图1](#cite-img-1-2)');
      expect(markdown).not.toContain('【图片');
    });

    it('文档角标与图片角标并存：两套出现序号互不干扰', () => {
      const { markdown, sentences } = prepareChatMarkdown(
        '正文【文档 3】配图【图片 1】。',
      );
      expect(markdown).toContain('[3](#cite-3-1)');
      expect(markdown).toContain('[图1](#cite-img-1-1)');
      // 文档角标的句子提取不受图片标注噪声影响（句末标点保留）
      expect(sentences['3-1']).toBe('正文配图。');
    });
  });

  describe('锚点载荷（v2 版本化对象）', () => {
    it('仅 chunk（查看原文入口）应输出纯字符串，不带 JSON 包装', () => {
      const payload = buildCitationAnchorPayload({ chunk: 'chunk 原文' });
      expect(payload).toBe('chunk 原文');
      expect(parseCitationAnchorPayload(payload)).toEqual({
        chunk: 'chunk 原文',
        span: null,
        hint: null,
        imageIndex: null,
        anchorSectionText: null,
        versionId: null,
      });
    });

    it('带已验证 span 时应往返保持 quote 与坐标', () => {
      const span = { quote: '系统支持增量索引', start: 12, end: 20 };
      const payload = buildCitationAnchorPayload({
        chunk: '前文。系统支持增量索引，提升吞吐。',
        span,
      });
      const parsed = parseCitationAnchorPayload(payload);
      expect(parsed.span).toEqual(span);
      expect(parsed.hint).toBeNull();
      expect(parsed.chunk).toBe('前文。系统支持增量索引，提升吞吐。');
    });

    it('旧消息仅带 hint 时应往返保持句子提示', () => {
      const payload = buildCitationAnchorPayload({
        chunk: 'chunk 原文',
        hint: '这是旧消息的句子提示',
      });
      const parsed = parseCitationAnchorPayload(payload);
      expect(parsed.span).toBeNull();
      expect(parsed.hint).toBe('这是旧消息的句子提示');
    });

    it('空白 hint 应被忽略（不当成有效提示）', () => {
      const payload = buildCitationAnchorPayload({
        chunk: 'chunk 原文',
        hint: '   ',
      });
      expect(payload).toBe('chunk 原文');
    });

    it('旧消息纯 chunk 恰好是 JSON 数组字符串时不应被误解为组合载荷', () => {
      // 回归保护：旧数组格式靠 "parse 成功" 反推语义，会把 JSON 类 chunk 误判
      const chunk = '["a","b"]';
      const parsed = parseCitationAnchorPayload(chunk);
      expect(parsed).toEqual({
        chunk,
        span: null,
        hint: null,
        imageIndex: null,
        anchorSectionText: null,
        versionId: null,
      });
    });

    it('坏 JSON 或版本不符的对象应按原始串处理，不抛错', () => {
      for (const raw of ['{这不是JSON', JSON.stringify({ v: 1, chunk: 'x' })]) {
        const parsed = parseCitationAnchorPayload(raw);
        expect(parsed).toEqual({
          chunk: raw,
          span: null,
          hint: null,
          imageIndex: null,
          anchorSectionText: null,
          versionId: null,
        });
      }
    });

    it('图片引用载荷（plan 4.5）：imageIndex + anchorSectionText 往返保持', () => {
      const payload = buildCitationAnchorPayload({
        chunk: '一张系统架构图',
        imageIndex: 2,
        anchorSectionText: '3.2 系统设计',
      });
      const parsed = parseCitationAnchorPayload(payload);
      expect(parsed.imageIndex).toBe(2);
      expect(parsed.anchorSectionText).toBe('3.2 系统设计');
      expect(parsed.span).toBeNull();
    });

    it('非法 imageIndex（负数/非整数）解析为 null（编辑器降级 anchorSectionText）', () => {
      for (const bad of [-1, 1.5, 'abc']) {
        const payload = JSON.stringify({
          v: 2,
          chunk: 'x',
          imageIndex: bad,
        });
        expect(parseCitationAnchorPayload(payload).imageIndex).toBeNull();
      }
    });

    it('plan 5.3/5.1：span.nodeId 与 versionId 往返保持', () => {
      const payload = buildCitationAnchorPayload({
        chunk: '一段引用原文',
        span: { quote: '引用原文', start: 2, end: 6, nodeId: 'npara0000001' },
        versionId: '42',
      });
      const parsed = parseCitationAnchorPayload(payload);
      expect(parsed.versionId).toBe('42');
      expect(parsed.span?.nodeId).toBe('npara0000001');
    });

    it('nodeId 非字符串 → 整条 span 拒收（坐标合法性优先，走内容搜索兜底）', () => {
      const payload = JSON.stringify({
        v: 2,
        chunk: 'x',
        span: { quote: 'q', start: 0, end: 1, nodeId: 123 },
      });
      expect(parseCitationAnchorPayload(payload).span).toBeNull();
    });

    it('非法 span 结构（end<=start / 非整数 / 缺 quote）应被丢弃为 null', () => {
      const badSpans = [
        { quote: 'abc', start: 5, end: 5 },
        { quote: 'abc', start: 1.5, end: 4.5 },
        { quote: '', start: 0, end: 0 },
        { start: 0, end: 3 },
      ];
      for (const span of badSpans) {
        const payload = JSON.stringify({ v: 2, chunk: 'x', span });
        expect(parseCitationAnchorPayload(payload).span).toBeNull();
      }
    });
  });
});
