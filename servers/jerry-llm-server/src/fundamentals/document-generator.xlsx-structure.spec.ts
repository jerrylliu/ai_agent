/**
 * markdownToXlsx 产物 OOXML 结构测试（真实 exceljs + SheetJS 管线，非 mock）
 *
 * 为什么存在：2026-11-29 生产事故——exceljs 从 SheetJS 产物 load 后 defaultRowHeight
 * 丢失，写出 <sheetFormatPr customHeight="1"/>（缺 OOXML 必需属性），Excel 打开弹
 * "内容有问题"修复对话框，修复过程丢弃公式。这类结构性损伤 mock exceljs 永远测不到，
 * 必须用真实管线产出后解包断言。
 *
 * 覆盖：
 *   1. sheetFormatPr 必须携带 defaultRowHeight（修复对话框根因回归）
 *   2. calcPr fullCalcOnLoad（无缓存值公式打开即重算）
 *   3. LookupFill 指令 → INDEX/MATCH 公式 + 缓存值（withFormulas 透传）
 *   4. 行内 = 公式写进产物
 */
jest.mock('./logger.js', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));
jest.mock('./config.js', () => ({
  config: { serverBaseUrl: 'http://localhost:3000', appVersion: 'test' },
  runtimePaths: {
    uploads: 'C:\\Users\\jerrylliu\\.cache\\xlsx-repro\\uploads',
  },
}));
// marked 为 ESM-only，jest CJS 环境需 stub（xlsx 路径不消费 markdown AST）
jest.mock('marked', () => ({
  marked: { parse: (s: string) => s },
  markedSync: (s: string) => s,
  default: { parse: (s: string) => s },
}));
// 阻断 puppeteer（PDF 路径用不到）
jest.mock('./tools/multimodal-output.js', () => ({
  getBrowser: jest.fn(),
  generateImageResultSchema: jest.fn(),
  createMindmapResultSchema: jest.fn(),
  generateChartResultSchema: jest.fn(),
  mindmapImageUrl: jest.fn(),
}));

import * as XLSX from 'xlsx';
import * as zlib from 'zlib';
import { markdownToXlsx } from './document-generator';

/** 关联汇总 + 行内公式的完整模型输出（2.2 测试场景） */
const LINKED_SHEETS = [
  'Sheet: 明细表',
  'HeaderRow: 1',
  '月份,产品,销售额',
  '1月,产品A,120000',
  '2月,产品B,150000',
  '3月,产品C,180000',
  '',
  'Sheet: 汇总表',
  'HeaderRow: 1',
  'TotalRow: 5',
  'LookupFill: 销售额|产品|明细表|产品|销售额',
  '产品,销售额,占比',
  '产品A,,=B2/$B$5',
  '产品B,,=B3/$B$5',
  '产品C,,=B4/$B$5',
  '合计,=SUM(B2:B4),=SUM(C2:C4)',
].join('\n');

describe('markdownToXlsx 产物 OOXML 结构（真实管线回归）', () => {
  it('sheetFormatPr 必须携带 defaultRowHeight（缺省会触发 Excel 修复对话框）', async () => {
    const buffer = await markdownToXlsx(LINKED_SHEETS);
    const wb = XLSX.read(buffer, { type: 'buffer', cellStyles: true });
    // SheetJS read 会补默认值，这里直接解 zip 检查原始 XML 才可信
    const raw = unzipWorksheetXml(buffer, 1);
    expect(raw).toMatch(/<sheetFormatPr[^>]*defaultRowHeight=/);
    expect(raw).not.toMatch(/<sheetFormatPr(?![^>]*defaultRowHeight)[^>]*\/>/);
  });

  it('calcPr 携带 fullCalcOnLoad：无缓存值的行内公式打开即重算', async () => {
    const buffer = await markdownToXlsx(LINKED_SHEETS);
    const workbookXml = unzipEntry(buffer, 'xl/workbook.xml');
    expect(workbookXml).toMatch(/fullCalcOnLoad="1"/);
  });

  it('withFormulas：LookupFill 写成带缓存值的 INDEX/MATCH，行内 = 写成公式', async () => {
    const buffer = await markdownToXlsx(LINKED_SHEETS, { withFormulas: true });
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const summary = wb.Sheets['汇总表'] as XLSX.WorkSheet;

    // B2：LookupFill → INDEX/MATCH，缓存值 120000（数值化后缓存随公式写入）
    const b2 = summary['B2'] as XLSX.CellObject;
    expect(b2.f).toContain('INDEX');
    expect(b2.f).toContain("MATCH(A2,'明细表'!");
    expect(b2.v).toBe(120000);

    // C2：行内 = 公式（f 不带等号）
    const c2 = summary['C2'] as XLSX.CellObject;
    expect(c2.f).toBe('B2/$B$5');

    // B5 合计行（TotalRow 不写 LookupFill，但行内 = 公式生效）
    const b5 = summary['B5'] as XLSX.CellObject;
    expect(b5.f).toBe('SUM(B2:B4)');
  });

  it('withFormulas=false：行内 = 保持文本，不静默变公式（编辑器纯值导出语义）', async () => {
    const buffer = await markdownToXlsx('Sheet: t\na,b\n=B2/2,普通', {
      withFormulas: false,
    });
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const ws = wb.Sheets['t'] as XLSX.WorkSheet;
    expect((ws['A2'] as XLSX.CellObject).t).toBe('s');
    expect((ws['A2'] as XLSX.CellObject).v).toBe('=B2/2');
    expect((ws['A2'] as XLSX.CellObject).f).toBeUndefined();
  });

  it('明细表数值单元格为真数字（文本型数字会让 SUM/联动失效）', async () => {
    const buffer = await markdownToXlsx(LINKED_SHEETS, { withFormulas: true });
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const detail = wb.Sheets['明细表'] as XLSX.WorkSheet;
    expect((detail['C2'] as XLSX.CellObject).t).toBe('n');
    expect((detail['C2'] as XLSX.CellObject).v).toBe(120000);
    // 非纯数值保持文本
    expect((detail['A2'] as XLSX.CellObject).v).toBe('1月');
  });

  it('OOXML 部件完整性：Content_Types/rels/sheet 声明一致、dimension 存在（exceljs 往返契约，R1）', async () => {
    // 背景：defaultRowHeight 事故的本质是 exceljs load→write 往返丢 OOXML 属性。
    // 无法穷举断言所有属性，但部件级结构（类型声明/关系/维度）是读取器的
    // 硬依赖——任意一条回归都意味着往返管线再次产生了结构性损伤
    const buffer = await markdownToXlsx(LINKED_SHEETS);
    const contentTypes = unzipEntry(buffer, '[Content_Types].xml');
    expect(
      (contentTypes.match(/spreadsheetml\.worksheet\+xml/g) ?? []).length,
    ).toBe(2);
    const rels = unzipEntry(buffer, 'xl/_rels/workbook.xml.rels');
    expect((rels.match(/relationships\/worksheet"/g) ?? []).length).toBe(2);
    const workbookXml = unzipEntry(buffer, 'xl/workbook.xml');
    expect((workbookXml.match(/<sheet /g) ?? []).length).toBe(2);
    const sheet1 = unzipWorksheetXml(buffer, 1);
    expect(sheet1).toMatch(/<dimension ref="/);
    expect(sheet1).toMatch(/<sheetData>/);
    expect(sheet1).toMatch(/<sheetFormatPr[^>]*defaultRowHeight=/);
  });

  it('withFormulas 安全防护端到端：越界引用保持文本、合法公式写入（R2/R3 管线级回归）', async () => {
    const text = [
      'Sheet: 明细表',
      '月份,产品,销售额',
      '1月,产品A,120000',
      '',
      'Sheet: 汇总表',
      '产品,销售额',
      '产品A,=SUM(B2:B9)',
    ].join('\n');
    const buffer = await markdownToXlsx(text, { withFormulas: true });
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const summary = wb.Sheets['汇总表'] as XLSX.WorkSheet;
    // B9 越界（汇总表只有 2 行）→ 保持文本
    expect((summary['B2'] as XLSX.CellObject).f).toBeUndefined();
    expect((summary['B2'] as XLSX.CellObject).v).toBe('=SUM(B2:B9)');
  });
});

// ==================== 解包辅助 ====================

/**
 * 读取 zip 内指定条目并解压为文本（仅用 Node 内置 zlib，不引新依赖）。
 * xlsx 即 zip：defaultRowHeight/fullCalcOnLoad 这类结构性损伤必须在
 * 原始 XML 层断言（SheetJS read 会补默认值掩盖问题）。
 */
function unzipEntry(buffer: Buffer, entryPath: string): string {
  // 定位 End of Central Directory（0x06054b50，从尾部扫描）
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('zip: EOCD 未找到');
  const cdCount = buffer.readUInt16LE(eocd + 10);
  const cdOffset = buffer.readUInt32LE(eocd + 16);

  // 遍历 Central Directory（条目签名 0x02014b50）
  let p = cdOffset;
  for (let i = 0; i < cdCount; i++) {
    if (buffer.readUInt32LE(p) !== 0x02014b50) throw new Error('zip: CD 损坏');
    const method = buffer.readUInt16LE(p + 10);
    const compressedSize = buffer.readUInt32LE(p + 20);
    const nameLen = buffer.readUInt16LE(p + 28);
    const extraLen = buffer.readUInt16LE(p + 30);
    const commentLen = buffer.readUInt16LE(p + 32);
    const localOffset = buffer.readUInt32LE(p + 42);
    const name = buffer.slice(p + 46, p + 46 + nameLen).toString('utf-8');
    p += 46 + nameLen + extraLen + commentLen;
    if (name !== entryPath) continue;

    // Local File Header（0x04034b50）：真实数据起点 = 头 + 名长 + 扩展长
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buffer.slice(dataStart, dataStart + compressedSize);
    const content =
      method === 0 ? raw : zlib.inflateRawSync(raw); /* method 8 = deflate */
    return content.toString('utf-8');
  }
  throw new Error(`zip: 条目不存在 ${entryPath}`);
}

/** 读取第 N 个 worksheet 的原始 XML（内部辅助） */
function unzipWorksheetXml(buffer: Buffer, sheetNo: number): string {
  return unzipEntry(buffer, `xl/worksheets/sheet${sheetNo}.xml`);
}
