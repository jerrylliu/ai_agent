/**
 * 编辑器引用锚点定位测试（plan 7.1：定位机制收口）
 *
 * 用真实无头 Tiptap 编辑器（StarterKit + TableKit + ImageNode + NodeId +
 * AnchorHighlight）驱动 scrollToAnchorInEditor，断言定位优先级与高亮范围：
 *   - 图片引用：imageIndex 精确命中 → anchorSectionText 文本降级 → miss；
 *   - nodeId 找块优先于内容搜索；文本块行内高亮 / 表格行整行高亮 / quote
 *     失配降级整块；
 *   - nodeId 未命中降级 chunk 内容搜索；
 *   - chunk 内容搜索、跨块 chunk 区间、表格 CSV 行定位；
 *   - 安全不变量（INV-7）：span/hint 匹配不越出 chunk 命中范围；
 *   - 版本失效判定（plan 5.1）：最新非 txt 版本比对、txt 快照不误报。
 */

import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { TableKit } from '@tiptap/extension-table';
import { NodeId } from '@/components/Editor/extensions/NodeId';
import { ImageNode } from '@/components/Editor/extensions/ImageNode';
import {
  ANCHOR_HIGHLIGHT_CLASS,
  AnchorHighlight,
} from '@/components/Editor/extensions/AnchorHighlight';
import type { ParsedCitationAnchor } from '@/lib/citation-markdown';
import {
  buildAnchorLocateFeedback,
  findLatestNonTxtVersion,
  isAnchorVersionStale,
  locateAnchorInEditor,
  scrollToAnchorInEditor,
} from './anchor-locate';

const editors: Editor[] = [];

beforeAll(() => {
  // jsdom 不实现 scrollIntoView（真实浏览器/WebView 才滚动）
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = vi.fn();
  }
});

afterEach(() => {
  while (editors.length) editors.pop()!.destroy();
});

/** 创建真实编辑器：注入文档内容后走 setContent（触发 NodeId 对账） */
function createEditor(content: Record<string, unknown> = { type: 'doc', content: [{ type: 'paragraph' }] }): Editor {
  const editor = new Editor({
    extensions: [StarterKit, TableKit, ImageNode, NodeId, AnchorHighlight],
    content,
  });
  editors.push(editor);
  return editor;
}

/** 构造锚点载荷（各字段有默认值，用例只覆盖关注字段） */
function makeAnchor(
  overrides: Partial<ParsedCitationAnchor> = {},
): ParsedCitationAnchor {
  return {
    chunk: '',
    span: null,
    hint: null,
    imageIndex: null,
    anchorSectionText: null,
    versionId: null,
    ...overrides,
  };
}

/** 文档内当前带高亮装饰的元素 */
function highlightEls(editor: Editor): Element[] {
  return Array.from(
    editor.view.dom.querySelectorAll(`.${ANCHOR_HIGHLIGHT_CLASS}`),
  );
}

describe('scrollToAnchorInEditor 基础行为', () => {
  it('空文档（内容尚未同步）返回 stale', () => {
    const editor = createEditor({ type: 'doc', content: [{ type: 'paragraph' }] });
    expect(
      scrollToAnchorInEditor(editor, makeAnchor({ chunk: '任意内容' })),
    ).toBe('stale');
  });

  it('chunk 全文档找不到 → miss，且无高亮', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '第一段内容' }] },
      ],
    });
    expect(
      scrollToAnchorInEditor(
        editor,
        makeAnchor({ chunk: '完全不存在的chunk内容' }),
      ),
    ).toBe('miss');
    expect(highlightEls(editor)).toHaveLength(0);
  });
});

describe('nodeId 找块（plan 5.3）', () => {
  it('nodeId 优先于内容搜索：同文本两块，只高亮 nodeId 指向的块', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { nodeId: 'nfirst0000001' },
          content: [{ type: 'text', text: '相同内容的段落文字' }],
        },
        {
          type: 'paragraph',
          attrs: { nodeId: 'nsecond000001' },
          content: [{ type: 'text', text: '相同内容的段落文字' }],
        },
      ],
    });
    const result = scrollToAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '相同内容的段落文字',
        span: { quote: '相同内容', start: 0, end: 4, nodeId: 'nsecond000001' },
      }),
    );
    expect(result).toBe('hit');
    // 段落 pos：第一段 [0, 11)，第二段 [11, 22)
    const firstDom = editor.view.nodeDOM(0);
    const secondDom = editor.view.nodeDOM(11);
    expect(
      (firstDom as HTMLElement).querySelector(`.${ANCHOR_HIGHLIGHT_CLASS}`),
    ).toBeNull();
    const inline = (secondDom as HTMLElement).querySelector(
      `.${ANCHOR_HIGHLIGHT_CLASS}`,
    );
    expect(inline).not.toBeNull();
    expect(inline?.textContent).toBe('相同内容');
  });

  it('nodeId 命中但 quote 在该块内失配 → 降级整块高亮（仍 hit）', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { nodeId: 'ntarget000001' },
          content: [{ type: 'text', text: '目标段落内容' }],
        },
      ],
    });
    const result = scrollToAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '目标段落内容',
        span: {
          quote: '块内不存在的句子',
          start: 0,
          end: 8,
          nodeId: 'ntarget000001',
        },
      }),
    );
    expect(result).toBe('hit');
    const blockDom = editor.view.nodeDOM(0) as HTMLElement;
    expect(blockDom.classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(true);
  });

  it('nodeId 未命中（块被删/存量文档）→ 降级 chunk 内容搜索命中', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '第一句原文。第二句原文。' }],
        },
      ],
    });
    const result = scrollToAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '第一句原文。第二句原文。',
        span: {
          quote: '第二句原文',
          start: 6,
          end: 11,
          nodeId: 'nmissing000001',
        },
      }),
    );
    expect(result).toBe('hit');
    const inline = editor.view.dom.querySelector(
      `.${ANCHOR_HIGHLIGHT_CLASS}`,
    );
    expect(inline?.textContent).toBe('第二句原文');
  });

  it('nodeId 指向 listItem（逐条型清单条目）：整条条目高亮，不影响其他条目', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          content: [
            {
              type: 'listItem',
              attrs: { nodeId: 'nitem0000003' },
              content: [
                {
                  type: 'paragraph',
                  content: [
                    {
                      type: 'text',
                      text: '包管理：https://www.npmjs.com - npm 仓库',
                    },
                  ],
                },
              ],
            },
            {
              type: 'listItem',
              attrs: { nodeId: 'nitem0000008' },
              content: [
                {
                  type: 'paragraph',
                  content: [
                    {
                      type: 'text',
                      text: '前端框架：https://react.dev - React 官网',
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const result = scrollToAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '包管理：https://www.npmjs.com - npm 仓库',
        span: {
          quote: '包管理：https://www.npmjs.com - npm 仓库',
          start: 0,
          end: 36,
          nodeId: 'nitem0000003',
        },
      }),
    );
    expect(result).toBe('hit');
    const items = editor.view.dom.querySelectorAll('li');
    expect(items[0].classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(true);
    expect(items[1].classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(false);
  });

  it('nodeId 指向 tableRow：整行高亮', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                {
                  type: 'tableCell',
                  content: [{ type: 'text', text: '月份' }],
                },
                {
                  type: 'tableCell',
                  content: [{ type: 'text', text: '销售额' }],
                },
              ],
            },
            {
              type: 'tableRow',
              attrs: { nodeId: 'nrowtarget001' },
              content: [
                {
                  type: 'tableCell',
                  content: [{ type: 'text', text: '1月' }],
                },
                {
                  type: 'tableCell',
                  content: [{ type: 'text', text: '12000' }],
                },
              ],
            },
          ],
        },
      ],
    });
    const result = scrollToAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '1月,12000',
        span: {
          quote: '1月,12000',
          start: 0,
          end: 8,
          nodeId: 'nrowtarget001',
        },
      }),
    );
    expect(result).toBe('hit');
    const rows = editor.view.dom.querySelectorAll('tr');
    expect(rows[0].classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(false);
    expect(rows[1].classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(true);
  });
});

describe('chunk 内容搜索与精确范围（INV-7 不越界）', () => {
  it('chunk 内容搜索：span 命中统一块内 → 行内高亮', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '这是唯一命中的chunk文本内容，其余略。' },
          ],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '其他无关段落' }],
        },
      ],
    });
    const result = scrollToAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '这是唯一命中的chunk文本内容，其余略。',
        span: { quote: '命中的chunk文本', start: 5, end: 15 },
      }),
    );
    expect(result).toBe('hit');
    const inline = editor.view.dom.querySelector(
      `.${ANCHOR_HIGHLIGHT_CLASS}`,
    );
    expect(inline?.textContent).toBe('命中的chunk文本');
  });

  it('INV-7：span.quote 只存在于 chunk 范围之外 → 不越界高亮，降级 chunk 整段', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '甲段落的关键内容' }],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '乙段落独有的句子不在范围内' }],
        },
      ],
    });
    const result = scrollToAnchorInEditor(
      editor,
      makeAnchor({
        // chunk 唯一命中第一段；quote 只出现在第二段（chunk 范围之外）
        chunk: '甲段落的关键内容',
        span: { quote: '乙段落独有的句子不在范围内', start: 0, end: 13 },
      }),
    );
    expect(result).toBe('hit');
    const p1Dom = editor.view.nodeDOM(0) as HTMLElement;
    const p2Pos = editor.state.doc.content.child(0).nodeSize;
    const p2Dom = editor.view.nodeDOM(p2Pos) as HTMLElement;
    // chunk 命中的块整段高亮
    expect(p1Dom.classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(true);
    // 范围外块不得被高亮（宁可不精确，不错误高亮）
    expect(p2Dom.classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(false);
    expect(p2Dom.querySelector(`.${ANCHOR_HIGHLIGHT_CLASS}`)).toBeNull();
  });

  it('hint 旧消息兜底：引号片段在 chunk 范围内行内高亮', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: '模型说：这里引用了“目标句子在原文之中”这句话。',
            },
          ],
        },
      ],
    });
    const result = scrollToAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '模型说：这里引用了“目标句子在原文之中”这句话。',
        hint: '模型说这里引用了“目标句子在原文之中”这句话',
      }),
    );
    expect(result).toBe('hit');
    const inline = editor.view.dom.querySelector(
      `.${ANCHOR_HIGHLIGHT_CLASS}`,
    );
    expect(inline?.textContent).toBe('目标句子在原文之中');
  });

  it('chunk 跨块区间：标题 + 段落一起高亮', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 1 },
          content: [{ type: 'text', text: '第一章概述' }],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '正文第一段内容' }],
        },
      ],
    });
    const result = scrollToAnchorInEditor(
      editor,
      makeAnchor({ chunk: '第一章概述正文第一段内容' }),
    );
    expect(result).toBe('hit');
    const headingDom = editor.view.nodeDOM(0) as HTMLElement;
    const paragraphDom = editor.view.nodeDOM(
      editor.state.doc.content.child(0).nodeSize,
    ) as HTMLElement;
    expect(headingDom.classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(true);
    expect(paragraphDom.classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(true);
  });

  it('表格 CSV 行 chunk（无 nodeId）：span 命中表格行 → 整行高亮（不整表）', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                { type: 'tableCell', content: [{ type: 'text', text: '月份' }] },
                {
                  type: 'tableCell',
                  content: [{ type: 'text', text: '销售额' }],
                },
              ],
            },
            {
              type: 'tableRow',
              content: [
                { type: 'tableCell', content: [{ type: 'text', text: '1月' }] },
                { type: 'tableCell', content: [{ type: 'text', text: '12000' }] },
              ],
            },
            {
              type: 'tableRow',
              content: [
                { type: 'tableCell', content: [{ type: 'text', text: '2月' }] },
                { type: 'tableCell', content: [{ type: 'text', text: '15000' }] },
              ],
            },
          ],
        },
      ],
    });
    const result = scrollToAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '1月,12000',
        span: { quote: '1月,12000', start: 0, end: 8 },
      }),
    );
    expect(result).toBe('hit');
    const rows = editor.view.dom.querySelectorAll('tr');
    expect(rows[0].classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(false);
    expect(rows[1].classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(true);
    expect(rows[2].classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(false);
  });
});

describe('图片引用定位（plan 4.5）', () => {
  it('imageIndex 精确命中：高亮对应图片节点（不回退文本）', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '图片上方说明文字' }],
        },
        { type: 'image', attrs: { src: 'https://example.com/a.png', imageIndex: 2 } },
      ],
    });
    const result = scrollToAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '图片上方说明文字',
        imageIndex: 2,
        anchorSectionText: '图片上方说明文字',
      }),
    );
    expect(result).toBe('hit');
    const img = editor.view.dom.querySelector('img');
    expect(img?.classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(true);
    // 未误高亮段落（图片节点命中即返回）
    const pDom = editor.view.nodeDOM(0) as HTMLElement;
    expect(pDom.classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(false);
  });

  it('imageIndex 未命中（图片被删/旧文档）→ anchorSectionText 文本降级命中', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '图表一销售说明文字' }],
        },
        { type: 'image', attrs: { src: 'https://example.com/a.png', imageIndex: 0 } },
      ],
    });
    const result = scrollToAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '图片描述',
        imageIndex: 5,
        anchorSectionText: '图表一销售说明文字',
      }),
    );
    expect(result).toBe('hit');
    const pDom = editor.view.nodeDOM(0) as HTMLElement;
    expect(pDom.classList.contains(ANCHOR_HIGHLIGHT_CLASS)).toBe(true);
  });

  it('imageIndex 与 anchorSectionText 双双未命中 → miss，无任何高亮', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '普通段落文本' }],
        },
      ],
    });
    const result = scrollToAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '',
        imageIndex: 9,
        anchorSectionText: '不存在的图片说明文字',
      }),
    );
    expect(result).toBe('miss');
    expect(highlightEls(editor)).toHaveLength(0);
  });
});

describe('版本失效判定（plan 5.1）', () => {
  const versions = [
    { id: 20, versionNumber: 5, fileType: 'txt' }, // 编辑保存追加的最新快照
    { id: 11, versionNumber: 4, fileType: 'docx' }, // 最新非 txt 版本
    { id: 10, versionNumber: 3, fileType: 'docx' },
  ];

  it('取最新非 txt 版本：跳过编辑保存追加的 txt 快照', () => {
    expect(findLatestNonTxtVersion(versions)?.id).toBe(11);
  });

  it('docx 编辑保存后（txt 快照追加）不误报版本失效', () => {
    const latestId = String(findLatestNonTxtVersion(versions)!.id);
    expect(isAnchorVersionStale(latestId, latestId)).toBe(false);
  });

  it('上传了新版本（最新非 txt 变化）→ 判定失效', () => {
    const newer = [
      ...versions,
      { id: 30, versionNumber: 6, fileType: 'pdf' },
    ];
    const latestId = String(findLatestNonTxtVersion(newer)!.id);
    expect(isAnchorVersionStale('11', latestId)).toBe(true);
  });

  it('legacy 无 versionId 或无版本记录：不提示', () => {
    expect(isAnchorVersionStale(null, '11')).toBe(false);
    expect(isAnchorVersionStale('11', null)).toBe(false);
  });

  it('全部为 txt 版本时无最新非 txt 版本', () => {
    expect(
      findLatestNonTxtVersion([{ id: 1, versionNumber: 1, fileType: 'txt' }]),
    ).toBeUndefined();
  });
});

describe('打开编辑器后的隐藏搜索兜底（不依赖后端 span）', () => {
  const headingDoc = {
    type: 'doc',
    content: [
      {
        type: 'heading',
        attrs: { level: 1 },
        content: [{ type: 'text', text: '第一章　部门定位与组织架构' }],
      },
      {
        type: 'heading',
        attrs: { level: 2 },
        content: [{ type: 'text', text: '1.1 部门使命与职责边界' }],
      },
      {
        type: 'paragraph',
        content: [
          {
            type: 'text',
            text: '研发中心承担技术价值转化的核心使命，围绕客户需求推动成果落地。',
          },
        ],
      },
    ],
  };

  it('来源说明句带“1.1 节”多字变体：按章节标题定位并高亮，不落回整块', () => {
    const editor = createEditor(headingDoc);
    const hint =
      '**来源**：以上内容均出自知识库文档《研发部门工作手册 V2》第一章「部门定位与组织架构」1.1 节「部门使命与职责边界」。';
    const outcome = locateAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '这一段旧chunk已经因为文档编辑不匹配',
        hint,
      }),
    );
    expect(outcome.status).toBe('hit');
    expect(outcome.precision).toBe('section');
    expect(outcome.detail).toBe('1.1 部门使命与职责边界');
    const highlighted = highlightEls(editor).map((el) => el.textContent ?? '');
    expect(highlighted.some((text) => text.includes('第一章'))).toBe(true);
    expect(highlighted.some((text) => text.includes('1.1 部门使命与职责边界'))).toBe(
      true,
    );
    const feedback = buildAnchorLocateFeedback(outcome, false);
    expect(feedback.tone).toBe('success');
    expect(feedback.text).toContain('已定位到引用章节：1.1 部门使命与职责边界');
  });

  it('chunk 失配后按回答句逐字命中（容忍引号/标点差异）→ 行内高亮原句', () => {
    const editor = createEditor(headingDoc);
    const outcome = locateAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '旧版本已被删除的块内容',
        hint: '研发中心承担“技术价值转化”的核心使命，围绕客户需求推动成果落地。',
      }),
    );
    expect(outcome.status).toBe('hit');
    expect(outcome.precision).toBe('exact');
    const inline = highlightEls(editor).find((el) =>
      (el.textContent ?? '').includes('研发中心承担'),
    );
    expect(inline).toBeDefined();
    expect(buildAnchorLocateFeedback(outcome, false).text).toBe(
      '已定位到引用原文',
    );
  });

  it('chunk 失配且复述句不逐字出现 → 按段落语义相似度定位并高亮原句', () => {
    const editor = createEditor(headingDoc);
    const outcome = locateAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '旧版本已被删除的块内容',
        hint: '核心使命是技术价值转化，围绕客户需求让成果落地。',
      }),
    );
    expect(outcome.status).toBe('hit');
    expect(outcome.precision).toBe('paragraph');
    expect(highlightEls(editor).length).toBeGreaterThan(0);
    expect(buildAnchorLocateFeedback(outcome, false).text).toContain(
      '已根据引用内容定位到对应段落',
    );
  });

  it('出处说明既无章节标题又找不到块：仅确认来源文档，不误高亮正文', () => {
    const editor = createEditor({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '与引用完全无关的正文段落。' }],
        },
      ],
    });
    const outcome = locateAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '旧版本已被删除的块内容',
        hint: '来源：以上内容均出自知识库文档《XX手册》。',
      }),
    );
    expect(outcome.status).toBe('hit');
    expect(outcome.precision).toBe('source');
    expect(highlightEls(editor)).toHaveLength(0);
    expect(buildAnchorLocateFeedback(outcome, false).text).toBe(
      '已打开来源文档（引用为出处说明，未定位到具体章节）',
    );
  });

  it('chunk 失配且无语义/标题线索 → miss，并给出非阻塞反馈文案', () => {
    const editor = createEditor(headingDoc);
    const outcome = locateAnchorInEditor(
      editor,
      makeAnchor({
        chunk: '旧版本已被删除的块内容',
        hint: '这是一句在任何段落里都不存在的回答句。',
      }),
    );
    expect(outcome.status).toBe('miss');
    const feedback = buildAnchorLocateFeedback(outcome, false);
    expect(feedback.tone).toBe('warning');
    expect(feedback.text).toBe(
      '已打开来源文档，但未能定位到该引用片段，请以来源内容为准',
    );
  });

  it('精确命中与降级命中都反馈；版本失效时追加旧版本说明', () => {
    const sectionFeedback = buildAnchorLocateFeedback(
      { status: 'hit', precision: 'section', detail: '1.1 部门使命与职责边界' },
      true,
    );
    expect(sectionFeedback.text).toContain('该引用来自旧版本');
    expect(
      buildAnchorLocateFeedback({ status: 'hit', precision: 'chunk' }, false).text,
    ).toContain('未精确到原句');
  });
});
