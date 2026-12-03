/**
 * html-to-tiptap.spec.ts
 * Word mammoth HTML → Tiptap 直转测试（方案三第一步：编辑器结构还原回归）
 */

import { htmlToTiptapJson, parseHtmlTable } from './html-to-tiptap';
import { markdownToTiptapJson } from './markdown-to-tiptap';
import type { ImageAsset } from './image-extractor';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const doc = (t: unknown) => (t as any) ?? { content: [] };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const types = (t: unknown) => doc(t).content.map((n: any) => n.type);

function makeAsset(index: number, originalPath: string): ImageAsset {
  return {
    buffer: Buffer.from(`fake-${index}`),
    sourceIndex: index,
    caption: `图注${index}`,
    page: null,
    section: null,
    surroundingText: '',
    originalPath,
    sourceType: 'embedded' as const,
  };
}

const fakeSaver = (buffer: Buffer, ext: string, seq: number) =>
  `http://test/files/img_${seq}.${ext}`;

const ctx = (images: ImageAsset[]) => ({ images, saveAsset: fakeSaver });

describe('htmlToTiptapJson（Word mammoth HTML 直转）', () => {
  it('标题/段落/加粗/斜体/行内代码/链接 → 对应节点与 marks', () => {
    const html = [
      '<h1>合同标题</h1>',
      '<h2>第一条</h2>',
      '<p>这是 <strong>加粗</strong> 与 <em>斜体</em> 与 <code>代码</code> 与 <a href="http://x.com">链接</a></p>',
    ].join('');
    const d = doc(htmlToTiptapJson(html, ctx([])));
    expect(types(d)).toEqual(['heading', 'heading', 'paragraph']);
    expect(d.content[0].attrs.level).toBe(1);
    expect(d.content[1].attrs.level).toBe(2);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const marks: any[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    d.content[2].content.forEach((t: any) =>
      t.marks?.forEach((mk: any) => marks.push(mk.type)),
    );
    expect(marks).toEqual(['bold', 'italic', 'code', 'link']);
    // h5/h6 截断为 4（编辑器仅配 1~4 级）
    const d2 = doc(htmlToTiptapJson('<h5>五级</h5>', ctx([])));
    expect(d2.content[0].attrs.level).toBe(4);
  });

  it('合同表格：td/tr → table/tableRow/tableCell（用户截图事故回归）', () => {
    const html =
      '<table><tr><td>甲方</td><td>乙方</td></tr>' +
      '<tr><td>名称:恒远数智科技有限公司</td><td>名称:智汇云技术服务有限公司</td></tr></table>';
    const d = doc(htmlToTiptapJson(html, ctx([])));
    expect(types(d)).toEqual(['table']);
    const table = d.content[0];
    expect(table.content).toHaveLength(2);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(table.content[0].content.map((c: any) => c.type)).toEqual([
      'tableCell',
      'tableCell',
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(table.content[1].content[0].content[0].content[0].text).toBe(
      '名称:恒远数智科技有限公司',
    );
  });

  it('th 表头 → tableHeader；colspan/rowspan 进 attrs', () => {
    const html =
      '<table><tr><th>时间</th><th>事件</th></tr>' +
      '<tr><td colspan="2">整行合并</td></tr></table>';
    const d = doc(htmlToTiptapJson(html, ctx([])));
    const table = d.content[0];
    expect(table.content[0].content[0].type).toBe('tableHeader');
    expect(table.content[1].content[0].attrs).toEqual({ colspan: 2 });
  });

  it('列表：ul/ol → bulletList/orderedList；li 内裸文本包段落', () => {
    const html =
      '<ul><li>条款一</li><li>条款二</li></ul><ol><li>第一步</li></ol>';
    const d = doc(htmlToTiptapJson(html, ctx([])));
    expect(types(d)).toEqual(['bulletList', 'orderedList']);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[0].content[0].content[0].content[0].text).toBe('条款一');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[1].content[0].content[0].content[0].text).toBe('第一步');
  });

  it('pre>code → codeBlock（保留换行与语言）；img data-asset-index → 落盘 URL', () => {
    const html =
      '<pre><code class="language-js">const a = 1;\nconsole.log(a);</code></pre>' +
      '<p>看图</p><img data-asset-index="0">';
    const d = doc(
      htmlToTiptapJson(html, ctx([makeAsset(0, 'word_img_0.png')])),
    );
    expect(types(d)).toEqual(['codeBlock', 'paragraph', 'image']);
    expect(d.content[0].attrs.language).toBe('js');
    expect(d.content[0].content[0].text).toBe('const a = 1;\nconsole.log(a);');
    expect(d.content[2].attrs.src).toBe('http://test/files/img_1.png');
    expect(d.content[2].attrs.alt).toBe('图注0');
  });

  it('data-asset-index 越界时跳过该图（不崩不裂）；空 HTML 返回 null', () => {
    const d = doc(
      htmlToTiptapJson('<p>正文</p><img data-asset-index="9">', ctx([])),
    );
    expect(types(d)).toEqual(['paragraph']);
    expect(htmlToTiptapJson('', ctx([]))).toBeNull();
    expect(htmlToTiptapJson('<div>   </div>', ctx([]))).toBeNull();
  });
});

describe('parseHtmlTable（MinerU 内嵌 HTML 表格片段）', () => {
  it('合并单元格 rowspan 进 attrs', () => {
    const node = parseHtmlTable(
      '<table><tr><td rowspan="2">跨行</td><td>A</td></tr><tr><td>B</td></tr></table>',
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((node as any).content[0].content[0].attrs).toEqual({ rowspan: 2 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((node as any).content).toHaveLength(2);
  });

  it('非表格输入返回 null', () => {
    expect(parseHtmlTable('<p>不是表格</p>')).toBeNull();
    expect(parseHtmlTable('纯文本')).toBeNull();
  });
});

describe('markdown-to-tiptap 集成：MinerU 内嵌 <table> HTML 块', () => {
  it('HTML 表格块从 markdown 文本中被识别并转为 table 节点（不再当普通文字）', () => {
    const md = [
      '# 时间表',
      '',
      '<table><tr><td>时间</td><td>事件</td></tr>',
      '<tr><td>6月26日</td><td>新赛季上线</td></tr></table>',
      '',
      '表格之后的段落',
    ].join('\n');
    const d = doc(markdownToTiptapJson(md));
    expect(types(d)).toEqual(['heading', 'table', 'paragraph']);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(d.content[1].content[1].content[1].content[0].content[0].text).toBe(
      '新赛季上线',
    );
  });
});
