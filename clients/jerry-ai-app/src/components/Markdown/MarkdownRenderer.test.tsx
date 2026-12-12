/**
 * components/Markdown/MarkdownRenderer.test.tsx
 *
 * 渲染器是纯渲染组件（不做内容过滤/替换，聊天前处理在 ChatBubble.prepareChatMarkdown）。
 * 本文件验证两个易回归点：
 *  1. DSML 方言字面量（<｜DSML｜...>）按 CommonMark 原样渲染——全角竖线不是
 *     合法 HTML 标签开头，react-markdown 必须当普通文本输出。此前聊天卫生
 *     过滤挂在渲染器上，文档预览被截断到标签处（2026-12-12 事故根因）；
 *  2. headingIds 锚点：标题 id 由标题文本生成，正文目录链接才能跳转。
 */

import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import MarkdownRenderer from './MarkdownRenderer';

// mermaid 在模块导入期执行 initialize；jsdom 下只需要它不抛错
vi.mock('mermaid', () => ({
  default: { initialize: vi.fn(), render: vi.fn() },
}));
// echarts 仅在 echarts 代码块分支用到，此处不渲染图表
vi.mock('echarts', () => ({ init: vi.fn() }));

describe('MarkdownRenderer（纯渲染）', () => {
  it('DSML 方言字面量原样渲染，不被丢弃也不截断后续内容', () => {
    const md = '前半段正文 <｜DSML｜tool_calls>）；后半段正文';
    const { container } = render(<MarkdownRenderer>{md}</MarkdownRenderer>);
    expect(container.textContent).toContain('前半段正文');
    expect(container.textContent).toContain('<｜DSML｜tool_calls>');
    expect(container.textContent).toContain('后半段正文');
  });

  it('headingIds：标题渲染出与文本对应的锚点 id', () => {
    const { container } = render(
      <MarkdownRenderer headingIds>{'## 3.2 Prompt 工程'}</MarkdownRenderer>,
    );
    const h2 = container.querySelector('h2');
    expect(h2?.id).toBeTruthy();
    expect(h2?.textContent).toContain('Prompt 工程');
  });

  it('默认不生成标题 id（聊天态不给 DOM 添无用锚点）', () => {
    const { container } = render(<MarkdownRenderer>{'## 标题'}</MarkdownRenderer>);
    expect(container.querySelector('h2')?.hasAttribute('id')).toBe(false);
  });

  it('allowRawHtml：<details>/<summary> 按语义渲染为真实元素', () => {
    const md = '<details>\n<summary>展开</summary>\n\n隐藏内容\n\n</details>';
    const { container } = render(<MarkdownRenderer allowRawHtml>{md}</MarkdownRenderer>);
    expect(container.querySelector('details')).not.toBeNull();
    expect(container.querySelector('summary')?.textContent).toBe('展开');
    expect(container.textContent).toContain('隐藏内容');
  });

  it('allowRawHtml：<script> 被剥离（XSS 防线），其余内容保留', () => {
    const md = '前文\n\n<script>window.x=1</script>\n\n后文';
    const { container } = render(<MarkdownRenderer allowRawHtml>{md}</MarkdownRenderer>);
    expect(container.querySelector('script')).toBeNull();
    expect(container.textContent).toContain('前文');
    expect(container.textContent).toContain('后文');
  });

  it('allowRawHtml：onerror 事件属性与 javascript: 链接被剥离', () => {
    const md =
      '<img src="x" onerror="alert(1)">\n\n<a href="javascript:alert(2)">链接</a>';
    const { container } = render(<MarkdownRenderer allowRawHtml>{md}</MarkdownRenderer>);
    const img = container.querySelector('img');
    expect(img?.getAttribute('onerror')).toBeNull();
    const a = container.querySelector('a');
    // rehype-sanitize 剥掉危险协议后 href 为空（或无 href），绝不执行 js:
    expect(a?.getAttribute('href') ?? '').not.toMatch(/^javascript:/i);
  });

  it('allowRawHtml：标题手写 id 与自动锚点共存（目录跳转依赖 id 保留）', () => {
    const md = '<h2 id="custom-anchor">手写锚点</h2>';
    const { container } = render(<MarkdownRenderer allowRawHtml>{md}</MarkdownRenderer>);
    expect(container.querySelector('#custom-anchor')).not.toBeNull();
  });

  it('默认（聊天态）不渲染 raw HTML：字面量当文本显示', () => {
    const { container } = render(
      <MarkdownRenderer>{'<details><summary>x</summary></details>'}</MarkdownRenderer>,
    );
    expect(container.querySelector('details')).toBeNull();
    expect(container.textContent).toContain('<details>');
  });
});
