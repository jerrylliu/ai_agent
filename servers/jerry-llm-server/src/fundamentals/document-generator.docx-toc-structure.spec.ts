/**
 * markdownToDocx 目录（withToc）产物 OOXML 结构测试（真实 docx 库管线，非 mock）
 *
 * 为什么存在：2026-11-29 部门手册事故——docx 库 TableOfContents 把域
 * begin/instrText/separate 挤在同一 run 且域结果为空，Word 靠 updateFields
 * 弹窗刷新才能填充，WPS 直接报损坏、手机端只见空白目录。已改为静态链接目录
 * （书签 + 内部超链接）。本测试解包真实产物，钉死以下兼容性契约：
 *   1. 产物中不存在 TOC 域指令与 <w:sdt> 包裹（WPS 损坏根因回归）
 *   2. settings.xml 无 <w:updateFields/>（打开不再弹"更新域"对话框）
 *   3. 每个标题都有 bookmarkStart/End，每个目录条目都有 hyperlink anchor
 *   4. 书签与超链接锚点一一配对
 */
import * as zlib from 'zlib';
import { markdownToDocx, collectDocxHeadings } from './document-generator';

jest.mock('./logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));
jest.mock('./config', () => ({
  config: { serverBaseUrl: 'http://localhost:3000', appVersion: 'test' },
}));
jest.mock('./tools/multimodal-output', () => ({
  getBrowser: jest.fn(),
}));
// marked 为 ESM-only，jest CJS 环境需 stub（docx 路径不消费 markdown AST）
jest.mock('marked', () => ({
  marked: { parse: (s: string) => s },
  markedSync: (s: string) => s,
  default: { parse: (s: string) => s },
}));

const HANDBOOK_MD = [
  '# 第一章　部门定位',
  '',
  '正文段落。',
  '',
  '## 1.1 部门使命',
  '',
  '```text',
  '# 代码块里的 # 不是标题',
  '```',
  '',
  '# 第二章　研发流程',
  '',
  '### 2.1 需求评审',
  '',
  '结尾。',
].join('\n');

describe('withToc 产物 OOXML 结构（真实管线，WPS/手机兼容契约）', () => {
  let documentXml: string;
  let settingsXml: string;

  beforeAll(async () => {
    const buffer = await markdownToDocx(HANDBOOK_MD, {
      title: '研发部门工作手册',
      withToc: true,
    });
    documentXml = unzipEntry(buffer, 'word/document.xml');
    settingsXml = unzipEntry(buffer, 'word/settings.xml');
  });

  it('collectDocxHeadings：跳过代码块、按序编号、层级正确', () => {
    const headings = collectDocxHeadings(HANDBOOK_MD);
    expect(headings).toEqual([
      { level: 1, text: '第一章　部门定位', anchor: 'toc-anchor-0' },
      { level: 2, text: '1.1 部门使命', anchor: 'toc-anchor-1' },
      { level: 1, text: '第二章　研发流程', anchor: 'toc-anchor-2' },
      { level: 3, text: '2.1 需求评审', anchor: 'toc-anchor-3' },
    ]);
  });

  it('无 TOC 域指令、无 <w:sdt> 包裹（WPS 报损坏的根因回归）', () => {
    expect(documentXml).not.toContain('TOC \\');
    expect(documentXml).not.toContain('<w:sdt>');
    expect(documentXml).not.toContain('fldChar');
  });

  it('settings.xml 无 updateFields（打开不再弹"更新域"对话框）', () => {
    expect(settingsXml).not.toContain('updateFields');
  });

  it('标题书签与目录超链接锚点一一配对（4 个标题 4 条目）', () => {
    const starts =
      documentXml.match(/<w:bookmarkStart[^>]*w:name="toc-anchor-\d+"/g) ?? [];
    const ends = documentXml.match(/<w:bookmarkEnd/g) ?? [];
    const links =
      documentXml.match(/<w:hyperlink[^>]*w:anchor="toc-anchor-\d+"/g) ?? [];
    expect(starts).toHaveLength(4);
    expect(ends).toHaveLength(4);
    expect(links).toHaveLength(4);
    for (let i = 0; i < 4; i++) {
      expect(starts[i]).toContain(`w:name="toc-anchor-${i}"`);
      expect(links[i]).toContain(`w:anchor="toc-anchor-${i}"`);
    }
  });

  it('withToc=false：不注入任何书签与目录条目', async () => {
    const buffer = await markdownToDocx(HANDBOOK_MD, { title: '无目录' });
    const xml = unzipEntry(buffer, 'word/document.xml');
    expect(xml).not.toContain('toc-anchor-');
    expect(xml).not.toContain('<w:hyperlink');
  });
});

// ==================== 解包辅助（零依赖 zip 读取，与 xlsx 结构测试同思路） ====================

function unzipEntry(buffer: Buffer, entryPath: string): string {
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
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buffer.slice(dataStart, dataStart + compressedSize);
    const content = method === 0 ? raw : zlib.inflateRawSync(raw);
    return content.toString('utf-8');
  }
  throw new Error(`zip: 条目不存在 ${entryPath}`);
}
