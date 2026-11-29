/**
 * pdf-outline.spec.ts —— PDF 书签大纲单元测试
 *
 * 策略：
 *   - document-parser mock 掉（阻断 mammoth/xlsx 重链路），getPdfjs 可控
 *   - locateHeadingPages 用假的 pdfjs getDocument 流程验证单调游标定位
 *   - addOutline 用真实 pdf-lib 构建两页 PDF，读回 catalog 验证
 *     /Outlines 树结构（First/Last/Count/Prev/Next/Parent/Title/Dest）
 */

jest.mock('./logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

// mock document-parser：getPdfjs 可控（pdfjs 在 jest CJS 环境无法加载 ESM legacy 构建）；
// cMap/standardFont 常量给假值——用于断言 pdf-outline 把它们原样传进 getDocument
jest.mock('./document-parser', () => ({
  getPdfjs: jest.fn(),
  PDFJS_CMAP_URL: 'fake-cmaps/',
  PDFJS_STANDARD_FONT_URL: 'fake-standard-fonts/',
}));

import {
  PDFDocument,
  PDFName,
  PDFDict,
  PDFHexString,
  PDFRef,
  PDFArray,
  StandardFonts,
} from 'pdf-lib';
import {
  collectHeadings,
  locateHeadingPages,
  addOutline,
  addPdfOutline,
} from './pdf-outline';
import { getPdfjs } from './document-parser';

/** 在已加载文档的间接对象表里反查某个 dict 的 ref（测试辅助） */
function refOf(doc: PDFDocument, dict: PDFDict): PDFRef {
  const found = doc.context
    .enumerateIndirectObjects()
    .find(([, obj]) => obj === dict);
  if (!found) throw new Error('ref not found');
  return found[0];
}

// ==================== collectHeadings ====================
describe('collectHeadings', () => {
  it('收集 H1~H4 并剥离行内标记', () => {
    const headings = collectHeadings(
      '# 总览\n\n## **加粗标题**\n\n### `code 标题`\n\n#### *斜体标题*',
    );
    expect(headings).toEqual([
      { level: 1, text: '总览' },
      { level: 2, text: '加粗标题' },
      { level: 3, text: 'code 标题' },
      { level: 4, text: '斜体标题' },
    ]);
  });

  it('代码块内的 # 行不视为标题', () => {
    const headings = collectHeadings(
      '# 真标题\n\n```bash\n# 这是注释不是标题\n```\n\n正文',
    );
    expect(headings).toEqual([{ level: 1, text: '真标题' }]);
  });

  it('层级跳跃收敛：# 后直接 ### 时 ### 降为 2 级', () => {
    const headings = collectHeadings('# 一\n\n### 跳级子标题');
    expect(headings).toEqual([
      { level: 1, text: '一' },
      { level: 2, text: '跳级子标题' },
    ]);
  });

  it('无标题 / 纯代码块返回空数组', () => {
    expect(collectHeadings('只有正文')).toEqual([]);
    expect(collectHeadings('```\n# 不是标题\n```')).toEqual([]);
  });
});

// ==================== locateHeadingPages ====================
describe('locateHeadingPages', () => {
  /** 构建带 destroy 的假 pdfjs getDocument 流程（fake 数据为同步返回，用普通对象 + Promise 包装） */
  const makePdfjs = (pageTexts: string[]): void => {
    const fakeDoc = {
      numPages: pageTexts.length,

      getPage: async (p: number) => ({
        getTextContent: async () => ({
          items: [{ str: pageTexts[p - 1] }],
        }),

        cleanup: async () => undefined,
      }),

      destroy: async () => undefined,
    };
    // 记录 getDocument 收到的参数（供 cMap 参数断言）
    const recorder = getPdfjs as jest.Mock & { __lastDocArgs?: unknown };
    (getPdfjs as jest.Mock).mockResolvedValue({
      getDocument: (args: unknown) => {
        recorder.__lastDocArgs = args;
        return {
          promise: Promise.resolve(fakeDoc),

          destroy: async () => undefined,
        };
      },
    });
  };

  beforeEach(() => {
    (getPdfjs as jest.Mock).mockReset();
  });

  it('单调游标定位：不同标题命中不同页，从当前页继续向后搜', async () => {
    makePdfjs(['目录页', '第一章内容第二章预告', '第二章内容', '第三章内容']);
    const pages = await locateHeadingPages(Buffer.from('pdf'), [
      { level: 1, text: '第一章' },
      { level: 2, text: '第二章' },
      { level: 1, text: '第三章' },
    ]);
    expect(pages).toEqual([1, 1, 3]);
  });

  it('同名标题：第二次命中不回退到第一次的页', async () => {
    makePdfjs(['总结 p0', '正文', '总结 p2']);
    const pages = await locateHeadingPages(Buffer.from('pdf'), [
      { level: 1, text: '总结' },
      { level: 1, text: '总结' },
    ]);
    expect(pages).toEqual([0, 2]);
  });

  it('未命中的标题返回 null，后续标题仍继续定位', async () => {
    makePdfjs(['只有甲', '只有丙']);
    const pages = await locateHeadingPages(Buffer.from('pdf'), [
      { level: 1, text: '甲' },
      { level: 1, text: '乙' },
      { level: 1, text: '丙' },
    ]);
    expect(pages).toEqual([0, null, 1]);
  });

  it('反面：同页重复的同名标题，第二个推进到下一页继续搜（找不到则为 null）', async () => {
    // 两个"总结"都在第 1 页出现，第 2 页没有 → 第二个不能重复命中第 1 页
    makePdfjs(['总结 甲 总结', '无标题页']);
    const pages = await locateHeadingPages(Buffer.from('pdf'), [
      { level: 1, text: '总结' },
      { level: 1, text: '总结' },
    ]);
    expect(pages).toEqual([0, null]);
  });

  it('getDocument 收到 cMap/standardFont 资源路径（中文 CID 字体提取必需）', async () => {
    makePdfjs(['内容']);
    await locateHeadingPages(Buffer.from('pdf'), [{ level: 1, text: '内容' }]);
    const args = (
      getPdfjs as unknown as { __lastDocArgs?: Record<string, unknown> }
    ).__lastDocArgs as Record<string, string | boolean>;
    // 断言 mock 常量被原样透传（证明中文 CID 字体解码资源已接线）
    expect(args.cMapUrl).toBe('fake-cmaps/');
    expect(args.cMapPacked).toBe(true);
    expect(args.standardFontDataUrl).toBe('fake-standard-fonts/');
    expect(args.disableWorker).toBe(true);
  });

  it('空标题列表直接返回空数组（不触发 pdfjs）', async () => {
    const pages = await locateHeadingPages(Buffer.from('pdf'), []);
    expect(pages).toEqual([]);
    expect(getPdfjs).not.toHaveBeenCalled();
  });
});

// ==================== addOutline（真实 pdf-lib） ====================
describe('addOutline', () => {
  /** 构建带文本的两页 PDF（供 Dest 引用真实页对象） */
  const buildTwoPagePdf = async (): Promise<Buffer> => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage().drawText('page one', { x: 50, y: 700, size: 24, font });
    doc.addPage().drawText('page two', { x: 50, y: 700, size: 24, font });
    return Buffer.from(await doc.save());
  };

  it('写入 /Outlines 树：PageMode=UseOutlines，Title/Dest/Count 正确', async () => {
    const pdf = await buildTwoPagePdf();
    const out = await addOutline(pdf, [
      { level: 1, text: '第一章', page: 0 },
      { level: 1, text: '第二章', page: 1 },
    ]);

    const read = await PDFDocument.load(out);
    expect(read.catalog.get(PDFName.of('PageMode'))?.toString()).toBe(
      '/UseOutlines',
    );
    const outlines = read.catalog.lookup(PDFName.of('Outlines')) as PDFDict;
    expect(outlines).toBeDefined();
    // 顶层 2 项全展开 Count=2
    expect(outlines.get(PDFName.of('Count'))?.toString()).toBe('2');
    const first = outlines.lookup(PDFName.of('First'), PDFDict);
    expect((first.get(PDFName.of('Title')) as PDFHexString).decodeText()).toBe(
      '第一章',
    );
    // Prev/Next 双向链：first.Next === last 的 ref，last.Prev === first 的 ref
    const second = outlines.lookup(PDFName.of('Last'), PDFDict);
    expect(first.get(PDFName.of('Next'))).toBe(refOf(read, second));
    expect(second.get(PDFName.of('Prev'))).toBe(refOf(read, first));
    // Dest 指向正确页：第一章 Dest 页对象 = PDF 第 1 页，第二章 = 第 2 页
    const dest1 = first.lookup(PDFName.of('Dest'), PDFArray);
    expect(dest1.get(0)).toBe(read.getPages()[0].ref);
    const dest2 = second.lookup(PDFName.of('Dest'), PDFArray);
    expect(dest2.get(0)).toBe(read.getPages()[1].ref);
  });

  it('层级嵌套：子书签挂在父节点下，父 Count 含后代', async () => {
    const pdf = await buildTwoPagePdf();
    const out = await addOutline(pdf, [
      { level: 1, text: '第一章', page: 0 },
      { level: 2, text: '1.1 小节', page: 1 },
      { level: 1, text: '第二章', page: 1 },
    ]);

    const read = await PDFDocument.load(out);
    const outlines = read.catalog.lookup(PDFName.of('Outlines')) as PDFDict;
    // 顶层 2 项 + 1 个子项，全展开 Count=3
    expect(outlines.get(PDFName.of('Count'))?.toString()).toBe('3');
    const ch1 = outlines.lookup(PDFName.of('First'), PDFDict);
    expect(ch1.get(PDFName.of('Count'))?.toString()).toBe('1');
    const child = ch1.lookup(PDFName.of('First'), PDFDict);
    expect((child.get(PDFName.of('Title')) as PDFHexString).decodeText()).toBe(
      '1.1 小节',
    );
    // 子节点的 Parent 指向父节点的 ref
    expect(child.get(PDFName.of('Parent'))).toBe(refOf(read, ch1));
    // Dest 指向第 2 页（1.1 小节 page=1，0-based）
    const dest = child.lookup(PDFName.of('Dest'), PDFArray);
    expect(dest.get(0)).toBe(read.getPages()[1].ref);
  });

  it('页码越界时钳到最后一页（不产生悬空 Dest）', async () => {
    const pdf = await buildTwoPagePdf();
    const out = await addOutline(pdf, [{ level: 1, text: '尾部', page: 999 }]);
    const read = await PDFDocument.load(out);
    const outlines = read.catalog.lookup(PDFName.of('Outlines')) as PDFDict;
    const item = outlines.lookup(PDFName.of('First'), PDFDict);
    // 页码 999 被钳到最后一页（page 1，0-based）
    const dest = item.lookup(PDFName.of('Dest'), PDFArray);
    expect(dest.get(0)).toBe(read.getPages()[1].ref);
    expect((item.get(PDFName.of('Title')) as PDFHexString).decodeText()).toBe(
      '尾部',
    );
  });

  it('反面：标题含 emoji 与 PDF 特殊字符时 UTF-16 往返无损', async () => {
    const pdf = await buildTwoPagePdf();
    const title = '第一章 🔥 "&<>sum';
    const out = await addOutline(pdf, [{ level: 1, text: title, page: 0 }]);
    const read = await PDFDocument.load(out);
    const item = (
      read.catalog.lookup(PDFName.of('Outlines')) as PDFDict
    ).lookup(PDFName.of('First'), PDFDict);
    expect((item.get(PDFName.of('Title')) as PDFHexString).decodeText()).toBe(
      title,
    );
  });

  it('反面：超长标题（10000 字符）被截断到 200 字符', async () => {
    const pdf = await buildTwoPagePdf();
    const out = await addOutline(pdf, [
      { level: 1, text: '长'.repeat(10000), page: 0 },
    ]);
    const read = await PDFDocument.load(out);
    const item = (
      read.catalog.lookup(PDFName.of('Outlines')) as PDFDict
    ).lookup(PDFName.of('First'), PDFDict);
    const decoded = (
      item.get(PDFName.of('Title')) as PDFHexString
    ).decodeText();
    expect([...decoded]).toHaveLength(200);
  });
});

// ==================== addPdfOutline 编排 ====================
describe('addPdfOutline', () => {
  beforeEach(() => {
    (getPdfjs as jest.Mock).mockReset();
  });

  it('无标题的 markdown 直接返回原 buffer（不触发 pdfjs）', async () => {
    const pdf = Buffer.from('raw');
    const out = await addPdfOutline(pdf, '没有标题的正文');
    expect(out).toBe(pdf);
    expect(getPdfjs).not.toHaveBeenCalled();
  });

  it('全部标题未定位时跳过大纲写入并返回原 buffer', async () => {
    const fakeDoc = {
      numPages: 1,

      getPage: async () => ({
        getTextContent: async () => ({ items: [{ str: '别的文字' }] }),

        cleanup: async () => undefined,
      }),

      destroy: async () => undefined,
    };
    (getPdfjs as jest.Mock).mockResolvedValue({
      getDocument: () => ({
        promise: Promise.resolve(fakeDoc),

        destroy: async () => undefined,
      }),
    });
    const pdf = Buffer.from('raw');
    const out = await addPdfOutline(pdf, '# 找不到的标题');
    expect(out).toBe(pdf);
  });

  it('定位失败（getPdfjs 抛错）时降级返回原 buffer 且不抛出', async () => {
    (getPdfjs as jest.Mock).mockRejectedValue(new Error('pdfjs unavailable'));
    const pdf = Buffer.from('raw');
    const out = await addPdfOutline(pdf, '# 标题');
    expect(out).toBe(pdf);
  });
});
