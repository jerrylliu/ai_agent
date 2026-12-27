/**
 * components/Chat/ChatBubble.test.tsx
 *
 * ChatBubble 组件单元测试
 * - 用户消息渲染（文本 + 图片）
 * - AI 消息渲染（Markdown + 知识库标签）
 * - 反馈按钮（复制、点赞、点踩）
 * - 编辑/删除按钮
 * - 消息元信息（时间戳、已读标记、知识库来源）
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ChatBubble from './ChatBubble';
import { getDocumentVersions } from '../../lib/api';
import { openEditorWindow } from '../../lib/window';
import { useToastStore } from '../../stores/toast-store';
import type { CitationItem } from '../../types/session';

/** 模拟角标点击时渲染器回调传入的定位目标（各用例可改） */
const citationMock = vi.hoisted(() => ({
  target: undefined as { span?: unknown; hint?: string | null } | undefined,
}));

/* =====================================================================
 * Mock MarkdownRenderer — 简单透出 children + 引用角标触发按钮
 * ==================================================================*/
vi.mock('@/components/Markdown/MarkdownRenderer', () => ({
  default: ({
    children,
    citations,
    onOpenCitation,
  }: {
    children: string;
    citations?: CitationItem[];
    onOpenCitation?: (citation: CitationItem, target?: unknown) => void;
  }) => (
    <span data-testid="md">
      {children}
      {citations?.[0] && onOpenCitation ? (
        <button
          data-testid="mock-citation-chip"
          type="button"
          onClick={() => onOpenCitation(citations[0], citationMock.target)}
        >
          chip
        </button>
      ) : null}
    </span>
  ),
}));

/* Mock 窗口桥接：引用跳转断言"是否进入编辑器"与载荷 */
vi.mock('../../lib/window', () => ({
  openEditorWindow: vi.fn(),
  openEditorWithContent: vi.fn(),
  isMobileViewport: () => false,
}));

/* =====================================================================
 * Mock lucide-react icons
 * ==================================================================*/
vi.mock('lucide-react', () => ({
  Database: () => <span data-testid="icon-db" />,
  ThumbsUp: () => <span data-testid="icon-up" />,
  ThumbsDown: () => <span data-testid="icon-down" />,
  Loader2: () => <span data-testid="icon-loading" />,
  CheckCheck: () => <span data-testid="icon-check" />,
  RefreshCw: () => <span data-testid="icon-refresh" />,
  AlertTriangle: () => <span data-testid="icon-warning" />,
  Pencil: () => <span data-testid="icon-pencil" />,
  FileText: () => <span data-testid="icon-filetext" />,
  Download: () => <span data-testid="icon-download" />,
  FileCode: () => <span data-testid="icon-filecode" />,
  FileType: () => <span data-testid="icon-filetype" />,
  ExternalLink: () => <span data-testid="icon-external" />,
  FileX: () => <span data-testid="icon-filex" />,
}));

/* =====================================================================
 * Mock API（反馈 + 引用跳转的文档版本检查）
 * ==================================================================*/
vi.mock('../../lib/api', () => ({
  submitFeedback: vi.fn(),
  getDocumentVersions: vi.fn(),
  exportVersion: vi.fn(),
  getDocumentByTitle: vi.fn(),
}));

const defaultProps = {
  message: {
    id: 'msg-1',
    content: 'Hello World',
    role: 'user' as const,
    timestamp: new Date('2025-06-01T12:00:00'),
  },
  prevMessage: undefined,
  currentSessionId: null,
  feedbackState: {},
  onFeedbackStateChange: vi.fn(),
  onCopyToast: vi.fn(),
  onFeedbackToast: vi.fn(),
  onUpdateMessage: vi.fn(),
  onDeleteMessage: vi.fn(),
  onAlert: vi.fn(),
};

describe('ChatBubble', () => {
  /* ====================================================================
   * 用户消息
   * ==================================================================*/
  describe('用户消息', () => {
    it('应渲染用户消息内容', () => {
      render(<ChatBubble {...defaultProps} />);
      expect(screen.getByTestId('md')).toHaveTextContent('Hello World');
    });

    it('用户消息应显示已读标记', () => {
      render(<ChatBubble {...defaultProps} />);
      // 已读标记为 ✓ 字符
      expect(screen.getByText('✓')).toBeInTheDocument();
    });

    it('用户消息应显示编辑和删除按钮', () => {
      render(<ChatBubble {...defaultProps} />);
      // 有编辑和删除的 SVG 图标
      const svgs = document.querySelectorAll('svg');
      expect(svgs.length).toBeGreaterThanOrEqual(2);
    });

    it('应显示图片列表（如果有）', () => {
      const props = {
        ...defaultProps,
        message: {
          ...defaultProps.message,
          images: ['https://example.com/img1.jpg', 'https://example.com/img2.jpg'],
        },
      };

      render(<ChatBubble {...props} />);
      const imgs = document.querySelectorAll('img');
      expect(imgs).toHaveLength(2);
      expect(imgs[0]).toHaveAttribute('src', 'https://example.com/img1.jpg');
      expect(imgs[1]).toHaveAttribute('src', 'https://example.com/img2.jpg');
    });

    it('无图片时不应渲染 img 标签', () => {
      render(<ChatBubble {...defaultProps} />);
      const imgs = document.querySelectorAll('img');
      expect(imgs).toHaveLength(0);
    });
  });

  /* ====================================================================
   * AI 消息
   * ==================================================================*/
  describe('AI 消息', () => {
    const aiProps = {
      ...defaultProps,
      message: {
        ...defaultProps.message,
        role: 'assistant' as const,
        content: '你好，我是 AI 助手',
      },
    };

    it('应渲染 AI 消息内容', () => {
      render(<ChatBubble {...aiProps} />);
      expect(screen.getByTestId('md')).toHaveTextContent('你好，我是 AI 助手');
    });

    it('聊天前处理：引用标注【文档 X】替换为带出现序号的 #cite-N-occ 占位链接（chip 渲染约定）', () => {
      const props = {
        ...aiProps,
        message: {
          ...aiProps.message,
          content: '根据（【文档 2】）所述',
        },
      };
      render(<ChatBubble {...props} />);
      // 序号后缀是该 ref 的出现序号（与服务端 spans.occurrence 同源，句子级定位用）
      expect(screen.getByTestId('md')).toHaveTextContent('[2](#cite-2-1)');
    });

    it('聊天前处理：think 块不出现在渲染内容里', () => {
      const props = {
        ...aiProps,
        message: {
          ...aiProps.message,
          content: '<think>推理</think>最终答案',
        },
      };
      render(<ChatBubble {...props} />);
      expect(screen.getByTestId('md')).toHaveTextContent('最终答案');
      expect(screen.getByTestId('md')).not.toHaveTextContent('推理');
    });

    it('AI 消息应有反馈按钮（复制、点赞、点踩）', () => {
      render(<ChatBubble {...aiProps} />);
      // 应该有 3 个按钮：复制、点赞、点踩
      const buttons = screen.getAllByRole('button');
      const feedbackButtons = buttons.filter(
        (b) =>
          b.getAttribute('title') === '复制内容' ||
          b.getAttribute('title') === '有帮助' ||
          b.getAttribute('title') === '需改进',
      );
      expect(feedbackButtons).toHaveLength(3);
    });

    it('AI 消息不应有已读标记', () => {
      render(<ChatBubble {...aiProps} />);
      expect(screen.queryByText('✓')).toBeNull();
    });

    it('AI 消息不应有编辑/删除按钮', () => {
      render(<ChatBubble {...aiProps} />);
      const buttons = screen.getAllByRole('button');
      const editOrDelete = buttons.filter(
        (b) => !b.getAttribute('title'), // 编辑/删除没有 title 属性
      );
      expect(editOrDelete).toHaveLength(0);
    });
  });

  /* ====================================================================
   * 知识库来源标记
   * ==================================================================*/
  /* ====================================================================
   * AI 输出自检状态（方案 C：草稿态显示）
   * ==================================================================*/
  describe('AI 输出自检状态', () => {
    const reviewBase = {
      ...defaultProps,
      message: {
        ...defaultProps.message,
        role: 'assistant' as const,
        content: '自检测试回答',
      },
    };

    it('draft 时应显示"校验中"标记', () => {
      const props = { ...reviewBase, message: { ...reviewBase.message, reviewStatus: 'draft' as const } };
      render(<ChatBubble {...props} />);
      expect(screen.getByText('校验中')).toBeInTheDocument();
    });

    it('passed 时应显示自检通过徽章（title 提示）', () => {
      const props = { ...reviewBase, message: { ...reviewBase.message, reviewStatus: 'passed' as const } };
      render(<ChatBubble {...props} />);
      expect(screen.getByTitle('已通过 AI 自检')).toBeInTheDocument();
    });

    it('revised 时应显示"已自动修正"徽章', () => {
      const props = { ...reviewBase, message: { ...reviewBase.message, reviewStatus: 'revised' as const } };
      render(<ChatBubble {...props} />);
      expect(screen.getByText('已自动修正')).toBeInTheDocument();
    });

    it('warning 时应显示"自检未通过，仅供参考"徽章', () => {
      const props = { ...reviewBase, message: { ...reviewBase.message, reviewStatus: 'warning' as const } };
      render(<ChatBubble {...props} />);
      expect(screen.getByText('自检未通过，仅供参考')).toBeInTheDocument();
    });

    it('无 reviewStatus 时不应显示任何自检标记', () => {
      render(<ChatBubble {...reviewBase} />);
      expect(screen.queryByText('校验中')).not.toBeInTheDocument();
      expect(screen.queryByTitle('已通过 AI 自检')).not.toBeInTheDocument();
      expect(screen.queryByText('已自动修正')).not.toBeInTheDocument();
      expect(screen.queryByText('自检未通过，仅供参考')).not.toBeInTheDocument();
    });
  });

  /* ====================================================================
   * 知识库来源
   * ==================================================================*/
  describe('知识库来源', () => {
    it('fromKnowledgeBase=true 时应显示知识库标签', () => {
      const props = {
        ...defaultProps,
        message: {
          ...defaultProps.message,
          role: 'assistant' as const,
          fromKnowledgeBase: true,
          contextCount: 5,
        },
      };

      render(<ChatBubble {...props} />);
      expect(screen.getByText('知识库')).toBeInTheDocument();
      expect(screen.getByText('(5条)')).toBeInTheDocument();
    });

    it('fromKnowledgeBase=false 时应不显示知识库标签', () => {
      const props = {
        ...defaultProps,
        message: {
          ...defaultProps.message,
          role: 'assistant' as const,
          fromKnowledgeBase: false,
        },
      };

      render(<ChatBubble {...props} />);
      expect(screen.queryByText('知识库')).toBeNull();
    });

    it('fromKnowledgeBase=true 但 contextCount 为 0 时应不显示数量', () => {
      const props = {
        ...defaultProps,
        message: {
          ...defaultProps.message,
          role: 'assistant' as const,
          fromKnowledgeBase: true,
          contextCount: 0,
        },
      };

      render(<ChatBubble {...props} />);
      // 知识库标签应出现
      expect(screen.getByTestId('icon-db')).toBeInTheDocument();
      // 但不应渲染数量 span（contextCount 为 0 时条件不满足）
      expect(screen.queryByText(/\(\d+条\)/)).toBeNull();
    });
  });

  /* ====================================================================
   * 时间戳
   * ==================================================================*/
  describe('时间戳', () => {
    it('应显示消息时间', () => {
      render(<ChatBubble {...defaultProps} />);
      // formatTime 使用 toLocaleTimeString，有具体的时间字符串
      const timeText = screen.getByText((_, el) => {
        return el?.tagName === 'P' && el.className.includes('text-xs');
      });
      expect(timeText).toBeInTheDocument();
    });
  });

  /* ====================================================================
   * 反馈状态
   * ==================================================================*/
  describe('反馈状态', () => {
    it('positive feedback 状态下点赞按钮应有绿色样式', () => {
      const props = {
        ...defaultProps,
        message: { ...defaultProps.message, role: 'assistant' as const },
        feedbackState: { 'msg-1': 'positive' as const },
      };

      render(<ChatBubble {...props} />);
      const upBtn = screen.getByTitle('有帮助');
      expect(upBtn.className).toContain('text-green-500');
    });

    it('negative feedback 状态下点踩按钮应有红色样式', () => {
      const props = {
        ...defaultProps,
        message: { ...defaultProps.message, role: 'assistant' as const },
        feedbackState: { 'msg-1': 'negative' as const },
      };

      render(<ChatBubble {...props} />);
      const downBtn = screen.getByTitle('需改进');
      expect(downBtn.className).toContain('text-red-500');
    });
  });

  /* ====================================================================
   * 引用溯源跳转（plan 7.1：点击角标 → 载荷 → 编辑器窗口；5.0b 删除边界）
   * ==================================================================*/
  describe('引用跳转与文档删除边界', () => {
    const baseCitation: CitationItem = {
      ref: 1,
      documentId: '12',
      title: '测试文档',
      snippet: '片段预览',
      content: '完整 chunk 原文',
      spans: [
        {
          occurrence: 1,
          quote: '原文片段',
          start: 0,
          end: 4,
          nodeId: 'nnode00000001',
        },
      ],
      versionId: '4',
      locatable: true,
    };

    const citationMsgProps = (citations: CitationItem[]) => ({
      ...defaultProps,
      message: {
        ...defaultProps.message,
        role: 'assistant' as const,
        content: '正文内容',
        citations,
      },
    });

    beforeEach(() => {
      vi.clearAllMocks();
      citationMock.target = { span: baseCitation.spans![0], hint: null };
    });

    it('点击角标（文档未删除）：携带 span/versionId 载荷打开编辑器窗口', async () => {
      vi.mocked(getDocumentVersions).mockResolvedValue([]);
      render(<ChatBubble {...citationMsgProps([baseCitation])} />);
      fireEvent.click(screen.getByTestId('mock-citation-chip'));
      await waitFor(() => expect(openEditorWindow).toHaveBeenCalledTimes(1));
      const [docId, title, , payload] = vi.mocked(openEditorWindow).mock
        .calls[0] as [number, string, unknown, string];
      expect(docId).toBe(12);
      expect(title).toBe('测试文档 - 查看');
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      expect(parsed.v).toBe(2);
      expect(parsed.chunk).toBe('完整 chunk 原文');
      expect(parsed.versionId).toBe('4');
      expect(parsed.span).toMatchObject({
        quote: '原文片段',
        nodeId: 'nnode00000001',
      });
    });

    it('文档已删除（getDocumentVersions 404）：居中提示并中止，不打开编辑器', async () => {
      vi.mocked(getDocumentVersions).mockRejectedValue(new Error('Not Found'));
      const toastSpy = vi.spyOn(
        useToastStore.getState(),
        'showFeedbackToast',
      );
      render(<ChatBubble {...citationMsgProps([baseCitation])} />);
      fireEvent.click(screen.getByTestId('mock-citation-chip'));
      await waitFor(() =>
        expect(toastSpy).toHaveBeenCalledWith(
          '来源文档已删除或无法访问，无法定位原文',
          Math.round(window.innerWidth / 2),
          48,
        ),
      );
      expect(openEditorWindow).not.toHaveBeenCalled();
    });

    it('图片引用：载荷携带 imageIndex 与 anchorSectionText（不带 span）', async () => {
      vi.mocked(getDocumentVersions).mockResolvedValue([]);
      const imageCitation: CitationItem = {
        ...baseCitation,
        kind: 'image',
        imageIndex: 2,
        anchorSectionText: '图表一说明',
      };
      render(<ChatBubble {...citationMsgProps([imageCitation])} />);
      fireEvent.click(screen.getByTestId('mock-citation-chip'));
      await waitFor(() => expect(openEditorWindow).toHaveBeenCalledTimes(1));
      const payload = vi.mocked(openEditorWindow).mock.calls[0][3] as string;
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      expect(parsed.imageIndex).toBe(2);
      expect(parsed.anchorSectionText).toBe('图表一说明');
      expect(parsed.span).toBeUndefined();
    });

    it('"查看原文"入口无 spans 时：载荷退化为 chunk 纯字符串', async () => {
      vi.mocked(getDocumentVersions).mockResolvedValue([]);
      const plainCitation: CitationItem = {
        ...baseCitation,
        spans: undefined,
      };
      render(<ChatBubble {...citationMsgProps([plainCitation])} />);
      fireEvent.click(screen.getByTitle('在编辑器中查看原文档'));
      await waitFor(() => expect(openEditorWindow).toHaveBeenCalledTimes(1));
      const payload = vi.mocked(openEditorWindow).mock.calls[0][3] as string;
      expect(payload).toBe('完整 chunk 原文');
    });

    it('非数字 documentId：静默忽略，不查版本不进编辑器', async () => {
      render(
        <ChatBubble
          {...citationMsgProps([{ ...baseCitation, documentId: 'default' }])}
        />,
      );
      fireEvent.click(screen.getByTestId('mock-citation-chip'));
      await Promise.resolve();
      expect(getDocumentVersions).not.toHaveBeenCalled();
      expect(openEditorWindow).not.toHaveBeenCalled();
    });

    it('locatable=false：参考来源卡不显示"查看原文"入口', () => {
      render(
        <ChatBubble
          {...citationMsgProps([{ ...baseCitation, locatable: false }])}
        />,
      );
      expect(screen.getByText('参考来源（1）')).toBeInTheDocument();
      expect(screen.queryByTitle('在编辑器中查看原文档')).toBeNull();
    });
  });
});
