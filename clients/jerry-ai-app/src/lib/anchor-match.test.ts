/**
 * lib/anchor-match.test.ts
 *
 * 引用锚点匹配单元测试（引用定位闭环的容错核心）
 * - normalizeAnchorText: 空白归一化
 * - findAnchorBlockIndex: [60, 40, 25] 长度阶梯的命中 / 降级 / 失配
 *
 * 说明：blockTexts 按契约必须已归一化，故用例中的块文本一律不含空白字符。
 */

import { describe, it, expect } from 'vitest';
import {
  ANCHOR_MATCH_LENGTHS,
  ANCHOR_NOT_FOUND,
  buildSentenceCandidates,
  findAllOccurrences,
  findAnchorBlockIndex,
  findAnchorBlockRange,
  findAnchorOffsetInText,
  extractSectionHeadingCandidates,
  isSourceMetadataSentence,
  normalizeAnchorText,
  normalizeHeadingText,
  normalizeSearchText,
  normalizeWithIndexMap,
  searchBigramDice,
} from './anchor-match';

describe('lib/anchor-match', () => {
  /* ====================================================================
   * ANCHOR_MATCH_LENGTHS 契约
   * ==================================================================*/
  describe('ANCHOR_MATCH_LENGTHS', () => {
    it('应按从长到短排列（保证长档优先、定位最精确）', () => {
      expect(ANCHOR_MATCH_LENGTHS).toEqual(
        [...ANCHOR_MATCH_LENGTHS].sort((a, b) => b - a),
      );
    });

    it('应至少包含一个档位', () => {
      expect(ANCHOR_MATCH_LENGTHS.length).toBeGreaterThan(0);
    });
  });

  /* ====================================================================
   * normalizeAnchorText
   * ==================================================================*/
  describe('normalizeAnchorText', () => {
    it('应移除换行、制表符与全角空格等全部空白', () => {
      expect(normalizeAnchorText('第一段\n第二段\t末尾\u3000全角')).toBe(
        '第一段第二段末尾全角',
      );
    });

    it('应移除连续空格', () => {
      expect(normalizeAnchorText('a b  c   d')).toBe('abcd');
    });

    it('空字符串应原样返回', () => {
      expect(normalizeAnchorText('')).toBe('');
    });

    it('无空白文本应原样返回', () => {
      expect(normalizeAnchorText('检索增强生成')).toBe('检索增强生成');
    });

    it('应剥除 markdown 语法符号（md 源码 chunk 与编辑器渲染文本对齐）', () => {
      // md 表格行：管道符/分隔线剥除后单元格连读，可与编辑器表格 textContent 匹配
      expect(normalizeAnchorText('| 层级 | 主要职责 |\n|---|---|\n| 交互层 | 会话 |')).toBe(
        '层级主要职责交互层会话',
      );
      // 加粗/标题/链接符号
      expect(normalizeAnchorText('**重点** 和 #标题')).toBe('重点和标题');
      expect(normalizeAnchorText('[文案](https://a.com)')).toBe('文案https://a.com');
    });

    it('应剥除整段 HTML 标签（含标签名，而非只删尖括号）', () => {
      // 历史脏数据：chunk 是 HTML 表格源码，编辑器里是渲染后的干净文本。
      // 只删 <> 会残留 "tabletrtd层级..." 字母噪声照样失配，必须整段剥除
      expect(
        normalizeAnchorText('<table><tr><td>层级</td><td>职责</td></tr></table>'),
      ).toBe('层级职责');
    });
  });

  /* ====================================================================
   * findAnchorBlockIndex —— 首档命中
   * ==================================================================*/
  describe('findAnchorBlockIndex 首档（60 字）命中', () => {
    it('应返回锚点所在块的下标', () => {
      const blocks = ['第一块内容', '第二块内容', '目标块内容片段'];
      expect(findAnchorBlockIndex(blocks, '目标块内容片段')).toBe(2);
    });

    it('长档应优先于短档，避免命中前缀相同的干扰块', () => {
      const prefix = 'P'.repeat(25);
      const decoy = `${prefix}DECOY`;
      const target = `${prefix}TARGET${'T'.repeat(50)}`;
      const blocks = [decoy, target];
      // 25 档会误命中 blocks[0]，60 档前缀只存在于 blocks[1]
      expect(findAnchorBlockIndex(blocks, target.slice(0, 75))).toBe(1);
    });

    it('锚点含换行时，归一化后仍应命中无换行的块文本', () => {
      const blocks = ['检索增强的核心价值在于让回答可溯源，避免幻觉。'];
      expect(
        findAnchorBlockIndex(blocks, '检索增强的核心价值在于\n让回答可溯源'),
      ).toBe(0);
    });
  });

  /* ====================================================================
   * findAnchorBlockIndex —— 阶梯降级
   * ==================================================================*/
  describe('findAnchorBlockIndex 阶梯降级', () => {
    it('60 字失配时应降级到 40 档命中', () => {
      const head40 = 'H'.repeat(40);
      const blocks = [head40.slice(0, 30), `${head40}文档实际内容`];
      // 锚点在第 41 字之后与文档不一致（文档被编辑过），60 档必然失配
      const anchor = `${head40}入库时的旧内容${'X'.repeat(30)}`;
      // 返回 1 而非 0：证明用的是 40 档（25 档会命中只含 30 字的 blocks[0]）
      expect(findAnchorBlockIndex(blocks, anchor)).toBe(1);
    });

    it('60/40 字均失配时应降级到 25 档命中', () => {
      const head25 = 'H'.repeat(25);
      const blocks = [head25.slice(0, 24), `${head25}目标段落`];
      const anchor = `${head25}入库时的旧内容${'X'.repeat(40)}`;
      // blocks[0] 只有 24 字，25 档也匹配不上，故命中 blocks[1]
      expect(findAnchorBlockIndex(blocks, anchor)).toBe(1);
    });

    it('锚点归一化后不足 60 字时，阶梯去重不应影响命中', () => {
      const shortAnchor = '知识库检索的命中率提升方案';
      const blocks = ['前言', `第二章${shortAnchor}的具体做法`, '结尾'];
      expect(findAnchorBlockIndex(blocks, shortAnchor)).toBe(1);
    });
  });

  /* ====================================================================
   * findAnchorBlockIndex —— 失配与边界
   * ==================================================================*/
  describe('findAnchorBlockIndex 失配与边界', () => {
    it('全部档位失配时应返回 ANCHOR_NOT_FOUND', () => {
      const blocks = ['完全无关的段落甲', '完全无关的段落乙'];
      expect(findAnchorBlockIndex(blocks, 'Z'.repeat(80))).toBe(ANCHOR_NOT_FOUND);
    });

    it('空锚点应返回 ANCHOR_NOT_FOUND', () => {
      expect(findAnchorBlockIndex(['任意内容'], '')).toBe(ANCHOR_NOT_FOUND);
    });

    it('纯空白锚点应返回 ANCHOR_NOT_FOUND', () => {
      expect(findAnchorBlockIndex(['任意内容'], ' \n\t ')).toBe(ANCHOR_NOT_FOUND);
    });

    it('空文档（无文本块）应返回 ANCHOR_NOT_FOUND', () => {
      expect(findAnchorBlockIndex([], '有效锚点')).toBe(ANCHOR_NOT_FOUND);
    });

    it('块文本未归一化时会失配（契约：调用方必须先归一化）', () => {
      expect(findAnchorBlockIndex(['第一段\n第二段'], '第一段第二段')).toBe(
        ANCHOR_NOT_FOUND,
      );
    });
  });

  /* ====================================================================
   * findAnchorBlockIndex —— 滑窗回退（审查修复：前缀跨块/头部脏字符）
   * ==================================================================*/
  describe('findAnchorBlockIndex 滑窗回退', () => {
    it('锚点前缀跨编辑器块（chunk 从标题附近开始）时应滑窗命中正文块', () => {
      // 真实场景：引用 chunk 以短标题开头，标题+正文前缀在编辑器里分属两个块，
      // 60/40/25 字前缀的连续串在任何单块中都不存在 → 前缀阶梯全灭
      const heading = '第三章部署'.repeat(2); // 10 字标题（编辑器中单独一块）
      const para = '段落正文'.repeat(20); // 80 字正文块
      const anchor = `${heading}${para}`.slice(0, 120); // chunk 原文：标题+正文连排
      const blocks = [heading, para];
      expect(findAnchorBlockIndex(blocks, anchor)).toBe(1);
    });

    it('锚点头部有入库管线特有字符（首字符即失配）时应滑窗命中后段', () => {
      // 真实场景：chunk 开头带页码残留 "- 12 -"，编辑器渲染文本无此字符，
      // 任何长度的前缀都必失配；滑窗跳过头部后命中正文段落
      const para = '核心论点'.repeat(20); // 80 字正文块
      const anchor = `- 12 - ${para}`.slice(0, 120);
      expect(findAnchorBlockIndex([para], anchor)).toBe(0);
    });

    it('滑窗与首档重复的窗口应去重（不重复扫描）', () => {
      // 锚点恰好 60 字：滑窗首窗（0..40）与 40 档前缀相同，必须被 tried 去重跳过。
      // 行为上等价（40 档已试过），此处验证不因重复窗口产生错误命中
      const blocks = ['无关内容'];
      expect(findAnchorBlockIndex(blocks, 'X'.repeat(60))).toBe(
        ANCHOR_NOT_FOUND,
      );
    });

    it('锚点不足窗口长度时不应进入滑窗（第一档已覆盖全文）', () => {
      const blocks = ['前言', '第二章目标内容', '结尾'];
      const anchor = '第二章目标内容'; // 7 字，远短于 40 字窗口
      expect(findAnchorBlockIndex(blocks, anchor)).toBe(1);
    });
  });

  /* ====================================================================
   * findAnchorOffsetInText —— 表格行序贯定位（偏移版匹配）
   * ==================================================================*/
  describe('findAnchorOffsetInText', () => {
    it('CSV 整行锚点应命中拼接串中该行起始偏移', () => {
      // 真实场景：xlsx 引用 chunk 是 CSV 行，编辑器表格按行拼接为序贯文本；
      // 逐格文本块装不下整行，必须靠拼接串匹配
      const joined = normalizeAnchorText(
        '日期,产品,金额2026-10-01,笔记本电脑,179972026-10-02,机械键盘,3990',
      );
      expect(findAnchorOffsetInText(joined, '2026-10-01,笔记本电脑,17997')).toBe(
        '日期,产品,金额'.length,
      );
    });

    it('前缀跨行（Sheet 标题 + 表头）应经滑窗命中数据行', () => {
      // chunk 以 "Sheet: 明细" 开头，编辑器中 "Sheet:" 前缀不存在（标题块只有
      // sheet 名），前缀阶梯全灭 → 滑窗命中拼接串内整段落在单行文本的窗口。
      // snippet 实际 120 字，锚点远超 40 字窗口，滑窗必然触发
      const joined = normalizeAnchorText(
        '明细日期,产品,金额2026-10-01,笔记本电脑,179972026-10-02,机械键盘,3990',
      );
      const anchor =
        'Sheet: 明细\n日期,产品,金额\n2026-10-01,笔记本电脑,17997\n2026-10-02,机械键盘,3990';
      const offset = findAnchorOffsetInText(joined, anchor);
      expect(offset).toBeGreaterThanOrEqual(0);
      // 命中的窗口落在拼接串内（换算回行号由调用方负责）
      expect(joined.slice(offset)).toContain('笔记本电脑');
    });

    it('完全失配应返回 ANCHOR_NOT_FOUND', () => {
      expect(findAnchorOffsetInText('表格内容', '完全不同的锚点文本')).toBe(
        ANCHOR_NOT_FOUND,
      );
    });

    it('空锚点应返回 ANCHOR_NOT_FOUND', () => {
      expect(findAnchorOffsetInText('任意内容', '')).toBe(ANCHOR_NOT_FOUND);
    });
  });

  /* ====================================================================
   * findAnchorBlockRange —— chunk 级块区间匹配
   * ==================================================================*/
  describe('findAnchorBlockRange', () => {
    // 真实场景：chunk 全文 = 标题 + 段落 + 表格（表格按行拼接为单个 entry），
    // 编辑器 entries = [标题块, 段落块, 表格, 后续段落]
    const entries = [
      normalizeAnchorText('2.1 五层架构与职责边界'),
      normalizeAnchorText('推荐的分层如下表所示，自上而下依次收敛依赖方向。'),
      normalizeAnchorText('层级,主要职责,典型组件交互层,会话管理,Web 前端编排层,意图识别,工作流引擎'),
      normalizeAnchorText('分层架构是系统设计的通用范式。'),
    ];
    const chunkFull =
      '2.1 五层架构与职责边界\n推荐的分层如下表所示，自上而下依次收敛依赖方向。\n层级,主要职责,典型组件\n交互层,会话管理,Web 前端\n编排层,意图识别,工作流引擎';

    it('chunk 全文横跨标题+段落+表格 → 命中 [0,2] 块区间（含表格）', () => {
      expect(findAnchorBlockRange(entries, chunkFull)).toEqual({
        first: 0,
        last: 2,
      });
    });

    it('chunk 只覆盖中间段落 → 只命中该块', () => {
      const mid = '推荐的分层如下表所示，自上而下依次收敛依赖方向。';
      expect(findAnchorBlockRange(entries, mid)).toEqual({
        first: 1,
        last: 1,
      });
    });

    it('chunk 尾部有解析差异时后缀阶梯降级仍命中正确区间', () => {
      // 模拟 chunk 尾部带编号残留（文档中无此内容），后缀 40/25/15 失配 → 8 字档命中
      const dirty = chunkFull + '（节选）';
      expect(findAnchorBlockRange(entries, dirty)).toEqual({
        first: 0,
        last: 2,
      });
    });

    it('完全失配返回 null（调用方降级单块逻辑）', () => {
      expect(findAnchorBlockRange(entries, '完全无关的锚点内容')).toBeNull();
    });

    it('空锚点或空块序列返回 null', () => {
      expect(findAnchorBlockRange(entries, '')).toBeNull();
      expect(findAnchorBlockRange([], chunkFull)).toBeNull();
    });
  });

  /* ====================================================================
   * buildSentenceCandidates —— 句子级锚点候选（引号片段优先 + 整句兜底）
   * ==================================================================*/
  describe('buildSentenceCandidates', () => {
    it('弯引号（中文 LLM 输出常态）片段应被提取', () => {
      // 回归保护：模式曾因编码降级只匹配 ASCII 直引号，弯引号场景完全失效
      const sentence =
        '模型指出\u201c检索增强生成的核心价值在于让回答可溯源\u201d，这是重点。';
      const candidates = buildSentenceCandidates(sentence);
      const quoted = normalizeAnchorText('检索增强生成的核心价值在于让回答可溯源');
      expect(candidates).toContain(quoted);
      // 引号片段比整句短 → 排在整句之前（越长约精确）
      const full = normalizeAnchorText(sentence);
      expect(candidates.indexOf(quoted)).toBeLessThan(candidates.indexOf(full));
    });

    it('直引号与「」引号片段均应被提取', () => {
      const straight = buildSentenceCandidates(
        '结论是"分层架构收敛了依赖方向成为共识"，已验证。',
      );
      expect(straight).toContain(normalizeAnchorText('分层架构收敛了依赖方向成为共识'));
      const corner = buildSentenceCandidates('结论是「分层架构收敛了依赖方向成为共识」，已验证。');
      expect(corner).toContain(normalizeAnchorText('分层架构收敛了依赖方向成为共识'));
    });

    it('整句应作为兜底候选附在最后', () => {
      const sentence = '这是一段没有引号的普通复述句子。';
      const candidates = buildSentenceCandidates(sentence);
      expect(candidates).toEqual([normalizeAnchorText(sentence)]);
    });

    it('归一化后短于最小长度的引号片段应被丢弃', () => {
      // 引号内只有 3 个字符（低于 SENTENCE_CANDIDATE_MIN_CHARS=8）→ 片段候选被丢弃；
      // 整句归一化后达阈值 → 保留为兜底候选（只丢低价值片段，不丢定位能力）
      const sentence = '他说"短引号"内容';
      const candidates = buildSentenceCandidates(sentence);
      expect(candidates).toEqual([normalizeAnchorText(sentence)]);
      expect(candidates).not.toContain('短引号');
    });

    it('重复候选应去重', () => {
      // 同一引号片段出现两次：两个匹配产出相同的归一化候选，Set 必须收敛为一条
      const frag = '重复的引号片段内容测试';
      const sentence = `"${frag}"前半。" ${frag} "后半。`;
      const candidates = buildSentenceCandidates(sentence);
      const normalized = normalizeAnchorText(frag);
      expect(candidates.filter((c) => c === normalized).length).toBe(1);
    });
  });

  /* ====================================================================
   * 坐标定位辅助：normalizeWithIndexMap / findAllOccurrences
   * ==================================================================*/
  describe('normalizeWithIndexMap', () => {
    it('归一化结果必须与 normalizeAnchorText 完全一致（服务端坐标换算前提）', () => {
      const samples = [
        '**系 统** <b>支持</b> 增量\n索引',
        'a < b 的结论',
        '表格 | 列1 | 列2\n---\n值1 | 值2',
        '普通中文句子，带标点。',
      ];
      for (const text of samples) {
        expect(normalizeWithIndexMap(text).normalized).toBe(
          normalizeAnchorText(text),
        );
      }
    });

    it('映射下标应能还原原文对应字符且单调递增', () => {
      const text = '**系 统** <b>支持</b> 增量\n索引';
      const { normalized, rawIndices } = normalizeWithIndexMap(text);
      expect(normalized).toBe('系统支持增量索引');
      expect(rawIndices).toHaveLength(normalized.length);
      for (let i = 0; i < normalized.length; i++) {
        expect(text[rawIndices[i]]).toBe(normalized[i]);
      }
      for (let i = 1; i < rawIndices.length; i++) {
        expect(rawIndices[i]).toBeGreaterThan(rawIndices[i - 1]);
      }
    });
  });

  describe('findAllOccurrences', () => {
    it('应返回全部非重叠出现位置', () => {
      expect(findAllOccurrences('abcabcab', 'abc')).toEqual([0, 3]);
      expect(findAllOccurrences('aaaa', 'aa')).toEqual([0, 2]);
    });

    it('空 needle 或无匹配应返回空数组', () => {
      expect(findAllOccurrences('abc', '')).toEqual([]);
      expect(findAllOccurrences('abc', 'xyz')).toEqual([]);
    });
  });

  describe('编辑器兜底搜索工具', () => {
    it('normalizeSearchText 应忽略标点、引号、括号与空白差异', () => {
      expect(normalizeSearchText('1.1 节「部门使命与职责边界」')).toBe(
        '11节部门使命与职责边界',
      );
      expect(normalizeHeadingText('1.1 节「部门使命与职责边界」')).toBe(
        '11部门使命与职责边界',
      );
      expect(normalizeHeadingText('1.1 部门使命与职责边界')).toBe(
        '11部门使命与职责边界',
      );
    });

    it('extractSectionHeadingCandidates 应提取章/节标题的完整与纯标题候选', () => {
      const candidates = extractSectionHeadingCandidates(
        '**来源**：以上内容均出自《研发部门工作手册 V2》第一章「部门定位与组织架构」1.1 节「部门使命与职责边界」',
      );
      expect(candidates).toContain('第一章部门定位与组织架构');
      expect(candidates).toContain('部门定位与组织架构');
      expect(candidates).toContain('11部门使命与职责边界');
      expect(candidates).toContain('部门使命与职责边界');
    });

    it('isSourceMetadataSentence 应识别来源/出处说明，但不误判正文论断', () => {
      expect(
        isSourceMetadataSentence(
          '**来源**：以上内容均出自知识库文档《研发部门工作手册 V2》。',
        ),
      ).toBe(true);
      expect(isSourceMetadataSentence('研发中心承担技术价值转化的核心使命。')).toBe(
        false,
      );
    });

    it('searchBigramDice 对复述句给出较高相似度，对无关句保持低分', () => {
      const source =
        '职责边界上需明确三点区别：研发不承担业务决策职责，需求优先级由产品与业务方共同确认。';
      const paraphrase =
        '补充说明：研发不承担业务决策职责，需求优先级由产品与业务方共同确认。';
      expect(searchBigramDice(paraphrase, source)).toBeGreaterThan(0.55);
      expect(searchBigramDice('研发中心使命是技术转化。', '员工报销需在每月十号前提交。')).toBeLessThan(
        0.55,
      );
    });
  });
});
