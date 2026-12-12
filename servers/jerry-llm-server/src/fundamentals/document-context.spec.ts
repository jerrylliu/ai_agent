/**
 * document-context.spec.ts —— 指令-数据分离回归测试
 *
 * 生产案例（2026-12-07）：用户提问文档中的架构图，前端把文档全文拼进 message，
 * 文档正文出现"磁盘""分析"字样 → detectToolIntent 误判磁盘清理意图 →
 * 注入确定性指令导致模型误调 suggest_disk_cleanup 弹窗。
 *
 * 本套测试锁定两条契约：
 * 1. renderDocumentContext 渲染格式与旧前端拼装逐字节兼容（模型侧无感）；
 * 2. "话语干净 + 文档含磁盘词"组合下 detectToolIntent 不命中（根因修复的验收口径）。
 */
import { renderDocumentContext } from './document-context.js';
import { detectToolIntent } from './fc-intent.js';

describe('renderDocumentContext', () => {
  it('有文本时渲染为【文档：文件名】+ 正文，与旧前端拼装格式一致', () => {
    const rendered = renderDocumentContext([
      { fileName: '架构文档.md', text: '# 以太忆核\n磁盘分析章节' },
    ]);
    expect(rendered).toBe('【文档：架构文档.md】\n# 以太忆核\n磁盘分析章节');
  });

  it('多文档以空行分隔', () => {
    const rendered = renderDocumentContext([
      { fileName: 'a.md', text: '内容A' },
      { fileName: 'b.md', text: '内容B' },
    ]);
    expect(rendered).toBe('【文档：a.md】\n内容A\n\n【文档：b.md】\n内容B');
  });

  it('空文本回退为引用链接形态', () => {
    const rendered = renderDocumentContext([
      { fileName: '解析失败.pdf', text: '', fileUrl: 'http://x/f.pdf' },
    ]);
    expect(rendered).toBe('【文档：解析失败.pdf】(http://x/f.pdf)');
  });

  it('undefined / 空数组返回空串（旧客户端行为不变）', () => {
    expect(renderDocumentContext(undefined)).toBe('');
    expect(renderDocumentContext([])).toBe('');
  });
});

describe('指令-数据分离：文档内容不得触发工具意图（根因验收）', () => {
  it('用户话语干净 + 文档含磁盘/分析词汇 → 不命中磁盘清理意图', () => {
    // 模拟生产事故输入：话语只问架构图，文档正文含"磁盘""分析"
    const utterance =
      '该文档的3.0.1 定位与分层关系以及3.0.8 快照恢复链路（前后端协作）这两个地方的图片。你可以给我解说一下吗，大白话的方式';
    const documentContext = renderDocumentContext([
      {
        fileName: '新项目技术架构与分析文档.md',
        text: '磁盘分析功能……深度扫描……C盘空间分析……',
      },
    ]);

    const fromUtterance = detectToolIntent(utterance);
    const fromMerged = detectToolIntent(`${utterance}\n\n${documentContext}`);

    // 修复后判定只看话语：不命中磁盘意图
    expect(
      fromUtterance.matchedTools.includes('suggest_disk_cleanup'),
    ).toBe(false);
    // 锁定对比：若仍然合并输入则会命中（证明测试用例本身有效）
    expect(fromMerged.matchedTools.includes('suggest_disk_cleanup')).toBe(true);
  });

  it('用户话语里真实表达磁盘诉求时仍正常命中（不误伤）', () => {
    const intent = detectToolIntent('帮我扫描一下C盘');
    expect(intent.matchedTools.includes('suggest_disk_cleanup')).toBe(true);
  });
});
