/**
 * markdown-to-tiptap.spec.ts
 * 文档导入转换器测试（2026-11-29 表格/图片丢失事故回归）
 */

import { markdownToTiptapJson } from './markdown-to-tiptap';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const doc = (t: unknown) => (t as any) ?? { content: [] };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const types = (t: unknown) => doc(t).content.map((n: any) => n.type);

describe('markdownToTiptapJson', () => {
  it('空文本返回 null（调用方自行兜底空文档）', () => {
    expect(markdownToTiptapJson('')).toBeNull();
    expect(markdownToTiptapJson('\n\n  \n')).toBeNull();
  });

  it('标题：1~4 级映射，5/6 级截断为 4（编辑器仅配 1~4 级样式）', () => {
    const d = doc(
      markdownToTiptapJson('# 一级\n## 二级\n### 三级\n#### 四级\n##### 五级'),
    );
    expect(types(d)).toEqual([
      'heading',
      'heading',
      'heading',
      'heading',
      'heading',
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content.map((n: any) => n.attrs.level)).toEqual([1, 2, 3, 4, 4]);
  });

  it('markdown 表格 → table/tableRow/tableHeader/tableCell（事故回归：竖线文本）', () => {
    const md = [
      '| 月份 | 产品 | 销售额 |',
      '| --- | --- | --- |',
      '| 1月 | 产品A | 120000 |',
      '| 2月 | 产品**B** | 150000 |',
    ].join('\n');
    const d = doc(markdownToTiptapJson(md));
    expect(types(d)).toEqual(['table']);
    const table = d.content[0];
    expect(table.content).toHaveLength(3); // 表头 + 2 数据行（分隔行已剔除）
    const header = table.content[0];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(header.content.map((c: any) => c.type)).toEqual([
      'tableHeader',
      'tableHeader',
      'tableHeader',
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(header.content[0].content[0].content[0].text).toBe('月份');
    // 单元格内加粗解析为 marks（不再是字面 **）——第 2 数据行"产品**B**"
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cellTexts: any[] = table.content[2].content[1].content[0].content;
    expect(cellTexts[0]).toEqual({ type: 'text', text: '产品' });
    expect(cellTexts[1].text).toBe('B');
    expect(cellTexts[1].marks).toEqual([{ type: 'bold' }]);
  });

  it('单元格内的转义竖线 \\| 不被拆列', () => {
    const md = '| 名称 | 说明 |\n| --- | --- |\n| A\\|B | 备注 |';
    const d = doc(markdownToTiptapJson(md));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cells = d.content[0].content[1].content.map(
      (c: any) => c.content[0].content[0].text,
    );
    expect(cells).toEqual(['A|B', '备注']);
  });

  it('独立行图片 → image 节点（事故回归：图片变普通文字）', () => {
    const md = '前言\n\n![架构图](http://localhost:3000/files/a.png)\n\n后记';
    const d = doc(markdownToTiptapJson(md));
    expect(types(d)).toEqual(['paragraph', 'image', 'paragraph']);
    expect(d.content[1].attrs).toEqual({
      src: 'http://localhost:3000/files/a.png',
      alt: '架构图',
      title: null,
      // plan 4.5：无配对表时按文档序顺序编号
      imageIndex: 0,
    });
  });

  it('imageIndexes 配对表：按文档序把 sourceIndex 赋给 image 节点（plan 4.5）', () => {
    const md =
      '![第一张](http://x/1.png)\n\n![第二张](http://x/2.png)\n\n![第三张](http://x/3.png)';
    const d = doc(
      // 占位符配对表：第 1、2 个配对成功（sourceIndex 2 / 0），第 3 个失败（-1）
      markdownToTiptapJson(md, undefined, { imageIndexes: [2, 0, -1] }),
    );
    expect(types(d)).toEqual(['image', 'image', 'image']);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // 第 3 个配对失败（-1）→ 不赋 imageIndex（宁可不定位，不给错定位）
    expect(d.content.map((n: any) => n.attrs.imageIndex)).toEqual([
      2,
      0,
      undefined,
    ]);
  });

  it('imageIndexes 配对表 -1（配对失败）：image 节点不赋 imageIndex', () => {
    const md = '![唯一](http://x/1.png)';
    const d = doc(markdownToTiptapJson(md, undefined, { imageIndexes: [-1] }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[0].attrs.imageIndex).toBeUndefined();
  });

  it('内联样式：加粗/斜体/行内代码/链接 → marks；行内图片保持文先图后', () => {
    const md =
      '这是 **加粗** 与 *斜体* 与 `code` 与 [链接](http://x.com) 和 ![图](http://y/z.png)';
    const d = doc(markdownToTiptapJson(md));
    expect(types(d)).toEqual(['paragraph', 'image']);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const marks: any[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    d.content[0].content.forEach((t: any) =>
      t.marks?.forEach((mk: any) => marks.push(mk.type)),
    );
    expect(marks).toEqual(['bold', 'italic', 'code', 'link']);
    expect(d.content[1].attrs.src).toBe('http://y/z.png');
  });

  it('列表：无序/有序归并成组，混排自动分组', () => {
    const md = '- 甲\n- 乙\n1. 第一\n2. 第二\n- 丙';
    const d = doc(markdownToTiptapJson(md));
    expect(types(d)).toEqual(['bulletList', 'orderedList', 'bulletList']);
    expect(d.content[0].content).toHaveLength(2);
    expect(d.content[1].content[0].content[0].content[0].text).toBe('第一');
  });

  it('嵌套列表：2 空格缩进一层 → listItem 内嵌子 list（与生成侧 3 级约定对齐）', () => {
    const md = ['- 甲', '  - 甲一', '  - 甲二', '- 乙'].join('\n');
    const d = doc(markdownToTiptapJson(md));
    expect(types(d)).toEqual(['bulletList']);
    const list = d.content[0];
    expect(list.content).toHaveLength(2); // 甲、乙
    const jia = list.content[0];
    // 甲 = paragraph + 嵌套 bulletList（甲一、甲二）
    expect(jia.content[0].type).toBe('paragraph');
    expect(jia.content[1].type).toBe('bulletList');
    expect(jia.content[1].content).toHaveLength(2);
    expect(jia.content[1].content[0].content[0].content[0].text).toBe('甲一');
    // 乙无嵌套
    expect(list.content[1].content).toHaveLength(1);
    expect(list.content[1].content[0].type).toBe('paragraph');
  });

  it('有序列表嵌套无序子列表 + 类型切换同级断开', () => {
    const md = ['1. 步骤', '  - 细节', '2. 收尾'].join('\n');
    const d = doc(markdownToTiptapJson(md));
    expect(types(d)).toEqual(['orderedList']);
    const step = d.content[0].content[0];
    expect(step.content[0].type).toBe('paragraph');
    expect(step.content[1].type).toBe('bulletList');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[0].content).toHaveLength(2); // 步骤、收尾同属一个 orderedList
  });

  it('围栏代码块：保留原始换行与语言；未闭合时兜底产出', () => {
    const md = '```python\nprint(1)\nprint(2)';
    const d = doc(markdownToTiptapJson(md));
    expect(types(d)).toEqual(['codeBlock']);
    expect(d.content[0].attrs.language).toBe('python');
    expect(d.content[0].content[0].text).toBe('print(1)\nprint(2)');
  });

  it('代码块内的 # 与 | 不被结构解析（跳过规则回归）', () => {
    const md = '```\n# 不是标题\n| 不是 | 表格 |\n```';
    const d = doc(markdownToTiptapJson(md));
    expect(types(d)).toEqual(['codeBlock']);
    expect(d.content[0].content[0].text).toContain('# 不是标题');
  });

  it('引用块：连续 > 行合并为同一段落（软换行），空 > 行才是段落分隔', () => {
    const md = '> 引用一\n> 引用二\n>\n> 引用三\n\n第一行\n第二行';
    const d = doc(markdownToTiptapJson(md));
    expect(types(d)).toEqual(['blockquote', 'paragraph']);
    // 连续两行是同一段落（CommonMark 软换行），空引用行才分段
    expect(d.content[0].content).toHaveLength(2);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[0].content[0].content[0].text).toBe('引用一 引用二');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[0].content[1].content[0].text).toBe('引用三');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[1].content[0].text).toBe('第一行 第二行'); // CommonMark 软换行
  });

  it('松散列表：空行不终止列表，编号不被重置（实测 <ol> 9→17 回归）', () => {
    const md = ['1. 甲', '', '2. 乙', '   - 乙一', '', '3. 丙'].join('\n');
    const d = doc(markdownToTiptapJson(md));
    expect(types(d)).toEqual(['orderedList']);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[0].content).toHaveLength(3);
    // 乙 的嵌套子列表挂在 listItem 内，而不是被提到顶层
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const yi = d.content[0].content[1];
    expect(yi.content[1].type).toBe('bulletList');
  });

  it('有序列表起始序号保留为 start（从 3. 开始的列表不被重置为 1）', () => {
    const d = doc(markdownToTiptapJson('3. 丙\n4. 丁'));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[0].type).toBe('orderedList');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[0].attrs).toEqual({ start: 3 });
  });

  it('行尾两个空格 → hardBreak 节点（强制换行不丢失）', () => {
    const d = doc(markdownToTiptapJson('第一行  \n第二行'));
    expect(types(d)).toEqual(['paragraph']);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[0].content.map((n: any) => n.type ?? 'text')).toEqual([
      'text',
      'hardBreak',
      'text',
    ]);
  });

  it('setext 标题（=== / --- 下划线）识别为 heading；独立 --- 为分隔线', () => {
    const d = doc(markdownToTiptapJson('一级\n===\n\n二级\n---\n\n---'));
    expect(types(d)).toEqual(['heading', 'heading', 'horizontalRule']);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content.slice(0, 2).map((n: any) => n.attrs.level)).toEqual([1, 2]);
  });

  it('缩进代码块（4 空格起行）→ codeBlock；列表项缩进续行不误判为代码', () => {
    const d = doc(markdownToTiptapJson('段落\n\n    代码一\n    代码二\n\n- 项目\n    续行说明'));
    expect(types(d)).toEqual([
      'paragraph',
      'codeBlock',
      'bulletList',
      'paragraph',
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[1].content[0].text).toBe('代码一\n代码二');
    // 列表项的 4 空格续行不能被吞成代码块（否则编辑器里会凭空多出代码块）；
    // 当前实现把它作为紧随列表的独立段落保留，内容不丢
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[3].content[0].text).toBe('续行说明');
  });

  it('长文档（600 块）不再被截断（审查修正：500 上限静默丢内容事故回归）', () => {
    const md = Array.from({ length: 600 }, (_, i) => `段落${i}`).join('\n\n');
    const d = doc(markdownToTiptapJson(md));
    expect(d.content).toHaveLength(600);
  });

  it('触发上限截断时应回调 onTruncated 上报丢弃块数（截断可观测）', () => {
    // 用 20500 个段落构造超过 20000 上限的文档（生成与解析均在毫秒级）
    const md = Array.from({ length: 20500 }, (_, i) => `段落${i}`).join('\n\n');
    let reported = -1;
    const d = doc(markdownToTiptapJson(md, (dropped) => (reported = dropped)));
    expect(d.content).toHaveLength(20000);
    expect(reported).toBe(500);
  });

  it('未截断时不回调 onTruncated', () => {
    let called = false;
    markdownToTiptapJson('只有一个段落', () => {
      called = true;
    });
    expect(called).toBe(false);
  });

  it('单行 HTML 表格不再吞掉后续正文（#102 事故回归：起始行自带 </table>）', () => {
    // MinerU 单行表格形态：L39 = <table>整表</table>，其后还有正文与第二张表
    const table1 = '<table><tr><td>编排层</td><td>意图识别</td></tr></table>';
    const table2 = '<table><tr><td>检查项</td><td>通过标准</td></tr></table>';
    const md = [
      '## 2.1 五层架构',
      table1,
      '## 第三章 知识库',
      '检索增强正文内容。',
      '## 附录 关键检查清单',
      table2,
      '免责说明：本文仅供参考。',
    ].join('\n');
    const d = doc(markdownToTiptapJson(md));
    // 修复前：收集循环从 table1 后一路吞到 table2 的 </table>，中间正文全丢
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = (d.content as any[])
      .map(function walk(n: any): string {
        if (typeof n.text === 'string') return n.text;
        if (Array.isArray(n.content)) return n.content.map(walk).join('');
        return '';
      })
      .join('\n');
    expect(text).toContain('第三章 知识库');
    expect(text).toContain('检索增强正文内容');
    expect(text).toContain('附录 关键检查清单');
    expect(text).toContain('免责说明');
    // 两张表都应产出 table 节点
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tableCount = (d.content as any[]).filter((n) => n.type === 'table').length;
    expect(tableCount).toBe(2);
  });

  it('多行 HTML 表格（起始行不含闭合标签）收集行为不变', () => {
    const md = [
      '<table>',
      '<tr><td>A</td><td>B</td></tr>',
      '</table>',
      '表格之后的段落。',
    ].join('\n');
    const d = doc(markdownToTiptapJson(md));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[0].type).toBe('table');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[1].type).toBe('paragraph');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[1].content[0].text).toContain('表格之后的段落');
  });

  it('行中起始/闭合后带文字的表格：前后文字保留为段落（根修复回归）', () => {
    // 字符级抽取应把同行前后文字隔开成独立段落，表格精确取一对标签之间
    const md = '前置说明文字<table><tr><td>A1</td><td>B1</td></tr></table>后缀说明文字';
    const d = doc(markdownToTiptapJson(md));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((d.content as any[]).some((n) => n.type === 'table')).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = (d.content as any[])
      .map(function walk(n: any): string {
        if (typeof n.text === 'string') return n.text;
        if (Array.isArray(n.content)) return n.content.map(walk).join('');
        return '';
      })
      .join('\n');
    expect(text).toContain('前置说明文字');
    expect(text).toContain('后缀说明文字');
  });

  it('代码围栏内的 <table> 是示例代码，不抽取为表格节点', () => {
    const md = ['```text', '<table><tr><td>示例代码</td></tr></table>', '```'].join('\n');
    const d = doc(markdownToTiptapJson(md));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((d.content as any[]).some((n) => n.type === 'table')).toBe(false);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((d.content as any[]).some((n) => n.type === 'codeBlock')).toBe(true);
  });

  it('xlsx sheet 文本不是 markdown：整体按普通段落保留（不误伤）', () => {
    const md = 'Sheet: 明细\n月份,产品,销售额\n1月,产品A,120000';
    const d = doc(markdownToTiptapJson(md));
    // 无 | 分隔符 → 全部按段落合并；xlsx 走 sourceFormat 网格化转换（基于
    // 原始 text 字段），本转换器产出的 contentJson 对 xlsx 仅作展示兜底
    expect(types(d)).toEqual(['paragraph']);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[0].content).toHaveLength(1); // 软换行合并为单 text
  });
});
