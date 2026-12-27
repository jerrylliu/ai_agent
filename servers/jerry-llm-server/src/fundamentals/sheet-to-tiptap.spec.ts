/**
 * sheet-to-tiptap.spec.ts - Excel sheet 结构化文本 → Tiptap 表格节点转换测试
 *
 * 覆盖：h3 sheet 标题 + table 节点结构、HeaderRow/TotalRow 指令语义
 *（说明行/表头/汇总行加粗）、非 sheet 文本返回 null 防误伤。
 */
import { sheetTextToTiptapJson } from './sheet-to-tiptap';

interface Node {
  type: string;
  attrs?: Record<string, unknown>;
  content?: Node[];
  text?: string;
  marks?: Array<{ type: string }>;
}

const doc = (json: unknown): any => json as any;

describe('sheetTextToTiptapJson - 结构转换', () => {
  it('多 sheet → 每表一个 h3 标题 + table 节点，首行为 tableHeader', () => {
    const text = [
      'Sheet: 明细',
      '日期,产品,金额',
      '2026-10-01,笔记本电脑,17997',
      '2026-10-02,机械键盘,3990',
      '',
      'Sheet: 汇总',
      '产品类别,金额小计',
      '电子产品,24393',
    ].join('\n');

    const d = doc(sheetTextToTiptapJson(text));
    const types = d.content.map((n: Node) => n.type);
    expect(types).toEqual([
      'heading',
      'table',
      'heading',
      'table',
      'paragraph',
    ]);
    expect(d.content[0].attrs.level).toBe(3);
    expect(d.content[0].content[0].text).toBe('明细');
    expect(d.content[2].content[0].text).toBe('汇总');

    const table = d.content[1];
    expect(table.content).toHaveLength(3);
    expect(table.content[0].content[0].type).toBe('tableHeader');
    expect(table.content[1].content[0].type).toBe('tableCell');
    expect(table.content[1].content[0].content[0].content[0].text).toBe(
      '2026-10-01',
    );
  });

  it('HeaderRow/TotalRow 指令：说明行进表格、表头锚定第 3 行、汇总行整行加粗', () => {
    const text = [
      'Sheet: 汇总',
      'HeaderRow: 3',
      'TotalRow: 5',
      '销售汇总报告,',
      '2026-10-01 ~ 2026-10-11,',
      '产品类别,金额小计',
      '电子产品,24393',
      '总计,24393',
    ].join('\n');

    const d = doc(sheetTextToTiptapJson(text));
    const table = d.content[1];
    // 内容行：2 行说明 + 1 行表头 + 2 行数据 = 5 行
    expect(table.content).toHaveLength(5);
    // 第 3 行（下标 2）为真表头
    expect(table.content[2].content[0].type).toBe('tableHeader');
    expect(table.content[0].content[0].type).toBe('tableCell');
    // 汇总行（内容行号 5 → 下标 4）整行加粗
    const totalRow = table.content[4];
    for (const cell of totalRow.content) {
      for (const p of cell.content ?? []) {
        for (const t of p.content ?? []) {
          expect(t.marks?.some((m) => m.type === 'bold')).toBe(true);
        }
      }
    }
    // 普通数据行不加粗
    expect(
      table.content[3].content[0].content[0].content[0].marks,
    ).toBeUndefined();
  });

  it('短行补空单元格（矩形化）', () => {
    const text = ['Sheet: 测试', 'a,b,c', '1,2'].join('\n');
    const d = doc(sheetTextToTiptapJson(text));
    const table = d.content[1];
    expect(table.content[1].content).toHaveLength(3);
    expect(table.content[1].content[2].content).toEqual([]);
  });

  it('非 sheet 结构化文本（普通 md）→ 返回 null 防误伤', () => {
    expect(sheetTextToTiptapJson('# 标题\n正文段落')).toBeNull();
    expect(sheetTextToTiptapJson('')).toBeNull();
  });
});
