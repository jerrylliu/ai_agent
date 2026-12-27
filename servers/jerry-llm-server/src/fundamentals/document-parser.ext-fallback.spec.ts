/**
 * document-parser.ext-fallback.spec.ts - parseDocument 扩展名回退路由测试
 *
 * 回归背景：Tauri WebView / Windows 下大量文件的 Content-Type 恒为
 * application/octet-stream，此前 default 分支只按扩展名认文本类，
 * xlsx 等已知二进制格式被误报"不支持的文件类型"。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as XLSX from 'xlsx';
import { parseDocument } from './document-parser';

describe('parseDocument - 未知 MIME 按扩展名回退路由', () => {
  let tempFilePath: string;

  beforeAll(() => {
    // 用 SheetJS 生成一个真实 xlsx 临时文件
    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([
      ['产品', '数量'],
      ['椅子', 10],
    ]);
    XLSX.utils.book_append_sheet(workbook, sheet, '明细');
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    tempFilePath = path.join(
      os.tmpdir(),
      `parser-ext-fallback-test-${Date.now()}.xlsx`,
    );
    fs.writeFileSync(tempFilePath, buffer);
  });

  afterAll(() => {
    if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
  });

  it('octet-stream + .xlsx 扩展名 → 路由到 Excel 解析器并携带 sourceFormat', async () => {
    const parsed = await parseDocument(tempFilePath, 'application/octet-stream');
    expect(parsed.sourceFormat).toBe('xlsx');
    expect(parsed.sheetNames).toContain('明细');
    expect(parsed.text).toContain('Sheet: 明细');
    // sheet 结构化文本：逐行 CSV，换行结构保留（编辑器网格化依赖）
    expect(parsed.text).toContain('产品,数量');
    expect(parsed.text).toContain('椅子,10');
  });
});
