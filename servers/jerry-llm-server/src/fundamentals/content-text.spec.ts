/**
 * content-text.spec.ts
 * contentText 序列化单一事实源（服务端镜像）测试。
 *
 * 核心 invariant：extractContentText(doc) 产出的表格行文本与
 * extractBlockNodes(doc) 的 table-row 块文本**逐字一致**（同一 CSV 序列化
 * 实现）——入库分块的表格行确定性分段与 nodeId 匹配都建立在它之上。
 */

import {
  extractContentText,
  tableDocToSheetText,
  extractTextFromJson,
} from './content-text.js';
import { extractBlockNodes } from './block-nodes.js';

/** 构造一个 docx（html-to-tiptap 形态）文档：标题 + 段落 + 时间表 */
function makeDocxJson(): Record<string, unknown> {
  return {
    type: 'doc',
    content: [
      {
        type: 'heading',
        attrs: { level: 2 },
        content: [{ type: 'text', text: '重要时间节点' }],
      },
      {
        type: 'paragraph',
        content: [{ type: 'text', text: '以下是赛季关键安排。' }],
      },
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            attrs: { nodeId: 'nrow00000001' },
            content: [
              {
                type: 'tableHeader',
                content: [{ type: 'text', text: '时间' }],
              },
              {
                type: 'tableHeader',
                content: [{ type: 'text', text: '事件' }],
              },
            ],
          },
          {
            type: 'tableRow',
            attrs: { nodeId: 'nrow00000002' },
            content: [
              {
                type: 'tableCell',
                content: [{ type: 'text', text: '6月26日' }],
              },
              {
                type: 'tableCell',
                content: [{ type: 'text', text: '新赛季上线' }],
              },
            ],
          },
          {
            type: 'tableRow',
            attrs: { nodeId: 'nrow00000003' },
            content: [
              {
                type: 'tableCell',
                content: [{ type: 'text', text: '7月10日' }],
              },
              {
                type: 'tableCell',
                content: [{ type: 'text', text: '与《彩虹六号》联动,含皮肤' }],
              },
            ],
          },
        ],
      },
    ],
  };
}

describe('extractContentText（contentText 单一事实源）', () => {
  it('含表文档走 sheet 结构化文本：Sheet 标题 + CSV 行（含引号转义）', () => {
    const text = extractContentText(makeDocxJson());
    expect(text).toBe(
      [
        'Sheet: 重要时间节点',
        '以下是赛季关键安排。',
        '时间,事件',
        '6月26日,新赛季上线',
        '7月10日,"与《彩虹六号》联动,含皮肤"',
      ].join('\n'),
    );
  });

  it('【核心 invariant】CSV 行文本与 extractBlockNodes 块文本逐字一致', () => {
    const doc = makeDocxJson();
    const text = extractContentText(doc);
    const lines = text.split('\n').filter((l) => l.trim().length > 0);
    const rowBlocks = extractBlockNodes(doc).filter(
      (b) => b.kind === 'table-row',
    );
    expect(rowBlocks.length).toBe(3);
    // 每个表格行块的文本必须能作为整行在 contentText 中找到（字节级）
    for (const block of rowBlocks) {
      expect(lines).toContain(block.text);
    }
  });

  it('tableHeader 不在首行时输出 HeaderRow 指令；整行加粗输出 TotalRow 指令', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              attrs: { nodeId: 'nrow00000011' },
              content: [
                {
                  type: 'tableCell',
                  content: [{ type: 'text', text: '说明行' }],
                },
              ],
            },
            {
              type: 'tableRow',
              attrs: { nodeId: 'nrow00000012' },
              content: [
                {
                  type: 'tableHeader',
                  content: [{ type: 'text', text: '表头' }],
                },
              ],
            },
            {
              type: 'tableRow',
              attrs: { nodeId: 'nrow00000013' },
              content: [
                {
                  type: 'tableCell',
                  content: [
                    {
                      type: 'text',
                      text: '汇总',
                      marks: [{ type: 'bold' }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    // 表格前无标题行 → 无 Sheet 标题，仅指令行 + CSV（与前端序列化一致）
    const text = extractContentText(doc);
    expect(text).toBe(
      ['HeaderRow: 2', 'TotalRow: 3', '说明行', '表头', '汇总'].join('\n'),
    );
  });

  it('无表文档走纯文本提取：段落/标题补换行', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 1 },
          content: [{ type: 'text', text: '标题' }],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '第一段' }],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '第二段' }],
        },
      ],
    };
    expect(extractContentText(doc)).toBe('标题\n第一段\n第二段');
  });

  it('image 节点输出裸 [图片] 占位符（含 alt 也是——图片补查正则兼容的有意分歧）', () => {
    // html-to-tiptap 的 docx 产物：图片节点被段落包裹（<p><img></p>），
    // 段落为块级 → 图片占位符各自成行
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'image', attrs: { src: 'http://x/a.png', alt: '架构图' } },
          ],
        },
        {
          type: 'paragraph',
          content: [{ type: 'image', attrs: { src: 'http://x/b.png' } }],
        },
      ],
    };
    expect(extractTextFromJson(doc).trim()).toBe('[图片]\n[图片]');
  });

  it('tableDocToSheetText：无表返回 null（调用方回退纯文本路径）', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '纯文本' }] },
      ],
    };
    expect(tableDocToSheetText(doc)).toBeNull();
  });

  it('h1~h3 一律输出 Sheet 标题（与前端 tableDocToSheetText 边界口径一致）', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 3 },
          content: [{ type: 'text', text: '三级' }],
        },
        {
          type: 'heading',
          attrs: { level: 4 },
          content: [{ type: 'text', text: '四级' }],
        },
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              attrs: { nodeId: 'nrow00000021' },
              content: [
                { type: 'tableCell', content: [{ type: 'text', text: 'a' }] },
              ],
            },
          ],
        },
      ],
    };
    expect(tableDocToSheetText(doc)).toBe('Sheet: 三级\n四级\na');
  });
});
