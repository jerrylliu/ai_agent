/**
 * document-generator.spec.ts
 *
 * 覆盖 generate_document 工具新增 md 输出后的核心工具函数：
 *   - markdownToMd：原样输出 + 自动补 H1 标题
 *   - getDocumentMimeType：md → text/markdown
 *   - ensureExtension：md 扩展名补全 / 替换
 *
 * 显式 mock 重依赖（puppeteer / config / logger），避免单测拉起浏览器。
 */

jest.mock('./logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('./config', () => ({
  config: { document: { pdfFormat: 'A4' }, serverBaseUrl: 'http://localhost:3000' },
  runtimePaths: { uploads: 'test-uploads' },
}));

// 阻断 puppeteer 真实加载（document-generator 顶层 import 了 getBrowser）
jest.mock('./tools/multimodal-output', () => ({
  getBrowser: jest.fn(),
}));

// marked 是 ESM-only 包，jest 默认不转换 node_modules → 必须 mock
jest.mock('marked', () => ({
  marked: { parse: (s: string) => s },
}));

// mermaid 渲染需要真实 Chrome：单测里 mock，只验证调用与降级分支
jest.mock('./mermaid-render', () => ({
  renderMermaidToPng: jest.fn(),
  replaceMermaidFencesWithImages: jest.fn(async (md: string) => md),
}));

// docx 在测试环境也无需真实加载
jest.mock('docx', () => ({
  Document: class {},
  Packer: { toBuffer: () => Promise.resolve(Buffer.from('')) },
  Paragraph: class {},
  TextRun: class {},
  HeadingLevel: {
    TITLE: 0,
    HEADING_1: 1,
    HEADING_2: 2,
    HEADING_3: 3,
    HEADING_4: 4,
  },
  AlignmentType: { CENTER: 'center', START: 'start' },
  LevelFormat: { DECIMAL: 'decimal' },
  Table: class {},
  TableRow: class {},
  TableCell: class {},
  WidthType: { PERCENTAGE: 'pct' },
  ImageRun: class {},
  ExternalHyperlink: class {},
  Footer: class {},
  PageNumber: { CURRENT: 'CURRENT', TOTAL_PAGES: 'TOTAL_PAGES' },
  // 静态链接目录用（2026-11-29 WPS/手机兼容改造后 TableOfContents 已弃用）
  Bookmark: class {
    constructor(public options: { id: string; children: unknown[] }) {}
  },
  InternalHyperlink: class {
    constructor(public options: { anchor: string; children: unknown[] }) {}
  },
}));

// exceljs：styleXlsx 管线用（load/eachSheet/writeBuffer 全 mock，捕获调用断言）
jest.mock('exceljs', () => {
  const writeBuffer = jest.fn(() =>
    Promise.resolve(Buffer.from('styled-by-exceljs')),
  );
  const load = jest.fn(() => Promise.resolve(undefined));
  const eachSheet = jest.fn();
  const Workbook = jest.fn().mockImplementation(() => ({
    xlsx: { load, writeBuffer },
    eachSheet,
    // styleXlsx 会写 calcProperties.fullCalcOnLoad（fullCalcOnLoad 强制重算）
    calcProperties: {},
  }));
  return { __esModule: true, default: { Workbook }, Workbook };
});

// pdf-lib：PDF 元数据后处理用（save 必须挂在 load 返回的实例上，与真实 API 对齐）
jest.mock('pdf-lib', () => ({
  PDFDocument: {
    load: jest.fn(() =>
      Promise.resolve({
        setTitle: jest.fn(),
        setCreator: jest.fn(),
        setProducer: jest.fn(),
        setCreationDate: jest.fn(),
        save: jest.fn(() => Promise.resolve(new Uint8Array([1, 2, 3]))),
      }),
    ),
  },
}));

// document-parser 依赖 mammoth / xlsx / image-extractor 重链路，mock 掉；
// SHEET_HEADING_RE 必须给真实正则，markdownToXlsx 的测试依赖它
jest.mock('./document-parser', () => ({
  SHEET_HEADING_RE: /^#{0,4}\s*Sheet\s*[:：]\s*(.+)$/,
  sheetTextToXlsx: jest.fn(),
}));

import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import ExcelJS from 'exceljs';
import {
  markdownToMd,
  markdownToDocx,
  markdownToXlsx,
  markdownToHtml,
  markdownToPdf,
  getDocumentMimeType,
  ensureExtension,
  parseMarkdownTable,
  estimateTableColumnWidths,
  getImageDimensions,
  computeListLevel,
  resolveSelfFilesUrl,
} from './document-generator';
import { getBrowser } from './tools/multimodal-output';
import { sheetTextToXlsx } from './document-parser';
import { renderMermaidToPng } from './mermaid-render';

// ==================== 反面测试：极端输入（SSRF / 脏数据 / 误判） ====================
describe('反面测试：极端输入不崩溃、不越权', () => {
  it('SSRF：私网/环回/元数据地址的图片 URL 必须被拒绝拉取（fetch 不得发起）', async () => {
    // 用真实的 markdownToDocx + 监听全局 fetch：私网 URL 不应产生任何网络请求
    // 注意：localhost:3000 是自产 /files/ URL（resolveSelfFilesUrl 直读磁盘，
    // 不发请求）；这里的 6379 等端口不在白名单路径内，仍必须被拦截
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const mdWithSsrf = [
      '![cloud-meta](http://169.254.169.254/latest/meta-data/)',
      '![redis](http://localhost:6379/)',
      '![intranet](http://192.168.1.1/admin)',
      '![loopback](http://127.0.0.1:8080/actuator)',
      '![ipv6](http://[::1]/)',
    ].join('\n');
    const buf = await markdownToDocx(mdWithSsrf, { title: 'SSRF 测试' });
    // 图片全部降级为文本段落，流程不抛错（Packer 为 mock，不校验产物长度）
    expect(buf).toBeInstanceOf(Buffer);
    // 关键断言：一次网络请求都不该发出
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  describe('resolveSelfFilesUrl：自产 /files/ URL 直读磁盘（PDF 图片预览修复）', () => {
    it('自产 URL（origin 匹配 + /files/ 平面文件名）→ uploads 目录下的磁盘路径', () => {
      expect(resolveSelfFilesUrl('http://localhost:3000/files/doc_img_1_vrk046.jpg')).toBe(
        path.join('test-uploads', 'doc_img_1_vrk046.jpg'),
      );
    });

    it('外部 origin → null（走通用 fetch + SSRF 防护路径）', () => {
      expect(resolveSelfFilesUrl('http://evil.com/files/a.jpg')).toBeNull();
      expect(resolveSelfFilesUrl('http://localhost:9999/files/a.jpg')).toBeNull();
    });

    it('非 /files/ 路径 → null', () => {
      expect(resolveSelfFilesUrl('http://localhost:3000/admin/secret')).toBeNull();
      expect(resolveSelfFilesUrl('http://localhost:3000/files')).toBeNull();
    });

    it('路径穿越、子目录与编码穿越 → null（URL 规范化 / 平面匹配 / 字符白名单三保险）', () => {
      // new URL 会把 /files/../a.jpg 规范化为 /a.jpg（不再是 /files/ 前缀）
      expect(resolveSelfFilesUrl('http://localhost:3000/files/../config.json')).toBeNull();
      // %2e%2e 同样被 URL 规范化消化；带 % 的非法文件名被白名单拒绝
      expect(resolveSelfFilesUrl('http://localhost:3000/files/%2e%2e/a.jpg')).toBeNull();
      expect(resolveSelfFilesUrl('http://localhost:3000/files/a%20b.jpg')).toBeNull();
      // 反斜杠被 URL 规范化为 /，形成子路径 /files/sub/a.jpg —— 静态服务
      // 没有子目录布局，平面匹配必须拒绝（否则 basename 截尾会"猜"出文件）
      expect(resolveSelfFilesUrl('http://localhost:3000/files/sub\\a.jpg')).toBeNull();
      expect(resolveSelfFilesUrl('http://localhost:3000/files/sub/a.jpg')).toBeNull();
    });

    it('非法 URL / 空串 → null 不抛错', () => {
      expect(resolveSelfFilesUrl('not-a-url')).toBeNull();
      expect(resolveSelfFilesUrl('')).toBeNull();
    });
  });

  it('表格分隔行含单短横线单元格时被正确识别为分隔行（不产生垃圾数据行）', () => {
    const rows = parseMarkdownTable(['| a | b |', '| - | - |', '| 1 | 2 |']);
    expect(rows).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('畸形二进制（截断 PNG / 全零 BMP）不崩溃且返回兜底尺寸', () => {
    // 截断 PNG：只有签名头，不足 24 字节
    const truncatedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    expect(getImageDimensions(truncatedPng, 'png')).toEqual({
      width: 480,
      height: 320,
    });
    // 全零 BMP：宽高读到 0，应走兜底而非产出 0 尺寸
    const zeroBmp = Buffer.alloc(40);
    zeroBmp[0] = 0x42;
    zeroBmp[1] = 0x4d;
    expect(getImageDimensions(zeroBmp, 'bmp')).toEqual({
      width: 480,
      height: 320,
    });
  });
});

describe('markdownToMd', () => {
  it('内容已包含 H1 时不重复补标题', () => {
    const buf = markdownToMd('# 已存在标题\n\n正文', { title: '不应被使用' });
    expect(buf).toBeInstanceOf(Buffer);
    expect(buf.toString('utf-8')).toBe('# 已存在标题\n\n正文');
  });

  it('内容未含 H1 且提供 title 时，自动补一行 H1', () => {
    const buf = markdownToMd('正文段落', { title: '我的报告' });
    expect(buf.toString('utf-8')).toBe('# 我的报告\n\n正文段落');
  });

  it('未提供 title 时，原样输出', () => {
    const buf = markdownToMd('随便写点什么');
    expect(buf.toString('utf-8')).toBe('随便写点什么');
  });

  it('输出为 UTF-8 字节且不含 BOM（首字节非 0xEF）', () => {
    const buf = markdownToMd('# 中文标题\n\n内容含中文', { title: 't' });
    expect(buf[0]).not.toBe(0xef);
    // 中文应能完整还原
    expect(buf.toString('utf-8')).toContain('中文标题');
    expect(buf.toString('utf-8')).toContain('内容含中文');
  });

  it('content 前导空白不影响 H1 检测', () => {
    // 前导空行 + H1，不应被再次补标题
    const buf = markdownToMd('\n\n# 已有标题', { title: '不要补' });
    expect(buf.toString('utf-8').startsWith('\n\n# 已有标题')).toBe(true);
    expect(buf.toString('utf-8').includes('# 不要补')).toBe(false);
  });
});

describe('getDocumentMimeType', () => {
  it.each([
    ['pdf', 'application/pdf'],
    [
      'docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ],
    ['html', 'text/html'],
    ['md', 'text/markdown'],
    [
      'xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ],
  ] as const)('%s → %s', (format, expected) => {
    expect(getDocumentMimeType(format)).toBe(expected);
  });
});

describe('ensureExtension', () => {
  it('已是目标扩展名时原样返回', () => {
    expect(ensureExtension('报告.md', 'md')).toBe('报告.md');
    expect(ensureExtension('plan.MD', 'md')).toBe('plan.MD');
  });

  it('目标 md 但当前是其他扩展名时，替换扩展名', () => {
    expect(ensureExtension('报告.pdf', 'md')).toBe('报告.md');
    expect(ensureExtension('plan.docx', 'md')).toBe('plan.md');
  });

  it('无扩展名时直接追加 .md', () => {
    expect(ensureExtension('报告', 'md')).toBe('报告.md');
  });

  it('文件名末尾的非扩展名"点"不被误识别', () => {
    // "v1.0 报告" 末尾的 ".0 报告" 不是扩展名，应直接追加
    expect(ensureExtension('v1.0 报告', 'md')).toBe('v1.0 报告.md');
  });

  it('xlsx 扩展名：追加 / 替换均正确', () => {
    expect(ensureExtension('销售报表', 'xlsx')).toBe('销售报表.xlsx');
    expect(ensureExtension('销售报表.pdf', 'xlsx')).toBe('销售报表.xlsx');
    expect(ensureExtension('销售报表.xlsx', 'xlsx')).toBe('销售报表.xlsx');
  });
});

// ==================== DOCX 表格解析 ====================
describe('parseMarkdownTable', () => {
  it('基础表格：去掉首尾 | 切分单元格，跳过分隔行', () => {
    const rows = parseMarkdownTable([
      '| 月份 | 产品 | 销售额 |',
      '| --- | --- | --- |',
      '| 1月 | 产品A | 12000 |',
      '| 2月 | 产品B | 8500 |',
    ]);
    expect(rows).toEqual([
      ['月份', '产品', '销售额'],
      ['1月', '产品A', '12000'],
      ['2月', '产品B', '8500'],
    ]);
  });

  it('分隔行支持对齐冒号（:---:）', () => {
    const rows = parseMarkdownTable([
      '| 左 | 中 | 右 |',
      '| :--- | :---: | ---: |',
      '| a | b | c |',
    ]);
    expect(rows).toEqual([
      ['左', '中', '右'],
      ['a', 'b', 'c'],
    ]);
  });

  it('单元格内的 \\| 转义还原为字面 |，不破坏列切分', () => {
    const rows = parseMarkdownTable(['| a\\|b | c |']);
    expect(rows).toEqual([['a|b', 'c']]);
  });

  // ==================== 列宽估算（竖条纹事故回归） ====================

  describe('estimateTableColumnWidths', () => {
    it('按内容占比分配 A4 内容区总宽，中文按 2 字符折算', () => {
      const widths = estimateTableColumnWidths([
        ['岗位', '核心职责', '关键产出'],
        ['产品经理', '需求梳理与优先级裁决', 'PRD 文档'],
      ]);
      expect(widths).toHaveLength(3);
      // 职责列内容最长 → 占最宽
      expect(widths[1]).toBeGreaterThan(widths[0]);
      expect(widths[1]).toBeGreaterThan(widths[2]);
      // 总宽不超过 A4 内容区
      const total = widths.reduce((a, b) => a + b, 0);
      expect(total).toBeLessThanOrEqual(9026);
    });

    it('每列至少 720 twips（内容极短的列不被挤成竖条纹）', () => {
      const widths = estimateTableColumnWidths([
        ['a', '很长很长的中文内容列', 'c'],
      ]);
      expect(Math.min(...widths)).toBeGreaterThanOrEqual(720);
    });
  });

  it('无首尾包裹 | 的行也能解析', () => {
    const rows = parseMarkdownTable(['a | b', '--- | ---', '1 | 2']);
    expect(rows).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('全是分隔行的脏输入返回空数组', () => {
    expect(parseMarkdownTable(['| --- | --- |', '| --- | --- |'])).toEqual([]);
  });

  it('单元格内容保留行内标记（粗体等交给下游 parseInlineRuns 处理）', () => {
    const rows = parseMarkdownTable(['| **加粗** | 普通 |']);
    expect(rows).toEqual([['**加粗**', '普通']]);
  });
});

// ==================== DOCX 图片尺寸解析 ====================
describe('getImageDimensions', () => {
  it('PNG：从 IHDR 读取宽高（第 16-24 字节）', () => {
    // 构造 PNG 头：签名(8) + IHDR 长度(4) + "IHDR"(4) + width(4) + height(4)
    const buf = Buffer.alloc(26);
    Buffer.from([0x89, 0x50, 0x4e, 0x47]).copy(buf, 0);
    buf.writeUInt32BE(800, 16);
    buf.writeUInt32BE(600, 20);
    expect(getImageDimensions(buf, 'png')).toEqual({ width: 800, height: 600 });
  });

  it('GIF：从逻辑屏幕描述符读取宽高（小端）', () => {
    const buf = Buffer.alloc(12);
    buf.write('GIF89a', 0, 'ascii');
    buf.writeUInt16LE(320, 6);
    buf.writeUInt16LE(240, 8);
    expect(getImageDimensions(buf, 'gif')).toEqual({ width: 320, height: 240 });
  });

  it('JPEG：扫描 SOF 段读取宽高', () => {
    // SOI + APP0(长度16) + SOF0(长度17, 精度1, 高400, 宽600)
    const buf = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.alloc(14)]),
      Buffer.from([
        0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x90, 0x02, 0x58, 0x03, 0x00,
      ]),
    ]);
    expect(getImageDimensions(buf, 'jpg')).toEqual({ width: 600, height: 400 });
  });

  it('解析失败时返回兜底尺寸', () => {
    expect(getImageDimensions(Buffer.alloc(2), 'png')).toEqual({
      width: 480,
      height: 320,
    });
  });
});

// ==================== XLSX 生成 ====================
describe('markdownToXlsx', () => {
  const mockedSheetTextToXlsx = sheetTextToXlsx as jest.Mock;
  const mockedWorkbook = ExcelJS.Workbook as unknown as jest.Mock;

  beforeEach(() => {
    mockedSheetTextToXlsx.mockReset();
    mockedWorkbook.mockClear();
  });

  it('有 Sheet 标题行 + styled=false：调用 sheetTextToXlsx 透传 withFormulas，原始产物直出', async () => {
    mockedSheetTextToXlsx.mockReturnValueOnce(Buffer.from('workbook'));
    const text = 'Sheet: 数据\n列1,列2\na,b';
    const out = await markdownToXlsx(text, {
      withFormulas: true,
      styled: false,
    });

    expect(out.toString('utf-8')).toBe('workbook');
    expect(mockedSheetTextToXlsx).toHaveBeenCalledWith(text, {
      withFormulas: true,
    });
    // styled=false 不走 exceljs
    expect(mockedWorkbook).not.toHaveBeenCalled();
  });

  it('styled 默认开启：SheetJS 产物进入 exceljs 美化管线', async () => {
    mockedSheetTextToXlsx.mockReturnValueOnce(Buffer.from('workbook'));
    const out = await markdownToXlsx('Sheet: 数据\n列1,列2\na,b');

    // Workbook 被创建、load 收到 SheetJS 原始 buffer、产出美化 buffer
    expect(mockedWorkbook).toHaveBeenCalledTimes(1);
    const wbInstance = mockedWorkbook.mock.results[0].value as {
      xlsx: { load: jest.Mock };
    };
    const loadMock = wbInstance.xlsx.load as unknown as jest.Mock;
    expect(loadMock).toHaveBeenCalledWith(Buffer.from('workbook'));
    expect(out.toString('utf-8')).toBe('styled-by-exceljs');
  });

  it('无 Sheet 标题行时抛错且错误信息含格式引导（正文为普通 Markdown）', async () => {
    mockedSheetTextToXlsx.mockReturnValueOnce(Buffer.from('should-not'));
    await expect(
      markdownToXlsx('# 普通文档\n\n这是叙述性正文。'),
    ).rejects.toThrow(/Sheet: 工作表名/);
    expect(mockedSheetTextToXlsx).not.toHaveBeenCalled();
  });

  it('sheetTextToXlsx 返回 null（无有效数据行）时抛业务错误', async () => {
    mockedSheetTextToXlsx.mockReturnValueOnce(null);
    await expect(markdownToXlsx('Sheet: 空\n')).rejects.toThrow(
      /未解析到表格数据行/,
    );
  });

  it('exceljs 美化失败时降级返回原始工作簿（不抛错）', async () => {
    mockedSheetTextToXlsx.mockReturnValueOnce(Buffer.from('raw-workbook'));
    mockedWorkbook.mockImplementationOnce(() => {
      throw new Error('exceljs boom');
    });
    const out = await markdownToXlsx('Sheet: 数据\n列1,列2\na,b');
    expect(out.toString('utf-8')).toBe('raw-workbook');
  });
});

// ==================== 批次 2：HTML 水印 / 多级列表 / PDF 元数据 ====================
describe('markdownToDocx mermaid 图表', () => {
  const mockedRender = renderMermaidToPng as jest.MockedFunction<
    typeof renderMermaidToPng
  >;

  beforeEach(() => {
    mockedRender.mockReset();
  });

  it('mermaid 围栏交给渲染器并生成图片段落', async () => {
    mockedRender.mockResolvedValue({
      png: Buffer.from('fake-png'),
      width: 300,
      height: 150,
    });

    await markdownToDocx('```mermaid\ngraph TB\nA-->B\n```');

    // 围栏内的纯源码（不含 ``` 行）传给渲染器
    expect(mockedRender).toHaveBeenCalledWith('graph TB\nA-->B');
  });

  it('渲染失败时降级为源码文本，不抛异常', async () => {
    mockedRender.mockResolvedValue(null);

    await expect(
      markdownToDocx('```mermaid\ngraph TB\nA-->B\n```'),
    ).resolves.toBeDefined();
    expect(mockedRender).toHaveBeenCalledTimes(1);
  });

  it('普通代码块不触发图表渲染', async () => {
    await markdownToDocx('```typescript\nconst a = 1;\n```');
    expect(mockedRender).not.toHaveBeenCalled();
  });
});

describe('markdownToHtml 水印', () => {
  it('传 watermark 时输出斜向水印层（escape 后注入）', () => {
    const html = markdownToHtml('# 正文', { watermark: '机密文件' });
    expect(html).toContain('doc-watermark');
    expect(html).toContain('机密文件');
    expect(html).toContain('rotate(-45deg)');
  });

  it('未传 watermark 时不输出水印层', () => {
    const html = markdownToHtml('# 正文');
    expect(html).not.toContain('doc-watermark');
  });

  it('水印文本含 HTML 特殊字符时被转义（不破坏文档结构）', () => {
    const html = markdownToHtml('正文', {
      watermark: '<script>alert(1)</script>',
    });
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>alert');
  });

  it('反面：超长水印（10000 字符）被截断，不破坏页面布局', () => {
    const html = markdownToHtml('正文', { watermark: '机'.repeat(10000) });
    // 水印层仍渲染，但截断后不含完整 10000 字符（>40 字符部分被丢弃）
    expect(html).toContain('doc-watermark');
    expect(html).not.toContain('机'.repeat(41));
  });

  it('反面：watermark 为空串时不输出水印层', () => {
    const html = markdownToHtml('正文', { watermark: '' });
    expect(html).not.toContain('doc-watermark');
  });

  it('反面：PDF 元数据后处理遇到损坏 PDF 时降级返回原始 buffer（不抛错）', async () => {
    // 让 pdf-lib.load reject（模拟 Puppeteer 产出异常 / PDF 损坏）
    // 先把整个 PDFDocument 转为普通对象再取 load，避免 unbound-method 报警
    const pdfLoadMock = (PDFDocument as unknown as { load: jest.Mock }).load;
    pdfLoadMock.mockRejectedValueOnce(new Error('corrupt pdf'));
    const rawPdf = Buffer.from('%PDF-broken\n');
    (getBrowser as jest.Mock).mockResolvedValueOnce({
      newPage: () => ({
        setContent: jest.fn(() => Promise.resolve()),
        evaluateHandle: jest.fn(() => Promise.resolve(null)),
        pdf: jest.fn(() => Promise.resolve(rawPdf)),
        close: jest.fn(() => Promise.resolve()),
      }),
    });
    const out = await markdownToPdf('# 正文', { title: '损坏降级测试' });
    // 元数据写入失败 → 原样返回 Puppeteer 产物
    expect(out.equals(rawPdf)).toBe(true);
  });
});

describe('computeListLevel 多级列表', () => {
  it('2 空格一层：0/2/4 空格 → 0/1/2 级', () => {
    expect(computeListLevel('')).toBe(0);
    expect(computeListLevel('  ')).toBe(1);
    expect(computeListLevel('    ')).toBe(2);
  });

  it('超过上限时截断到 MAX_LIST_LEVEL（更深缩进不会越界）', () => {
    expect(computeListLevel('            ')).toBe(2);
  });

  it('制表符按 4 空格折算', () => {
    expect(computeListLevel('\t')).toBe(2);
  });
});

describe('markdownToPdf PDF 元数据后处理', () => {
  it('markdownToHtml 的 watermark 选项透传给 markdownToPdf（接口契约）', () => {
    // markdownToPdf 内部第一行调用 markdownToHtml(markdown, options)，
    // 水印由 HTML 层渲染、元数据由 pdf-lib 写入——接口层用 HTML 产物断言
    const html = markdownToHtml('# t', {
      title: '带水印文档',
      watermark: '内部资料',
    });
    expect(html).toContain('带水印文档');
    expect(html).toContain('doc-watermark');
  });

  it('pdf-lib.load / save 被调用（元数据写入链路真实执行）', async () => {
    // 构造最小 PDF buffer（%PDF 头），mock getBrowser 返回该产物
    const minimalPdf = Buffer.from('%PDF-1.4\n%%EOF\n');
    (getBrowser as jest.Mock).mockResolvedValueOnce({
      newPage: () => ({
        setContent: jest.fn(() => Promise.resolve()),
        evaluateHandle: jest.fn(() => Promise.resolve(null)),
        pdf: jest.fn(() => Promise.resolve(minimalPdf)),
        close: jest.fn(() => Promise.resolve()),
      }),
    });
    const out = await markdownToPdf('# 正文', { title: '元数据测试' });
    const pdfLoadMock2 = (PDFDocument as unknown as { load: jest.Mock }).load;
    expect(pdfLoadMock2).toHaveBeenCalledWith(minimalPdf);
    expect(out.toString()).toBe('\u0001\u0002\u0003');
  });
});
