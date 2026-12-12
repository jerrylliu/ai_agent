/**
 * components/Editor/PreviewPane.test.tsx
 *
 * 只覆盖本次新增的 md 分支（docx/pdf 分支依赖 docx-preview / pdfjs，属于既有行为）：
 * md 预览必须复用服务端 exportVersion('md') 的文本——那是"导出 .md"的同一份字节，
 * 也是"预览 == 导出"的唯一保证；如果这里改成前端自己序列化，测试会失败。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { PreviewPane } from './PreviewPane';

const exportVersion = vi.fn();
vi.mock('@/lib/api', () => ({
  exportVersion: (...args: unknown[]) => exportVersion(...args),
}));

/** MarkdownRenderer 桩：透出 children + 断言 headingIds/lazyCharts/allowRawHtml 已按预览语义开启 */
vi.mock('@/components/Markdown', () => ({
  MarkdownRenderer: ({
    children,
    headingIds,
    lazyCharts,
    allowRawHtml,
  }: {
    children: string;
    headingIds?: boolean;
    lazyCharts?: boolean;
    allowRawHtml?: boolean;
  }) => (
    <div
      data-testid="md"
      data-heading-ids={String(headingIds)}
      data-lazy-charts={String(lazyCharts)}
      data-allow-raw-html={String(allowRawHtml)}
    >
      {children}
    </div>
  ),
}));

describe('PreviewPane（md 网页渲染）', () => {
  beforeEach(() => {
    exportVersion.mockReset();
  });

  it('md：取 exportVersion(…, "md") 的文本并交给 MarkdownRenderer 渲染', async () => {
    exportVersion.mockResolvedValue(
      new Blob(['# 架构总览\n\n正文一段'], { type: 'text/markdown' }),
    );

    render(<PreviewPane kind="md" documentId={7} versionId={42} title="技术架构" />);

    await waitFor(() =>
      expect(screen.getByTestId('md')).toHaveTextContent('# 架构总览'),
    );
    expect(exportVersion).toHaveBeenCalledWith(7, 42, 'md');
    // 目录锚点 + 图表懒渲染：大文档首屏不能一次性渲染 20+ 张图
    const node = screen.getByTestId('md');
    expect(node.dataset.headingIds).toBe('true');
    expect(node.dataset.lazyCharts).toBe('true');
    // raw HTML 按语义渲染（经 sanitize 白名单）：与导出 .md 渲染结果一致
    expect(node.dataset.allowRawHtml).toBe('true');
    // 渲染器是纯渲染（无 sanitize 概念）：文档正文合法包含 DSML 字面量，
    // 任何过滤都会篡改内容（2026-12-12 预览截断事故根因），此处渲染原文
    expect(node.textContent).toBe('# 架构总览\n\n正文一段');
  });

  it('md：导出失败时显示错误提示，不渲染空白容器', async () => {
    exportVersion.mockRejectedValue(new Error('版本不存在'));

    render(<PreviewPane kind="md" documentId={7} versionId={42} />);

    await waitFor(() =>
      expect(screen.getByText(/预览加载失败：版本不存在/)).toBeInTheDocument(),
    );
  });
});
