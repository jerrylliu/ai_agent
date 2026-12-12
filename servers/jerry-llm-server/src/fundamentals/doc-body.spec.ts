/**
 * doc-body.spec.ts
 *
 * 覆盖延迟落盘路径的文档正文整理：
 *   - 用户要求写进文档的图片必须保留（2026-11-29 生产缺陷回归）
 *   - 服务端注入的系统资产图片 / 图表围栏块必须剥离（2026-11-19 生产缺陷回归）
 */
import {
  buildDocumentBody,
  extractDocumentBody,
  isSystemAssetImageLine,
  detectRequestedDocumentFormat,
  extractDocumentTitle,
} from './doc-body.js';

describe('buildDocumentBody', () => {
  it('保留用户指定的外链图片与其图注（生产缺陷回归）', () => {
    const md = [
      '## 二、产品主界面',
      '',
      '![产品主界面](https://picsum.photos/400/300)',
      '',
      '*图 1　CloudSync Pro 工作台主界面*',
      '',
      '如上图所示，产品采用三栏布局。',
    ].join('\n');
    const body = buildDocumentBody(md, new Set());
    expect(body).toContain('![产品主界面](https://picsum.photos/400/300)');
    expect(body).toContain('*图 1　CloudSync Pro 工作台主界面*');
    expect(body).toContain('## 二、产品主界面');
  });

  it('剥离 generate_image 产出的系统资产图片行，保留同文档中的用户图片', () => {
    const md = [
      '![生成的图片 1](https://cdn.example.com/ai-gen-1.png)',
      '![产品主界面](https://picsum.photos/400/300)',
      '![生成的图片 2](https://cdn.example.com/ai-gen-2.png)',
      '正文段落',
    ].join('\n');
    const systemUrls = new Set([
      'https://cdn.example.com/ai-gen-1.png',
      'https://cdn.example.com/ai-gen-2.png',
    ]);
    const body = buildDocumentBody(md, systemUrls);
    expect(body).not.toContain('ai-gen-1.png');
    expect(body).not.toContain('ai-gen-2.png');
    expect(body).toContain('![产品主界面](https://picsum.photos/400/300)');
    expect(body).toContain('正文段落');
  });

  it('剥离 echarts / mermaid 围栏块（避免图表 JSON 进入文档）', () => {
    const md = [
      '# 报告',
      '```echarts',
      '{"series":[{"type":"bar","data":[1,2,3]}]}',
      '```',
      '```mermaid',
      'graph TD; A-->B',
      '```',
      '结论：增长明显。',
    ].join('\n');
    const body = buildDocumentBody(md, new Set());
    expect(body).toBe('# 报告\n\n结论：增长明显。');
  });

  it('内联在文字中的图片不参与剥离（属于正文语义）', () => {
    const url = 'https://cdn.example.com/ai-gen-1.png';
    const body = buildDocumentBody(
      `说明：![图](${url}) 这是图注`,
      new Set([url]),
    );
    expect(body).toBe(`说明：![图](${url}) 这是图注`);
  });

  it('URL 不在系统集合内时即使格式相同也不删除（不误伤第三方图片）', () => {
    const body = buildDocumentBody(
      '![x](https://other.example.com/a.png)',
      new Set(['https://cdn.example.com/ai-gen-1.png']),
    );
    expect(body).toBe('![x](https://other.example.com/a.png)');
  });

  it('全部内容被剥离后返回空串（调用方按"正文为空"走失败回执）', () => {
    const url = 'https://cdn.example.com/ai-gen-1.png';
    expect(buildDocumentBody(`![图](${url})`, new Set([url]))).toBe('');
    expect(buildDocumentBody('   \n\n  ', new Set())).toBe('');
  });

  it('删除资产块后残留的多余空行折叠为单空行', () => {
    const md = ['段落一', '', '', '', '段落二'].join('\n');
    expect(buildDocumentBody(md, new Set())).toBe('段落一\n\n段落二');
  });
});

describe('isSystemAssetImageLine', () => {
  const urls = new Set(['https://cdn.example.com/a.png']);

  it('整行图片且 URL 命中 → true（前后空白不影响）', () => {
    expect(
      isSystemAssetImageLine('  ![alt](https://cdn.example.com/a.png)  ', urls),
    ).toBe(true);
  });

  it('URL 未命中 / 非整行图片 / 普通文本 → false', () => {
    expect(isSystemAssetImageLine('![alt](https://x.com/b.png)', urls)).toBe(
      false,
    );
    expect(
      isSystemAssetImageLine(
        '前缀 ![alt](https://cdn.example.com/a.png)',
        urls,
      ),
    ).toBe(false);
    expect(isSystemAssetImageLine('普通文本', urls)).toBe(false);
  });

  it('带标题的图片语法（url "title"）不被识别为系统资产行', () => {
    expect(
      isSystemAssetImageLine(
        '![alt](https://cdn.example.com/a.png "标题")',
        urls,
      ),
    ).toBe(false);
  });
});

describe('extractDocumentBody', () => {
  it('只取标记区间，忽略标记外的聊天说明与系统资产块', () => {
    const text = [
      '![生成的图片](https://cdn.example.com/ai-gen-1.png)',
      '好的，我按你的要求整理了一份产品介绍：',
      '',
      '<!--doc-body-->',
      '## 二、产品主界面',
      '',
      '![产品主界面](https://picsum.photos/400/300)',
      '',
      '*图 1　CloudSync Pro 工作台主界面*',
      '<!--/doc-body-->',
      '',
      '文件 产品介绍.docx 已生成，内含配图与图注说明。',
    ].join('\n');
    const body = extractDocumentBody(text);
    expect(body).toBe(
      [
        '## 二、产品主界面',
        '',
        '![产品主界面](https://picsum.photos/400/300)',
        '',
        '*图 1　CloudSync Pro 工作台主界面*',
      ].join('\n'),
    );
  });

  it('没有标记 → null（调用方回退到启发式整理）', () => {
    expect(extractDocumentBody('# 标题\n\n正文')).toBeNull();
    expect(extractDocumentBody('')).toBeNull();
  });

  it('标记内为空 → null（避免生成空文件）', () => {
    expect(
      extractDocumentBody('<!--doc-body-->\n\n<!--/doc-body-->'),
    ).toBeNull();
  });

  it('代码围栏里的标记只是示例，不参与提取', () => {
    const text = [
      '```markdown',
      '<!--doc-body-->',
      '# 示例正文',
      '<!--/doc-body-->',
      '```',
      '以上就是标记用法。',
    ].join('\n');
    expect(extractDocumentBody(text)).toBeNull();
  });

  it('未闭合的开始标记按"写到结尾"处理，不丢正文', () => {
    expect(extractDocumentBody('说明\n<!--doc-body-->\n# 正文')).toBe('# 正文');
  });

  it('支持 CRLF 换行与标记行前后空白', () => {
    const text =
      '前言\r\n  <!--doc-body-->  \r\n# 正文\r\n<!--/doc-body-->\r\n结尾';
    expect(extractDocumentBody(text)).toBe('# 正文');
  });

  it('多组标记按顺序拼接', () => {
    const text = [
      '<!--doc-body-->',
      '第一部分',
      '<!--/doc-body-->',
      '中间说明',
      '<!--doc-body-->',
      '第二部分',
      '<!--/doc-body-->',
    ].join('\n');
    expect(extractDocumentBody(text)).toBe('第一部分\n\n第二部分');
  });

  it('行内出现的标记（非独占一行）不被识别', () => {
    expect(extractDocumentBody('说明 <!--doc-body--> 正文')).toBeNull();
  });
});

describe('buildDocumentBody 与标记配合', () => {
  it('兜底路径会把标记行本身的残留删掉', () => {
    const text = '<!--doc-body-->\n正文\n<!--/doc-body-->';
    expect(buildDocumentBody(text, new Set())).toBe('正文');
  });

  it('标记区间也照常剥离系统资产图片', () => {
    const text = '![生成的图片](https://cdn.example.com/a.png)\n用户图片行';
    expect(
      buildDocumentBody(text, new Set(['https://cdn.example.com/a.png'])),
    ).toBe('用户图片行');
  });
});

describe('buildDocumentBody（寒暄清洗）', () => {
  it('剥离开场白，保留标题与正文', () => {
    const text = '好的，这是为你整理的报告：\n\n# 科技新闻\n\n正文内容';
    expect(buildDocumentBody(text, new Set())).toBe(
      '# 科技新闻\n\n正文内容',
    );
  });

  it('剥离结尾客套话', () => {
    const text = '# 报告\n\n正文内容\n\n希望这份报告对你有帮助。';
    expect(buildDocumentBody(text, new Set())).toBe('# 报告\n\n正文内容');
  });

  it('标题行不会被当成开场白', () => {
    const text = '# 这是标题\n\n正文';
    expect(buildDocumentBody(text, new Set())).toBe('# 这是标题\n\n正文');
  });

  it('普通正文不被误删', () => {
    expect(buildDocumentBody('用户图片行', new Set())).toBe('用户图片行');
  });

  it('不以冒号结尾的疑似正文不会被误删', () => {
    const text = '这是第一部分\n\n正文内容';
    expect(buildDocumentBody(text, new Set())).toBe(text);
  });
});

describe('detectRequestedDocumentFormat（交付契约：格式推导）', () => {
  it('识别 pdf / word / excel / html / markdown', () => {
    expect(detectRequestedDocumentFormat('生成一个12月科技新闻的pdf文档')).toBe(
      'pdf',
    );
    expect(detectRequestedDocumentFormat('帮我导出成 Word')).toBe('docx');
    expect(detectRequestedDocumentFormat('做成 xlsx 表格文件')).toBe('xlsx');
    expect(detectRequestedDocumentFormat('输出成 html 网页文件')).toBe('html');
    expect(detectRequestedDocumentFormat('给我一份 markdown')).toBe('md');
  });

  it('未明确格式 → 默认 docx（可编辑）', () => {
    expect(detectRequestedDocumentFormat('生成一个文档')).toBe('docx');
    expect(detectRequestedDocumentFormat('')).toBe('docx');
  });
});

describe('extractDocumentTitle（交付契约：标题推导）', () => {
  it('优先取正文里的第一个一/二级标题', () => {
    const answer = '好的，内容如下：\n\n# 2026年12月科技新闻汇总\n\n正文...';
    expect(extractDocumentTitle(answer, '生成pdf')).toBe(
      '2026年12月科技新闻汇总',
    );
  });

  it('没有标题时取第一行可读文本，并清理 Markdown 修饰符', () => {
    const answer = '**科技简报**\n\n正文...';
    expect(extractDocumentTitle(answer, '生成pdf')).toBe('科技简报');
  });

  it('正文无可用文本 → 回退用户原话；再兜底为"未命名文档"', () => {
    expect(
      extractDocumentTitle('![图](https://x.com/a.png)', '生成科技新闻pdf'),
    ).toBe('生成科技新闻pdf');
    expect(extractDocumentTitle('', '')).toBe('未命名文档');
  });

  it('清理文件名非法字符并截断 40 字', () => {
    const title = extractDocumentTitle('# a/b:c*?"<>|\n正文', 'x');
    expect(title).not.toMatch(/[\\/:*?"<>|]/);
    expect(extractDocumentTitle('# ' + 'a'.repeat(80), 'x').length).toBe(40);
  });
});
