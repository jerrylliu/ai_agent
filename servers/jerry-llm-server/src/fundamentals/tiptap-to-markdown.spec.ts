/**
 * tiptap-to-markdown.spec.ts
 * Tiptap JSON → markdown 反序列化测试（docx 导出标题层级/目录修复回归）
 */

import { tiptapToMarkdown } from './tiptap-to-markdown';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const p = (text: string, marks?: any[]) => ({
  type: 'paragraph',
  content: [{ type: 'text', text, ...(marks ? { marks } : {}) }],
});

describe('tiptapToMarkdown', () => {
  it('标题层级 → # 标记（docx 导出目录有真实条目的前提）', () => {
    const md = tiptapToMarkdown({
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 1 },
          content: [{ type: 'text', text: '第一章' }],
        },
        p('正文'),
        {
          type: 'heading',
          attrs: { level: 3 },
          content: [{ type: 'text', text: '1.1 细则' }],
        },
      ],
    });
    expect(md).toContain('# 第一章');
    expect(md).toContain('### 1.1 细则');
  });

  it('marks：加粗/斜体/行内代码/链接', () => {
    const md = tiptapToMarkdown({
      type: 'doc',
      content: [
        p('A', [{ type: 'bold' }]),
        p('B', [{ type: 'italic' }]),
        p('C', [{ type: 'code' }]),
        p('D', [{ type: 'link', attrs: { href: 'http://x.com' } }]),
      ],
    });
    expect(md).toContain('**A**');
    expect(md).toContain('*B*');
    expect(md).toContain('`C`');
    expect(md).toContain('[D](http://x.com)');
  });

  it('嵌套列表：2 空格一层缩进，有序/无序标记正确', () => {
    const md = tiptapToMarkdown({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                p('甲'),
                {
                  type: 'bulletList',
                  content: [{ type: 'listItem', content: [p('甲一')] }],
                },
              ],
            },
            { type: 'listItem', content: [p('乙')] },
          ],
        },
        {
          type: 'orderedList',
          content: [{ type: 'listItem', content: [p('第一步')] }],
        },
      ],
    });
    expect(md).toContain('- 甲');
    expect(md).toContain('  - 甲一');
    expect(md).toContain('- 乙');
    expect(md).toContain('1. 第一步');
  });

  it('表格 → GFM 管道表格（表头 + 分隔行 + 单元格管道符转义）', () => {
    const md = tiptapToMarkdown({
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                { type: 'tableHeader', content: [p('甲方')] },
                { type: 'tableHeader', content: [p('乙方')] },
              ],
            },
            {
              type: 'tableRow',
              content: [
                { type: 'tableCell', content: [p('名称:恒远')] },
                { type: 'tableCell', content: [p('含|竖线')] },
              ],
            },
          ],
        },
      ],
    });
    expect(md).toContain('| 甲方 | 乙方 |');
    expect(md).toContain('| --- | --- |');
    expect(md).toContain('| 名称:恒远 | 含\\|竖线 |');
  });

  it('图片/代码块/引用/分割线', () => {
    const md = tiptapToMarkdown({
      type: 'doc',
      content: [
        { type: 'image', attrs: { src: 'http://t/a.png', alt: '架构图' } },
        {
          type: 'codeBlock',
          attrs: { language: 'js' },
          content: [{ type: 'text', text: 'const a = 1;' }],
        },
        { type: 'blockquote', content: [p('引用内容')] },
        { type: 'horizontalRule' },
      ],
    });
    expect(md).toContain('![架构图](http://t/a.png)');
    expect(md).toContain('```js\nconst a = 1;\n```');
    expect(md).toContain('> 引用内容');
    expect(md).toContain('---');
  });

  it('空内容返回 null（调用方回退 contentText）', () => {
    expect(tiptapToMarkdown({ type: 'doc', content: [] })).toBeNull();
    expect(tiptapToMarkdown({ type: 'doc', content: [p('   ')] })).toBeNull();
  });
});
