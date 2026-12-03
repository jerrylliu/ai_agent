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
    });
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

  it('引用块归并连续 > 行；段落连续行按软换行（空格）合并为单段', () => {
    const md = '> 引用一\n> 引用二\n\n第一行\n第二行';
    const d = doc(markdownToTiptapJson(md));
    expect(types(d)).toEqual(['blockquote', 'paragraph']);
    expect(d.content[0].content).toHaveLength(2);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[1].content[0].text).toBe('第一行 第二行'); // CommonMark 软换行
  });

  it('顶层节点上限 500（防恶意大文档，与旧实现一致）', () => {
    const md = Array.from({ length: 600 }, (_, i) => `段落${i}`).join('\n\n');
    const d = doc(markdownToTiptapJson(md));
    expect(d.content).toHaveLength(500);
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
