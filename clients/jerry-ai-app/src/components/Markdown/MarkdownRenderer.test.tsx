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
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import MarkdownRenderer from './MarkdownRenderer';
import type { CitationItem } from '@/types/session';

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

/* =====================================================================
 * 引用角标（CitationChip）：plan 7.1 引用角标组件级用例
 * ==================================================================*/
function makeCitation(overrides: Partial<CitationItem> = {}): CitationItem {
  return {
    ref: 1,
    documentId: '12',
    title: '测试文档',
    snippet: '片段预览',
    content: '完整 chunk 内容',
    ...overrides,
  };
}

describe('CitationChip 引用角标', () => {
  it('文档角标 #cite-1-1：按 occurrence 取已验证 span 传给跳转回调', () => {
    const span = {
      occurrence: 1,
      quote: '原文片段',
      start: 0,
      end: 4,
      nodeId: 'nnode00000001',
    };
    const citation = makeCitation({ spans: [span] });
    const onOpenCitation = vi.fn();
    render(
      <MarkdownRenderer citations={[citation]} onOpenCitation={onOpenCitation}>
        {'正文[1](#cite-1-1)结尾'}
      </MarkdownRenderer>,
    );
    const chip = screen.getByRole('button', { name: '引用来源 1：测试文档' });
    expect(chip).toHaveTextContent('[1]');
    fireEvent.click(chip);
    expect(onOpenCitation).toHaveBeenCalledTimes(1);
    expect(onOpenCitation).toHaveBeenCalledWith(citation, {
      span,
      hint: null,
    });
  });

  it('同一引用两次出现：各自绑定各自 occurrence 的 span', () => {
    const spanA = { occurrence: 1, quote: '第一句', start: 0, end: 3 };
    const spanB = { occurrence: 2, quote: '第二句', start: 4, end: 7 };
    const citation = makeCitation({ spans: [spanA, spanB] });
    const onOpenCitation = vi.fn();
    render(
      <MarkdownRenderer citations={[citation]} onOpenCitation={onOpenCitation}>
        {'一[1](#cite-1-1)二[1](#cite-1-2)'}
      </MarkdownRenderer>,
    );
    const chips = screen.getAllByRole('button', { name: '引用来源 1：测试文档' });
    expect(chips).toHaveLength(2);
    fireEvent.click(chips[0]);
    expect(onOpenCitation).toHaveBeenLastCalledWith(citation, {
      span: spanA,
      hint: null,
    });
    fireEvent.click(chips[1]);
    expect(onOpenCitation).toHaveBeenLastCalledWith(citation, {
      span: spanB,
      hint: null,
    });
  });

  it('逐 occurrence 降级：服务端未校验的角标仍可点击，并带该角标回答句去编辑器搜索', () => {
    const spanA = { occurrence: 1, quote: '第一句', start: 0, end: 3 };
    const citation = makeCitation({
      spans: [spanA],
      unlocatableOccurrences: [2],
    });
    const onOpenCitation = vi.fn();
    render(
      <MarkdownRenderer
        citations={[citation]}
        citationSentences={{
          '1-1': '第一句所在回答句。',
          '1-2': '第二句所在回答句。',
        }}
        onOpenCitation={onOpenCitation}
      >
        {'一[1](#cite-1-1)二[1](#cite-1-2)'}
      </MarkdownRenderer>,
    );
    const chips = screen.getAllByRole('button', { name: '引用来源 1：测试文档' });
    // 不再用琥珀色吓用户：两个角标都是可点击的蓝色，只是服务端校验状态不同
    expect(chips[0].className).not.toContain('bg-amber-100');
    expect(chips[1].className).not.toContain('bg-amber-100');
    expect(chips[1].getAttribute('title')).toContain('自动搜索定位');

    fireEvent.click(chips[0]);
    expect(onOpenCitation).toHaveBeenCalledWith(citation, {
      span: spanA,
      hint: '第一句所在回答句。',
    });

    onOpenCitation.mockClear();
    fireEvent.click(chips[1]);
    expect(onOpenCitation).toHaveBeenCalledWith(citation, {
      span: null,
      hint: '第二句所在回答句。',
    });
  });

  it('已有 spans 但当前 occurrence 无已验证 span：仍传该角标回答句作为编辑器搜索线索', () => {
    const spanA = { occurrence: 1, quote: '第一句', start: 0, end: 3 };
    const citation = makeCitation({ spans: [spanA] });
    const onOpenCitation = vi.fn();
    render(
      <MarkdownRenderer
        citations={[citation]}
        citationSentences={{ '1-1': '第一句所在回答句。', '1-2': '第二句所在回答句。' }}
        onOpenCitation={onOpenCitation}
      >
        {'一[1](#cite-1-1)二[1](#cite-1-2)'}
      </MarkdownRenderer>,
    );
    const chips = screen.getAllByRole('button', { name: '引用来源 1：测试文档' });
    fireEvent.click(chips[1]);
    expect(onOpenCitation).toHaveBeenCalledWith(citation, {
      span: null,
      hint: '第二句所在回答句。',
    });
  });

  it('无 spans（旧消息）：用客户端句子提示 hint 兜底', () => {
    const citation = makeCitation();
    const onOpenCitation = vi.fn();
    render(
      <MarkdownRenderer
        citations={[citation]}
        citationSentences={{ '1-1': '这是角标所在的句子。' }}
        onOpenCitation={onOpenCitation}
      >
        {'正文[1](#cite-1-1)'}
      </MarkdownRenderer>,
    );
    fireEvent.click(screen.getByRole('button', { name: '引用来源 1：测试文档' }));
    expect(onOpenCitation).toHaveBeenCalledWith(citation, {
      span: null,
      hint: '这是角标所在的句子。',
    });
  });

  it('无 spans 无 hint：target 为 undefined（chunk 级定位）', () => {
    const citation = makeCitation();
    const onOpenCitation = vi.fn();
    render(
      <MarkdownRenderer citations={[citation]} onOpenCitation={onOpenCitation}>
        {'正文[1](#cite-1-1)'}
      </MarkdownRenderer>,
    );
    fireEvent.click(screen.getByRole('button', { name: '引用来源 1：测试文档' }));
    expect(onOpenCitation).toHaveBeenCalledWith(citation, undefined);
  });

  it('locatable=false：仍可点击打开编辑器，带回答句交给前端搜索定位', () => {
    const citation = makeCitation({
      locatable: false,
      spans: [],
    });
    const onOpenCitation = vi.fn();
    render(
      <MarkdownRenderer
        citations={[citation]}
        citationSentences={{ '1-1': '来源说明句。' }}
        onOpenCitation={onOpenCitation}
      >
        {'正文[1](#cite-1-1)'}
      </MarkdownRenderer>,
    );
    const chip = screen.getByRole('button', { name: '引用来源 1：测试文档' });
    // 不再显示"失败"琥珀色；title 说明会尝试自动搜索定位
    expect(chip.className).not.toContain('bg-amber-100');
    expect(chip.getAttribute('title')).toContain('自动搜索定位');

    fireEvent.click(chip);
    expect(onOpenCitation).toHaveBeenCalledWith(citation, {
      span: null,
      hint: '来源说明句。',
    });
  });

  it('locatable=false 且无跳转回调：弹层给出搜索定位说明而非失败警告', () => {
    const citation = makeCitation({ locatable: false, spans: [] });
    render(
      <MarkdownRenderer citations={[citation]}>
        {'正文[1](#cite-1-1)'}
      </MarkdownRenderer>,
    );
    fireEvent.click(screen.getByRole('button', { name: '引用来源 1：测试文档' }));
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent(
      '未校验到精确原句；点击角标会在打开文档后自动搜索并定位对应内容。',
    );
  });

  it('图片角标 #cite-img-1-1：kind 感知查找图片引用条目（与同 ref 的文档引用互不串）', () => {
    const docCitation = makeCitation({ spans: [] });
    const imageCitation = makeCitation({
      kind: 'image',
      imageIndex: 2,
      anchorSectionText: '图表一说明',
    });
    const onOpenCitation = vi.fn();
    render(
      <MarkdownRenderer
        citations={[docCitation, imageCitation]}
        onOpenCitation={onOpenCitation}
      >
        {'文档[1](#cite-1-1)图片[图1](#cite-img-1-1)'}
      </MarkdownRenderer>,
    );
    const imageChip = screen.getByRole('button', {
      name: '引用来源 图1：测试文档',
    });
    expect(imageChip).toHaveTextContent('[图1]');
    fireEvent.click(imageChip);
    expect(onOpenCitation).toHaveBeenCalledWith(imageCitation, undefined);

    onOpenCitation.mockClear();
    fireEvent.click(
      screen.getByRole('button', { name: '引用来源 1：测试文档' }),
    );
    expect(onOpenCitation).toHaveBeenCalledWith(docCitation, undefined);
  });

  it('图片角标无 citations 数据：退化为静态 [图N] 上标', () => {
    const { container } = render(
      <MarkdownRenderer>{'图[图1](#cite-img-1-1)'}</MarkdownRenderer>,
    );
    const sup = container.querySelector('sup');
    expect(sup).not.toBeNull();
    expect(sup).toHaveTextContent('[图1]');
    expect(sup?.getAttribute('title')).toBe('引用图片 1');
  });

  it('旧格式 #cite-2（无出现序号）：兼容渲染且 target 为 undefined', () => {
    const citation = makeCitation({ ref: 2 });
    const onOpenCitation = vi.fn();
    render(
      <MarkdownRenderer citations={[citation]} onOpenCitation={onOpenCitation}>
        {'正文[2](#cite-2)'}
      </MarkdownRenderer>,
    );
    const chip = screen.getByRole('button', { name: '引用来源 2：测试文档' });
    expect(chip).toHaveTextContent('[2]');
    fireEvent.click(chip);
    expect(onOpenCitation).toHaveBeenCalledWith(citation, undefined);
  });

  it('未传 onOpenCitation（文档预览等场景）：点击仅开合来源弹层', () => {
    const citation = makeCitation();
    render(
      <MarkdownRenderer citations={[citation]}>
        {'正文[1](#cite-1-1)'}
      </MarkdownRenderer>,
    );
    fireEvent.click(screen.getByRole('button', { name: '引用来源 1：测试文档' }));
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('测试文档');
    expect(tooltip).toHaveTextContent('完整 chunk 内容');
  });

  it('悬停 200ms 延迟打开来源弹层', async () => {
    const citation = makeCitation();
    render(
      <MarkdownRenderer citations={[citation]} onOpenCitation={vi.fn()}>
        {'正文[1](#cite-1-1)'}
      </MarkdownRenderer>,
    );
    fireEvent.mouseEnter(
      screen.getByRole('button', { name: '引用来源 1：测试文档' }),
    );
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent('测试文档');
    });
  });
});
