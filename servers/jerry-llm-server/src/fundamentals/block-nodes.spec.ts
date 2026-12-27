/**
 * 块级 nodeId 工具测试（plan 5.3 blockId 持久化）
 */
import {
  assignNodeIds,
  extractBlockNodes,
  generateNodeId,
  NODE_ID_ATTR_TYPES,
} from './block-nodes';

/** 宽松节点形状（与 block-nodes.ts 的 TiptapNode 同构，测试专用） */

type TestNode = Record<string, any>;

describe('generateNodeId', () => {
  it('格式为 n + 12 位 hex，且全局唯一', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const id = generateNodeId();
      expect(id).toMatch(/^n[0-9a-f]{12}$/);
      ids.add(id);
    }
    expect(ids.size).toBe(100);
  });
});

describe('assignNodeIds', () => {
  it('顶层段落/标题/引用/代码块逐个赋 id', () => {
    const doc: TestNode = {
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: {},
          content: [{ type: 'text', text: '标题' }],
        },
        {
          type: 'paragraph',
          attrs: {},
          content: [{ type: 'text', text: '正文' }],
        },
        { type: 'blockquote', attrs: {}, content: [{ type: 'paragraph' }] },
        {
          type: 'codeBlock',
          attrs: {},
          content: [{ type: 'text', text: 'code' }],
        },
      ],
    };
    assignNodeIds(doc);
    for (const node of doc.content) {
      expect(node.attrs.nodeId).toMatch(/^n[0-9a-f]{12}$/);
    }
  });

  it('list 内 listItem / table 内 tableRow 逐项赋 id', () => {
    const doc: TestNode = {
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', attrs: {} },
            { type: 'listItem', attrs: {} },
          ],
        },
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              attrs: {},
              content: [
                { type: 'tableCell', content: [{ type: 'text', text: 'A' }] },
              ],
            },
            {
              type: 'tableRow',
              attrs: {},
              content: [
                { type: 'tableCell', content: [{ type: 'text', text: 'B' }] },
              ],
            },
          ],
        },
      ],
    };
    assignNodeIds(doc);
    for (const item of doc.content[0].content) {
      expect(item.attrs.nodeId).toMatch(/^n[0-9a-f]{12}$/);
    }
    for (const row of doc.content[1].content) {
      expect(row.attrs.nodeId).toMatch(/^n[0-9a-f]{12}$/);
    }
  });

  it('image 跳过；已有 nodeId 的节点保留不动', () => {
    const keep = 'nexisting12345';
    const doc: TestNode = {
      type: 'doc',
      content: [
        {
          type: 'image',
          attrs: { src: 'http://x/1.png', imageIndex: 0 },
        },
        { type: 'paragraph', attrs: { nodeId: keep } },
      ],
    };
    assignNodeIds(doc);
    // image 无 nodeId（定位走 imageIndex 通道）
    expect(doc.content[0].attrs.nodeId).toBeUndefined();
    // 已有 id 不覆盖（编辑器事务层生成的 id 不被重新导入漂移）
    expect(doc.content[1].attrs.nodeId).toBe(keep);
  });

  it('非 doc 形状输入安全返回', () => {
    expect(() => assignNodeIds(null)).not.toThrow();
    expect(() => assignNodeIds({ type: 'doc' })).not.toThrow();
    expect(() => assignNodeIds('str')).not.toThrow();
  });
});

describe('extractBlockNodes', () => {
  it('块列表：tableRow 文本 = 行内格逗号连接；listItem 各自成块', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              attrs: { nodeId: 'nrow00000001' },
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
              attrs: { nodeId: 'nrow00000002' },
              content: [
                { type: 'tableCell', content: [{ type: 'text', text: '1月' }] },
              ],
            },
          ],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              attrs: { nodeId: 'nitem0000001' },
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
    };
    const blocks = extractBlockNodes(doc);
    expect(blocks).toEqual([
      { nodeId: 'nrow00000001', text: '月份,销售额', kind: 'table-row' },
      { nodeId: 'nrow00000002', text: '1月', kind: 'table-row' },
      { nodeId: 'nitem0000001', text: '条目一' },
    ]);
  });

  it('表格行含逗号/引号时按 CSV 转义序列化（与 contentText 行文本逐字同源）', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              attrs: { nodeId: 'nrow00000003' },
              content: [
                {
                  type: 'tableCell',
                  content: [{ type: 'text', text: '7月10日,联动' }],
                },
                {
                  type: 'tableCell',
                  content: [{ type: 'text', text: '他说"你好"' }],
                },
              ],
            },
          ],
        },
      ],
    };
    const blocks = extractBlockNodes(doc);
    expect(blocks).toEqual([
      {
        nodeId: 'nrow00000003',
        text: '"7月10日,联动","他说""你好"""',
        kind: 'table-row',
      },
    ]);
  });

  it('无 nodeId 的块不出现（存量块不参与 nodeId 匹配）；image 跳过', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: {} },
        { type: 'image', attrs: { nodeId: 'nimg00000001' } },
        {
          type: 'paragraph',
          attrs: { nodeId: 'npara0000001' },
          content: [{ type: 'text', text: '有 id 的段落' }],
        },
      ],
    };
    const blocks = extractBlockNodes(doc);
    expect(blocks).toEqual([{ nodeId: 'npara0000001', text: '有 id 的段落' }]);
  });

  it('非法输入返回空数组', () => {
    expect(extractBlockNodes(null)).toEqual([]);
    expect(extractBlockNodes('str')).toEqual([]);
  });

  it('NODE_ID_ATTR_TYPES 与前端 NodeId 扩展的名单一致（前端硬编码同名清单，此处防漂移哨兵）', () => {
    expect(NODE_ID_ATTR_TYPES).toContain('paragraph');
    expect(NODE_ID_ATTR_TYPES).toContain('tableRow');
    expect(NODE_ID_ATTR_TYPES).toContain('listItem');
  });
});
