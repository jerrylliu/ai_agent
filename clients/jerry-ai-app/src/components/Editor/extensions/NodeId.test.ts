/**
 * NodeId 扩展测试（plan 7.1 / 5.3：块级 nodeId 继承规则）
 *
 * 覆盖点：
 *   - setContent 加载存量文档（无 id）→ 全量补发 id（零成本迁移路径）；
 *   - 已有 nodeId 保留不漂移（重新加载/重新导入不换号）；
 *   - split（回车拆块）→ 前块保留原 id，后块生成新 id；
 *   - join（删除合并）→ 保留前块 id；
 *   - 块级副本插入（粘贴同 id 副本）→ 副本换新 id，全文档 id 唯一；
 *   - 纯文本输入 → 不触碰 nodeId；
 *   - image 跳过（定位走 imageIndex 通道）；
 *   - parseHTML 从 data-node-id 还原（HTML 粘贴路径）。
 */

import { describe, it, expect, afterEach } from 'vitest';
import { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { TableKit } from '@tiptap/extension-table';
import { NodeId } from './NodeId';
import { ImageNode } from './ImageNode';

/** 宽松节点形状（getJSON 输出，测试内断言用） */
type JsonNode = {
  type?: string;
  attrs?: Record<string, unknown>;
  content?: JsonNode[];
  text?: string;
};

const NODE_ID_RE = /^n[0-9a-f]{12}$/;

const editors: Editor[] = [];

/** 创建空编辑器（内容由各用例 setContent 注入，走真实加载事务） */
function createEditor(): Editor {
  const editor = new Editor({
    extensions: [StarterKit, TableKit, ImageNode, NodeId],
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
  });
  editors.push(editor);
  return editor;
}

afterEach(() => {
  while (editors.length) editors.pop()!.destroy();
});

describe('NodeId 扩展', () => {
  it('setContent 加载存量文档（无 id）：段落/标题等目标块全量补发 id', () => {
    const editor = createEditor();
    editor.commands.setContent({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '存量段落' }] },
        {
          type: 'heading',
          attrs: { level: 1 },
          content: [{ type: 'text', text: '标题' }],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: '条目一' }],
                },
              ],
            },
          ],
        },
      ],
    });
    const doc = editor.getJSON() as JsonNode;
    const [p, h, list] = doc.content ?? [];
    expect(p.attrs?.nodeId).toMatch(NODE_ID_RE);
    expect(h.attrs?.nodeId).toMatch(NODE_ID_RE);
    const item = list.content?.[0];
    expect(item?.attrs?.nodeId).toMatch(NODE_ID_RE);
    // 块级互不相同
    expect(p.attrs?.nodeId).not.toBe(h.attrs?.nodeId);
    // renderHTML 输出 data-node-id（保存→HTML→加载可还原）
    const pNodeId = p.attrs?.nodeId as string;
    expect(pNodeId).toMatch(NODE_ID_RE);
    expect(
      editor.view.dom.querySelector(`[data-node-id="${pNodeId}"]`),
    ).not.toBeNull();
  });

  it('已有 nodeId 的块保留不动（重新加载不漂移）', () => {
    const keep = 'nexisting00001';
    const editor = createEditor();
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { nodeId: keep },
          content: [{ type: 'text', text: '有 id 段落' }],
        },
      ],
    });
    const doc = editor.getJSON() as JsonNode;
    expect(doc.content?.[0].attrs?.nodeId).toBe(keep);
  });

  it('split（回车拆块）：前块保留原 id，后块生成新 id（不共用）', () => {
    const orig = 'norig00000001';
    const editor = createEditor();
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { nodeId: orig },
          content: [{ type: 'text', text: '前半段后半段' }],
        },
      ],
    });
    // 光标落在「前半段」之后（段落起于 pos 0，正文起于 pos 1）
    editor.commands.setTextSelection(1 + 3);
    editor.commands.splitBlock();

    const doc = editor.getJSON() as JsonNode;
    expect(doc.content).toHaveLength(2);
    const [first, second] = doc.content ?? [];
    expect(first.text ?? first.content?.[0].text).toBe('前半段');
    expect(second.content?.[0].text).toBe('后半段');
    expect(first.attrs?.nodeId).toBe(orig);
    expect(second.attrs?.nodeId).toMatch(NODE_ID_RE);
    expect(second.attrs?.nodeId).not.toBe(orig);
  });

  it('join（向前合并）：保留前块 id，被删块的 id 随块消失', () => {
    const firstId = 'nfirst0000001';
    const secondId = 'nsecond000001';
    const editor = createEditor();
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { nodeId: firstId },
          content: [{ type: 'text', text: '第一段' }],
        },
        {
          type: 'paragraph',
          attrs: { nodeId: secondId },
          content: [{ type: 'text', text: '第二段' }],
        },
      ],
    });
    // 光标移到第二段正文开头（第一段 nodeSize = 3 + 2 = 5）
    editor.commands.setTextSelection(5 + 1);
    editor.commands.joinBackward();

    const doc = editor.getJSON() as JsonNode;
    expect(doc.content).toHaveLength(1);
    const merged = doc.content?.[0];
    expect(merged?.content?.[0].text).toBe('第一段第二段');
    expect(merged?.attrs?.nodeId).toBe(firstId);
  });

  it('块级副本插入（同 nodeId 的粘贴副本）：首次出现的保留原 id，副本换新 id', () => {
    const orig = 'norig00000002';
    const editor = createEditor();
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { nodeId: orig },
          content: [{ type: 'text', text: '原文' }],
        },
      ],
    });
    // 在文末插入一份携带同 nodeId 的块副本（模拟粘贴复制块）
    const endPos = editor.state.doc.content.size;
    editor.commands.insertContentAt(endPos, {
      type: 'paragraph',
      attrs: { nodeId: orig },
      content: [{ type: 'text', text: '原文' }],
    });

    const doc = editor.getJSON() as JsonNode;
    expect(doc.content).toHaveLength(2);
    const [first, copied] = doc.content ?? [];
    expect(first.attrs?.nodeId).toBe(orig);
    expect(copied.attrs?.nodeId).toMatch(NODE_ID_RE);
    expect(copied.attrs?.nodeId).not.toBe(orig);
  });

  it('改过的副本粘贴到原块上方：原块保留 id，副本换新 id（旧文档消歧）', () => {
    const orig = 'norig00000004';
    const editor = createEditor();
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { nodeId: orig },
          content: [{ type: 'text', text: '原文' }],
        },
      ],
    });
    // 在原块上方插入内容已修改的同 nodeId 副本（"复制→修改→粘贴"流）：
    // 文档序首次出现的是副本，若按文档序裁决会让副本顶替原 id，已有引用
    // 的 nodeId 将解析到改过内容的副本上（错块高亮）——必须按旧文档内容消歧
    editor.commands.insertContentAt(0, {
      type: 'paragraph',
      attrs: { nodeId: orig },
      content: [{ type: 'text', text: '改过的副本' }],
    });

    const doc = editor.getJSON() as JsonNode;
    expect(doc.content).toHaveLength(2);
    const [copied, original] = doc.content ?? [];
    expect(copied?.content?.[0].text).toBe('改过的副本');
    // 原块（内容与旧文档一致）保留原 id，副本换新号
    expect(original?.attrs?.nodeId).toBe(orig);
    expect(copied?.attrs?.nodeId).toMatch(NODE_ID_RE);
    expect(copied?.attrs?.nodeId).not.toBe(orig);
  });

  it('加载含重复 nodeId 的存量数据：按文档序首次保留，其余换号（全文档唯一）', () => {
    const dup = 'ndup000000001';
    const editor = createEditor();
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { nodeId: dup },
          content: [{ type: 'text', text: 'A' }],
        },
        {
          type: 'paragraph',
          attrs: { nodeId: dup },
          content: [{ type: 'text', text: 'B' }],
        },
      ],
    });
    const doc = editor.getJSON() as JsonNode;
    const [a, b] = doc.content ?? [];
    expect(a.attrs?.nodeId).toBe(dup);
    expect(b.attrs?.nodeId).toMatch(NODE_ID_RE);
    expect(b.attrs?.nodeId).not.toBe(dup);
  });

  it('纯文本输入：不触碰 nodeId', () => {
    const orig = 'norig00000003';
    const editor = createEditor();
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { nodeId: orig },
          content: [{ type: 'text', text: 'abc' }],
        },
      ],
    });
    // 文末插入纯文本（pos 4 为段落内容末尾）
    editor.commands.insertContentAt(4, 'd');
    const doc = editor.getJSON() as JsonNode;
    expect(doc.content?.[0].content?.[0].text).toBe('abcd');
    expect(doc.content?.[0].attrs?.nodeId).toBe(orig);
  });

  it('image 节点跳过（不赋 nodeId，定位走 imageIndex 通道）', () => {
    const editor = createEditor();
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'image',
          attrs: { src: 'https://example.com/a.png', imageIndex: 0 },
        },
      ],
    });
    const doc = editor.getJSON() as JsonNode;
    const image = doc.content?.[0];
    expect(image?.type).toBe('image');
    expect(image?.attrs?.nodeId).toBeUndefined();
  });

  it('表格行：逐行赋 id，已有行 id 保留', () => {
    const keepRow = 'nrow000000001';
    const editor = createEditor();
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              attrs: { nodeId: keepRow },
              content: [
                {
                  type: 'tableCell',
                  content: [{ type: 'text', text: '月份' }],
                },
              ],
            },
            {
              type: 'tableRow',
              content: [
                {
                  type: 'tableCell',
                  content: [{ type: 'text', text: '1月' }],
                },
              ],
            },
          ],
        },
      ],
    });
    const doc = editor.getJSON() as JsonNode;
    const rows = doc.content?.[0].content ?? [];
    expect(rows[0].attrs?.nodeId).toBe(keepRow);
    expect(rows[1].attrs?.nodeId).toMatch(NODE_ID_RE);
    expect(rows[1].attrs?.nodeId).not.toBe(keepRow);
  });

  it('parseHTML 从 data-node-id 还原 nodeId（HTML 加载路径）', () => {
    const editor = createEditor();
    editor.commands.setContent(
      '<p data-node-id="nabcdef123456">HTML 段落</p>',
    );
    const doc = editor.getJSON() as JsonNode;
    expect(doc.content?.[0].attrs?.nodeId).toBe('nabcdef123456');
  });
});
