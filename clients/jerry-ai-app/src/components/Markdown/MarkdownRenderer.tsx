/**
 * MarkdownRenderer - markdown 渲染共享组件（聊天 + 文档预览共用）
 *
 * 为什么提到 components/Markdown：原先它是 Chat 目录下的私有组件，而 md 文档
 * 预览（PreviewPane）需要**与聊天完全一致**的渲染结果（同一份 markdown 源码
 * 不能出现两套渲染差异）。抽成共享组件后，聊天与预览只有样式参数不同，
 * 渲染管线和插件集合完全一致——"预览所见即聊天/导出所得"由结构保证。
 *
 * 能力：
 *   - GFM（表格/任务列表/删除线，remark-gfm）；
 *   - 代码块高亮（react-syntax-highlighter，vscDarkPlus）；
 *   - ```mermaid 渲染为 SVG（可懒渲染 + 结果缓存，大文档首屏只看可见区）；
 *   - ```echarts 渲染为交互式图表；
 *   - RAG 引用角标（【文档 X】→ 可交互 chip）；
 *   - headingIds：给标题生成 id，供文档内目录锚点跳转（仅预览开启）；
 *   - allowRawHtml：渲染 markdown 内嵌的 raw HTML（<details>/<summary>/<kbd> 等，
 *     仅文档预览开启；经 rehype-sanitize 白名单过滤防 XSS）。
 */

import React, { useMemo, useEffect, useRef, useState, useCallback } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { vscDarkPlus } from 'react-syntax-highlighter/dist/esm/styles/prism';
import mermaid from 'mermaid';
import * as echarts from 'echarts';
import { createPortal } from 'react-dom';
import type { CitationItem, CitationSpan } from '@/types/session';

/**
 * 角标点击携带的定位目标（与 ChatBubble 的 CitationAnchorTarget 结构一致）：
 * span = 服务端已验证片段坐标（新消息主路径），hint = 旧消息句子提示兜底
 */
export interface CitationOpenTarget {
  span?: CitationSpan | null;
  hint?: string | null;
}

// ==================== raw HTML 白名单（allowRawHtml 时生效） ====================

/**
 * 文档预览的 raw HTML 消毒 schema（基于 GitHub 同款默认 schema 扩展）。
 *
 * 为什么必须 sanitize：allowRawHtml 开启后用户上传文档里的 <script>、
 * onerror=、javascript: 链接会直达 DOM——文档内容是不可信外部输入，
 * rehype-sanitize 白名单是唯一防线。
 *
 * 相对 defaultSchema 的三处调整：
 *   - tagNames 增加 details/summary（技术文档常见的折叠块，GitHub 也放行）；
 *   - attributes['*'] 增加 id：文档里手写的 <section id="..."> 锚点要保留；
 *   - clobberPrefix 清空（见下方注释）。
 * img/a 的协议白名单 defaultSchema 已内置（http/https + 图片 data:），
 * javascript: 与 data:text/html 天然被剥。
 */
const DOC_SANITIZE_SCHEMA = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), 'details', 'summary'],
  attributes: {
    ...defaultSchema.attributes,
    '*': [...(defaultSchema.attributes?.['*'] ?? []), 'id'],
  },
  // defaultSchema 对 id/name 无条件加 'user-content-' 前缀（防 DOM clobbering），
  // 会让文档里手写的锚点失效（<h2 id="toc-1"> → user-content-toc-1，正文
  // [跳转](#toc-1) 找不到目标）。这里清空前缀；clobbering 的攻击面是
  // id="location" 这类覆盖 window 属性的注入，文档预览为用户自己的文档，
  // 且 script/事件属性/javascript: 已被其余白名单剥除，风险可接受。
  clobberPrefix: '',
} as typeof defaultSchema;

// Mermaid 初始化（只执行一次）
mermaid.initialize({
  startOnLoad: false,
  theme: 'default',
  securityLevel: 'loose',
  fontFamily: 'inherit',
});

let mermaidIdCounter = 0;

/** 已渲染 SVG 缓存（key = mermaid 源码）：滚动来回不重复渲染同一张图 */
const mermaidSvgCache = new Map<string, string>();
/** 缓存条目上限（一张图几十 KB，超限按插入顺序淘汰，防长会话内存膨胀） */
const MERMAID_CACHE_LIMIT = 60;

/** 缓存写入（带容量上限） */
function cacheMermaidSvg(chart: string, svg: string): void {
  if (mermaidSvgCache.size >= MERMAID_CACHE_LIMIT) {
    const oldest = mermaidSvgCache.keys().next().value;
    if (oldest !== undefined) mermaidSvgCache.delete(oldest);
  }
  mermaidSvgCache.set(chart, svg);
}

// ==================== 引用角标（RAG 可验证生成） ====================

/**
 * 正文引用标注（【文档 X】）的渲染约定：
 * 聊天侧在把内容交给本组件前，先用 lib/citation-markdown.prepareChatMarkdown
 * 把标注替换为 markdown 链接占位符 [X](#cite-X-occ)（occ = 该引用第几次出现，
 * 跳过代码围栏）；本组件的 components.a 拦截 `#cite-N[-occ]` 链接渲染为角标
 * chip，citations 提供弹层数据、citationSentences 按序号提供句子提示。
 * 用链接占位符而非直接插 React 组件，是为了保持段落内联结构不被打断（链接是 inline 元素）。
 *
 * 注意：聊天卫生过滤（think 块 / DSML 控制标签清洗，lib/utils.sanitizeMessageContent）
 * 与引用标注替换都是**聊天态前处理**，由 ChatBubble 负责；文档预览直接渲染
 * 原文，不做任何过滤——技术文档正文合法包含 `<｜DSML｜tool_calls>` 这类
 * 字面量，过滤会把未闭合标签之后的全文档截断（2026-12-12 预览截断事故根因）。
 */

/**
 * 引用角标 chip：显示 [X]，悬停弹出来源卡片（title + chunk 全文预览）
 * - 悬停：200ms 弹出来源卡片；chunk 全文（content）按行渲染、限高滚动，
 *   不跳转就能确认"来源是哪一段"
 * - 点击：调用方传入 onOpenCitation 时直接跳转编辑器定位（快速知道来源在
 *   文档哪一部分的主路径）；未传入（文档预览等场景）保持开合弹层
 * - 有 citation 数据：可交互，Portal 弹层复刻 PopupMenu 的边界翻转模式
 * - 无 citation 数据（旧历史消息）：退化为静态灰色上标，不可交互、不报错
 */
const CitationChip: React.FC<{
  refNum: number;
  /** 该角标是其 refNum 的第 occ 次出现（占位链接 #cite-X-occ 中的序号），
   *  用于绑定服务端 span（已验证片段坐标）或旧消息句子提示 */
  occ?: number;
  /** 引用类型（plan 4.5）：'image' = 图片角标（#cite-img-N-occ 链接），
   *  查找引用条目按 kind 匹配（【文档 3】与【图片 3】编号并存不冲突）；
   *  缺省 'doc' 兼容旧数据（历史引用无 kind 字段按 doc 处理） */
  kind?: 'doc' | 'image';
  citations?: CitationItem[];
  citationSentences?: Record<string, string>;
  onOpenCitation?: (citation: CitationItem, target?: CitationOpenTarget) => void;
}> = React.memo(
  ({ refNum, occ, kind = 'doc', citations, citationSentences, onOpenCitation }) => {
    const [open, setOpen] = useState(false);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const cardRef = useRef<HTMLDivElement>(null);
    const [cardStyle, setCardStyle] = useState<React.CSSProperties>({});
    const hoverTimerRef = useRef<number | null>(null);

    // 弹层定位：锚定 chip，边界翻转（与 popup-menu.tsx 同一套策略）
    const computePosition = useCallback(() => {
      if (!triggerRef.current) return;
      const rect = triggerRef.current.getBoundingClientRect();
      const GAP = 6;
      const CARD_W = 280;
      // 高度估算用于翻转判定：全文预览（max-h-40=160px + 标题区）比纯 snippet 卡片高
      const CARD_H = 230;

      let top = rect.bottom + GAP;
      let left = rect.left;
      // 垂直翻转：底部放不下时弹到 chip 上方
      if (top + CARD_H > window.innerHeight) {
        top = rect.top - CARD_H - GAP;
      }
      // 水平边界
      if (left < 4) left = 4;
      if (left + CARD_W > window.innerWidth - 4) {
        left = window.innerWidth - CARD_W - 4;
      }
      if (top < 4) top = 4;

      setCardStyle({
        position: 'fixed',
        top,
        left,
        zIndex: 9999,
        width: CARD_W,
      });
    }, []);

    // 悬停打开（200ms 延迟防误触）/ 离开关闭（150ms 延迟允许移入弹层）
    const openWithDelay = useCallback(() => {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
      }
      hoverTimerRef.current = window.setTimeout(() => {
        computePosition();
        setOpen(true);
      }, 200);
    }, [computePosition]);

    const closeWithDelay = useCallback(() => {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
      }
      hoverTimerRef.current = window.setTimeout(() => {
        setOpen(false);
      }, 150);
    }, []);

    useEffect(() => {
      if (!open) return;
      // 弹层打开期间：点击外部 / Escape 关闭
      const handleClickOutside = (e: MouseEvent) => {
        const target = e.target as Node;
        if (
          triggerRef.current?.contains(target) ||
          cardRef.current?.contains(target)
        ) {
          return;
        }
        setOpen(false);
      };
      const handleKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setOpen(false);
      };
      document.addEventListener('mousedown', handleClickOutside);
      document.addEventListener('keydown', handleKeyDown);
      return () => {
        document.removeEventListener('mousedown', handleClickOutside);
        document.removeEventListener('keydown', handleKeyDown);
      };
    }, [open]);

    useEffect(() => {
      return () => {
        // 卸载时清理悬停定时器，避免内存泄漏
        if (hoverTimerRef.current !== null) {
          window.clearTimeout(hoverTimerRef.current);
        }
      };
    }, []);

    // kind 感知查找（plan 4.5）：图片引用与文档引用编号并存（都是 1 起），
    // 必须按 kind 区分；旧数据无 kind 字段按 doc（?? 'doc'）处理，行为不变
    const citation = citations?.find(
      (c) => c.ref === refNum && (c.kind ?? 'doc') === kind,
    );

    // 无数据退化：静态上标（历史消息中没有 citations 富化数据）
    // 注意：此分支必须位于所有 hooks 之后，否则 hooks 调用顺序会因条件渲染而错乱
    if (!citation) {
      return (
        <sup
          className="mx-0.5 text-[10px] leading-none text-gray-400 dark:text-slate-500 select-none"
          title={kind === 'image' ? `引用图片 ${refNum}` : `引用文档 ${refNum}`}
        >
          {kind === 'image' ? `[图${refNum}]` : `[${refNum}]`}
        </sup>
      );
    }

    // 全文预览内容：新消息带 chunk 全文，旧数据退化为 snippet
    const previewText = citation.content ?? citation.snippet;
    // 服务端校验状态仅用于"定位线索是否已验证"的元信息，不再作为能否点击的闸门：
    // 服务端没校验出原句时，点击仍会打开编辑器，由前端按当前文档内容隐藏搜索定位
    // （章节标题 → 回答句逐字 → 段落语义），并给出分层反馈。
    // 引用协议 v3：同一 ref 多次出现各自校验，个别 occurrence 未通过只影响该角标
    // （unlocatableOccurrences），其余角标仍直接用各自已验证 span。
    const occurrenceUnlocatable =
      occ !== undefined &&
      citation.unlocatableOccurrences?.includes(occ) === true;
    const serverLocatable =
      citation.locatable !== false && !occurrenceUnlocatable;
    // 句子级定位线索：已验证 span（服务端坐标）作为快路径；无论是否有 span，
    // 当前 occurrence 的回答句都作为前端编辑器搜索兜底线索传入。
    // 同一角标各自取自己的句子，避免同一 ref 多次出现共用一句。
    const span =
      occ !== undefined
        ? citation.spans?.find((s) => s.occurrence === occ)
        : undefined;
    const sentenceHint =
      occ !== undefined ? citationSentences?.[`${refNum}-${occ}`] : undefined;
    const anchorTarget: CitationOpenTarget | undefined =
      span || sentenceHint
        ? { span: span ?? null, hint: sentenceHint ?? null }
        : undefined;
    // 图片引用仍以服务端可定位为准（无图片锚点线索时不能乱跳）；
    // 文本引用始终允许打开编辑器——即使服务端未校验出 span，前端也会搜索并反馈
    const isImageCitation = kind === 'image';
    const canOpenEditor =
      !!onOpenCitation && (!isImageCitation || serverLocatable);
    // 可跳转状态用正常蓝色（服务端未精确校验也只是需要前端搜索，不是错误）；
    // 仅不可跳转的图片引用保留琥珀色静态态
    const chipColorClass = canOpenEditor
      ? open
        ? 'bg-blue-100 dark:bg-blue-900/60 text-blue-700 dark:text-blue-300'
        : 'bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 hover:bg-blue-100 dark:hover:bg-blue-900/60'
      : 'bg-amber-100 dark:bg-amber-950/50 text-amber-700 dark:text-amber-400';

    return (
      <>
        <button
          ref={triggerRef}
          type="button"
          // 气泡内嵌在 markdown 流里，阻止点击冒泡触发消息层行为
          onClick={(e) => {
            e.stopPropagation();
            // 主路径：点击角标直接跳编辑器定位（用户"快速知道来源在哪"的核心动作）；
            // span 与回答句 hint 同时传出——服务端坐标优先，失配时编辑器自动搜索兜底
            if (canOpenEditor) {
              setOpen(false);
              onOpenCitation?.(citation, anchorTarget);
              return;
            }
            // 不可跳转（如无图片锚点的图片引用）或未提供跳转回调（文档预览等场景）
            // → 保持原有开合弹层；触屏/未 hover 直接点击时也要定位弹层
            if (!open) {
              computePosition();
            }
            setOpen((prev) => !prev);
          }}
          onMouseEnter={openWithDelay}
          onMouseLeave={closeWithDelay}
          className={`citation-chip inline-flex items-center align-super mx-0.5 px-1 rounded text-[10px] leading-none font-medium select-none transition-colors ${chipColorClass}`}
          title={
            serverLocatable
              ? citation.title
              : `${citation.title}（未校验到精确原句，点击将在文档中自动搜索定位）`
          }
          aria-label={`引用来源 ${kind === 'image' ? '图' : ''}${refNum}：${citation.title}`}
        >
          {kind === 'image' ? `[图${refNum}]` : `[${refNum}]`}
        </button>
        {open &&
          createPortal(
            <div
              ref={cardRef}
              className="rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-3"
              style={cardStyle}
              role="tooltip"
              onMouseEnter={() => {
                if (hoverTimerRef.current !== null) {
                  window.clearTimeout(hoverTimerRef.current);
                }
              }}
              onMouseLeave={closeWithDelay}
            >
              <div className="flex items-start gap-1.5">
                <span className="citation-chip shrink-0 mt-0.5 inline-flex items-center px-1 rounded bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 text-[10px] font-medium">
                  {kind === 'image' ? `[图${refNum}]` : `[${refNum}]`}
                </span>
                {/* min-w-0 + break-all：长文档名/URL 不得撑破弹框（flex 子项默认 min-width:auto 会被长单词撑开）；两行截断，完整名悬停可见 */}
                <span
                  className="citation-glow min-w-0 text-xs font-medium leading-4 break-all line-clamp-2"
                  title={citation.title}
                >
                  {citation.title}
                </span>
              </div>
              {/* 服务端未校验到精确原句：不再是"失败"警告，提示点击后会搜索定位 */}
              {!serverLocatable && (
                <p className="mt-1.5 rounded bg-sky-50 dark:bg-sky-950/40 px-1.5 py-1 text-[10px] leading-4 text-sky-700 dark:text-sky-300">
                  未校验到精确原句；点击角标会在打开文档后自动搜索并定位对应内容。
                </p>
              )}
              {/* 全文预览：chunk 全文按行渲染（表格类 CSV 行可读），限高滚动防长文撑爆屏幕；
                  旧数据无 content 时为 120 字 snippet（max-h-24 原口径） */}
              <p
                className={`mt-1.5 text-xs text-muted-foreground leading-relaxed break-words overflow-y-auto whitespace-pre-line ${
                  citation.content ? 'max-h-40' : 'max-h-24'
                }`}
              >
                {previewText}
              </p>
            </div>,
            document.body,
          )}
      </>
    );
  },
);
CitationChip.displayName = 'CitationChip';

interface MarkdownRendererProps {
  children: string;
  className?: string;
  /**
   * RAG 引用来源列表（citations SSE 事件 / 历史消息富化）。
   * 非空时正文中的【文档 X】标注渲染为可点击角标；为空时角标退化为静态样式。
   */
  citations?: CitationItem[];
  /**
   * 句子提示映射（聊天态由 ChatBubble 的 prepareChatMarkdown 产出）：
   * key = `${refNum}-${occurrence}`（占位链接 #cite-X-occ 中的序号），value =
   * 该角标所在的句子。作为编辑器定位搜索线索：citation.spans 存在时优先用
   * 服务端已验证片段坐标；服务端失配或旧消息无 spans 时，编辑器按该句自动搜索定位。
   */
  citationSentences?: Record<string, string>;
  /**
   * 角标点击跳转回调（聊天态由 ChatBubble 传入）：点击角标直接打开编辑器
   * 定位到来源（span 坐标优先，hint 句子提示兜底，均无则 chunk 级范围）。
   * 未传入（文档预览等场景）时角标点击仅开合弹层。
   */
  onOpenCitation?: (
    citation: CitationItem,
    target?: CitationOpenTarget,
  ) => void;
  /**
   * 给标题生成 id（slug）：文档预览里正文自带的目录链接 [标题](#标题) 才能跳转。
   * 聊天态不开（消息内锚点没有意义，且会给 DOM 加无用 id）。
   */
  headingIds?: boolean;
  /**
   * 图表懒渲染：进入视口附近才真正调用 mermaid.render。
   * 大文档（实测 23 张图）一次性渲染会阻塞首屏数秒，预览必须开。
   */
  lazyCharts?: boolean;
  /**
   * 渲染 markdown 内嵌 raw HTML（<details>/<summary>/<kbd> 等）。
   *
   * 有意让聊天与预览分叉：文档预览开（用户自己的文档，HTML 按语义渲染，
   * 与导出 .md 的渲染结果一致）；聊天不开——模型输出的 HTML 字面量应
   * 当普通文本看，且聊天内容不可信。开启时经 rehype-sanitize 白名单
   * 消毒（DOC_SANITIZE_SCHEMA），<script>/事件属性/javascript: 一律剥离。
   */
  allowRawHtml?: boolean;
}

/**
 * React children → 纯文本（标题 id 用）。
 * react-markdown 传给自定义组件的 children 是 React 节点树（可能含 inline code
 * 等元素），必须递归取文本才能得到与源码一致的标题文本。
 */
function childrenToText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(childrenToText).join('');
  if (React.isValidElement(node)) {
    return childrenToText((node.props as { children?: React.ReactNode }).children);
  }
  return '';
}

/**
 * 标题文本 → 锚点 id（类 GitHub slug）：小写、空白转连字符、保留中英文与数字。
 *
 * 刻意不做重名去重计数：同一标题出现两次时共用同一个 id（跳转到第一次出现），
 * 换来的是"渲染是纯函数"——React 重渲染不会因计数顺序变化而改变 id，
 * 与正文里手写的目录链接始终能对上。
 */
function headingSlug(text: string): string {
  const slug = text
    .trim()
    .toLowerCase()
    .replace(/[\s]+/g, '-')
    .replace(/[^\p{L}\p{N}_-]+/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'section';
}

/**
 * Mermaid 图表渲染组件
 * 将 Mermaid 代码渲染为 SVG
 *
 * @param lazy 懒渲染：先用同高占位撑住布局，滚动到视口附近才真正渲染
 */
const MermaidBlock: React.FC<{ chart: string; lazy?: boolean }> = React.memo(
  ({ chart, lazy = false }) => {
    const containerRef = useRef<HTMLDivElement>(null);
    const [svg, setSvg] = React.useState<string>('');
    const [error, setError] = React.useState<string>('');
    /** 是否已进入视口（非懒模式直接置 true） */
    const [visible, setVisible] = React.useState<boolean>(!lazy);

    // 懒渲染：IntersectionObserver 提前 600px 触发，滚动时基本无感
    useEffect(() => {
      if (visible) return;
      const el = containerRef.current;
      if (!el || typeof IntersectionObserver === 'undefined') {
        setVisible(true);
        return;
      }
      const observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            setVisible(true);
            observer.disconnect();
          }
        },
        { rootMargin: '600px 0px' },
      );
      observer.observe(el);
      return () => observer.disconnect();
    }, [visible]);

    useEffect(() => {
      // 空内容防御（生产案例 2026-11-19）：工具失败后模型可能复述空 ```mermaid
      // 块，mermaid.render 对空串必抛错，会渲染出红色错误框。空块直接不渲染。
      if (!chart.trim()) {
        setSvg('');
        setError('');
        return;
      }
      // 懒渲染未进入视口 / 缓存命中：不发渲染请求
      const cached = mermaidSvgCache.get(chart);
      if (cached) {
        setSvg(cached);
        setError('');
        return;
      }
      if (!visible) return;
      let cancelled = false;
      const renderChart = async () => {
        try {
          const id = `mermaid-${++mermaidIdCounter}`;
          const { svg: renderedSvg } = await mermaid.render(id, chart);
          if (!cancelled) {
            setSvg(renderedSvg);
            setError('');
            cacheMermaidSvg(chart, renderedSvg);
          }
        } catch (err: any) {
          if (!cancelled) {
            setError(err?.message || 'Mermaid 渲染失败');
            setSvg('');
          }
        }
      };
      renderChart();
      return () => {
        cancelled = true;
      };
    }, [chart, visible]);

    // 空 mermaid 块不渲染任何占位：若不在渲染期拦截，effect 跳过渲染后 svg 恒为空，
    // 会命中下方的 "!svg" 分支永远显示"正在渲染..."脉冲占位（比空框更糟）
    if (!chart.trim()) {
      return null;
    }

    if (error) {
      return (
        <div className="mt-2 mb-4 p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg">
          <p className="text-sm text-red-600 dark:text-red-400">思维导图渲染失败</p>
          <pre className="mt-1 text-xs text-red-500 dark:text-red-300 overflow-x-auto">{chart}</pre>
        </div>
      );
    }

    if (!svg) {
      // 懒渲染占位：固定高度避免滚动时布局跳动（图片渲染完成后高度按实际内容）
      return (
        <div
          ref={containerRef}
          className={`mt-2 mb-4 p-4 bg-gray-50 dark:bg-slate-800 rounded-lg ${
            visible ? 'animate-pulse' : ''
          }`}
          style={{ minHeight: 120 }}
        >
          <p className="text-sm text-gray-400">
            {visible ? '正在渲染思维导图...' : '图表将在滚动到可见区域时渲染'}
          </p>
        </div>
      );
    }

    return (
      <div
        ref={containerRef}
        className="mt-2 mb-4 p-4 bg-white dark:bg-slate-800 rounded-lg border border-gray-200 dark:border-slate-600 overflow-x-auto"
        style={{ maxWidth: '100%' }}
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    );
  },
);
MermaidBlock.displayName = 'MermaidBlock';

/**
 * ECharts 交互式图表渲染组件
 * 将 ECharts JSON 配置渲染为交互式图表
 */
const EChartsBlock: React.FC<{ optionJson: string }> = React.memo(({ optionJson }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const [error, setError] = React.useState<string>('');

  // 空 option 判定放在渲染期同步计算（useMemo）：若放 useEffect + state，
  // state 在 paint 后才生效，空块会先闪现一帧空容器再消失。
  // 空 option 防御（生产案例 2026-11-19）：图表工具失败后模型可能复述空的
  // ```echarts {} 块，不防御会被渲染成 368px 高的大空白框。没有任何可渲染
  // 数据（series/xAxis.data/dataset.source 均为空）时直接不渲染。
  // 注意 series 可能是单个对象（ECharts 允许非数组形式），不能只判 Array
  const isEmpty = React.useMemo(() => {
    try {
      const o = JSON.parse(optionJson);
      if (!o || typeof o !== 'object' || Array.isArray(o)) return true;
      const hasSeries =
        (Array.isArray(o.series) && o.series.length > 0) ||
        (!Array.isArray(o.series) &&
          typeof o.series === 'object' &&
          o.series !== null);
      const hasXAxisData =
        Array.isArray(o.xAxis?.data) && o.xAxis.data.length > 0;
      const hasDatasetSource =
        Array.isArray(o.dataset?.source) && o.dataset.source.length > 0;
      return !hasSeries && !hasXAxisData && !hasDatasetSource;
    } catch {
      // JSON 解析失败不算空块：交给 effect 的 catch 走错误展示分支
      return false;
    }
  }, [optionJson]);

  useEffect(() => {
    // 空块：容器不会挂载（渲染期直接 return null），这里只负责释放旧实例
    if (isEmpty) {
      chartRef.current?.dispose();
      chartRef.current = null;
      return;
    }
    if (!containerRef.current) return;

    // ResizeObserver 在 window resize 之外补充"容器级"自适应：
    // 消息气泡宽度会随流式渲染/侧栏开合/软键盘弹出而变化，window resize 覆盖不到这些场景，
    // 不 resize 会导致 canvas 与容器尺寸脱节（手机端图表畸形的主因之一）
    let resizeObserver: ResizeObserver | null = null;

    try {
      const option = JSON.parse(optionJson);
      // 窄屏防御：多个系列名的图例挤一行必然互相重叠（真机截图复现），
      // 容器宽度不足 480px 且模型未显式指定图例模式时，降级为滚动图例
      if (
        containerRef.current.clientWidth < 480 &&
        option.legend &&
        !option.legend.type
      ) {
        option.legend.type = 'scroll';
      }
      if (!chartRef.current) {
        chartRef.current = echarts.init(containerRef.current);
        resizeObserver = new ResizeObserver(() => {
          chartRef.current?.resize();
        });
        resizeObserver.observe(containerRef.current);
      }
      chartRef.current.setOption(option, true);
      setError('');
    } catch (err: any) {
      setError(err?.message || 'ECharts 渲染失败');
    }

    const handleResize = () => {
      chartRef.current?.resize();
    };
    window.addEventListener('resize', handleResize);

    return () => {
      window.removeEventListener('resize', handleResize);
      resizeObserver?.disconnect();
    };
  }, [optionJson, isEmpty]);

  useEffect(() => {
    return () => {
      chartRef.current?.dispose();
      chartRef.current = null;
    };
  }, []);

  // 空 echarts 块不渲染任何占位，避免聊天流中出现大空白框
  if (isEmpty) {
    return null;
  }

  if (error) {
    return (
      <div className="mt-2 mb-4 p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg">
        <p className="text-sm text-red-600 dark:text-red-400">图表渲染失败</p>
        <pre className="mt-1 text-xs text-red-500 dark:text-red-300 overflow-x-auto">{optionJson}</pre>
      </div>
    );
  }

  return (
    <div className="mt-2 mb-4 p-4 bg-white dark:bg-slate-800 rounded-lg border border-gray-200 dark:border-slate-600">
      {/* padding 必须放在外层：echarts.init 按 clientWidth（含 padding）确定 canvas 尺寸，
          若直接在有内边距的容器上初始化，canvas 会比可视内容区宽出左右 padding、
          底部同理，右/下边缘被裁掉（手机端窄屏下尤其明显） */}
      <div ref={containerRef} style={{ width: '100%', height: '368px' }} />
    </div>
  );
});
EChartsBlock.displayName = 'EChartsBlock';

/** 代码块 / 行内代码渲染（mermaid、echarts 分流到图表组件） */
const CodeBlock: React.FC<any> = React.memo(
  ({ inline, className, children, lazyCharts }) => {
    const match = /language-(\w+)/.exec(className || '');
    const language = match ? match[1] : '';
    const codeContent = String(children).replace(/\n$/, '');

    // Mermaid 代码块：渲染为思维导图/流程图
    if (!inline && language === 'mermaid') {
      return <MermaidBlock chart={codeContent} lazy={lazyCharts} />;
    }

    // ECharts 代码块：渲染为交互式图表
    if (!inline && language === 'echarts') {
      return <EChartsBlock optionJson={codeContent} />;
    }

    return !inline && match ? (
      <div className="mt-2 mb-4 rounded-lg overflow-x-auto max-w-full cyberpunk-codeblock">
        <SyntaxHighlighter
          style={vscDarkPlus}
          language={language}
          PreTag="div"
          wrapLines={true}
          showLineNumbers={false}
          codeTagProps={{
            style: {
              fontSize: '14px',
              lineHeight: '1.5',
              whiteSpace: 'pre',
            },
          }}
          customStyle={{
            margin: 0,
            padding: '12px',
            borderRadius: '6px',
          }}
        >
          {codeContent}
        </SyntaxHighlighter>
      </div>
    ) : (
      <code className={`${className} break-all bg-gray-100 dark:bg-slate-700 px-1.5 py-0.5 rounded text-sm`}>{children}</code>
    );
  },
);
CodeBlock.displayName = 'CodeBlock';

const MarkdownRenderer: React.FC<MarkdownRendererProps> = React.memo(
  ({ children, className, citations, citationSentences, onOpenCitation, headingIds = false, lazyCharts = false, allowRawHtml = false }) => {
    // 渲染器是**纯渲染**：不做任何内容过滤/替换。聊天态的卫生过滤与引用
    // 标注替换由 ChatBubble.prepareChatMarkdown 前处理（见上方约定注释）；
    // 文档预览直接渲染原文，保证与导出的 .md 内容一致。
    const content = children;

    // 标题 id：仅在需要目录锚点时生成（聊天态不加，避免给 DOM 添无用 id）
    const headingProps = useCallback(
      (text: React.ReactNode) =>
        headingIds ? { id: headingSlug(childrenToText(text)) } : {},
      [headingIds],
    );

    /** 代码块需要知道是否懒渲染图表：components 是静态对象，用闭包传下去 */
    const codeComponent = useMemo(
      () =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        function CodeWithLazyCharts(props: any) {
          return <CodeBlock {...props} lazyCharts={lazyCharts} />;
        },
      [lazyCharts],
    );

    // raw HTML 插件链：仅文档预览开启（allowRawHtml）。remarkGfm 解析后
    // rehype-raw 把内嵌 HTML 解析进 hast 树，rehype-sanitize 按白名单消毒
    // （schema 见 DOC_SANITIZE_SCHEMA 注释）。插件数组 memo 化：大文档
    // 高频重渲染时避免 react-markdown 重复走插件初始化。
    // 类型取自 ReactMarkdown 的 rehypePlugins prop（unified 不是前端直接
    // 依赖，不能直接 import PluggableList；从组件 props 反推零新增依赖）。
    type RehypePlugins = React.ComponentProps<typeof ReactMarkdown>['rehypePlugins'];
    const rehypePlugins = useMemo<RehypePlugins>(
      () =>
        allowRawHtml
          ? [[rehypeRaw], [rehypeSanitize, DOC_SANITIZE_SCHEMA]]
          : [],
      [allowRawHtml],
    );

    return (
      <div className={`min-w-0 ${className || ''}`} style={{ maxWidth: '100%', wordBreak: 'break-word', overflowWrap: 'break-word' }}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={rehypePlugins}
          components={{
            code: codeComponent,
            img: ({ src, alt }) => (
              <img
                src={src}
                alt={alt || '图片'}
                style={{
                  maxWidth: '100%',
                  maxHeight: '300px',
                  objectFit: 'contain',
                  borderRadius: '8px',
                  margin: '8px 0',
                  display: 'block'
                }}
              />
            ),
            a: ({ href, ...props }) => {
              // 引用角标占位链接（transformCitationMarkers 产出）：渲染为 CitationChip。
              // -occ 后缀为出现序号（同一引用第 n 次出现），旧格式 #cite-X 无序号兼容；
              // img- 前缀为图片角标命名空间（#cite-img-N-occ，plan 4.5），kind 随之传给
              // CitationChip 做 kind 感知的引用条目查找
              const citeMatch =
                typeof href === 'string'
                  ? /^#cite-(?:(img)-)?(\d+)(?:-(\d+))?$/.exec(href)
                  : null;
              if (citeMatch) {
                return (
                  <CitationChip
                    refNum={Number(citeMatch[2])}
                    occ={citeMatch[3] ? Number(citeMatch[3]) : undefined}
                    kind={citeMatch[1] === 'img' ? 'image' : 'doc'}
                    citations={citations}
                    citationSentences={citationSentences}
                    onOpenCitation={onOpenCitation}
                  />
                );
              }
              return (
                <a
                  {...props}
                  href={href}
                  className="text-blue-500 hover:text-blue-600 dark:text-blue-400 dark:hover:text-blue-300 underline"
                  target="_blank"
                  rel="noopener noreferrer"
                />
              );
            },
            blockquote: ({ children }) => (
              <blockquote className="border-l-4 border-gray-300 dark:border-slate-500 pl-4 italic text-gray-600 dark:text-gray-300 my-4">
                {children}
              </blockquote>
            ),
            // 标题 id：手写 id（raw HTML 经 sanitize 保留的 id）优先于自动锚点；
            // markdown 语法标题无手写 id，走 headingProps 自动生成
            h1: ({ children, id }: { children?: React.ReactNode; id?: string }) => (
              <h1
                id={id ?? headingProps(children).id}
                className="text-2xl font-bold mt-6 mb-3 scroll-mt-4"
              >
                {children}
              </h1>
            ),
            h2: ({ children, id }: { children?: React.ReactNode; id?: string }) => (
              <h2
                id={id ?? headingProps(children).id}
                className="text-xl font-bold mt-5 mb-2 scroll-mt-4"
              >
                {children}
              </h2>
            ),
            h3: ({ children, id }: { children?: React.ReactNode; id?: string }) => (
              <h3
                id={id ?? headingProps(children).id}
                className="text-lg font-bold mt-4 mb-2 scroll-mt-4"
              >
                {children}
              </h3>
            ),
            h4: ({ children, id }: { children?: React.ReactNode; id?: string }) => (
              <h4
                id={id ?? headingProps(children).id}
                className="text-base font-bold mt-4 mb-2 scroll-mt-4"
              >
                {children}
              </h4>
            ),
            ul: ({ children }) => (
              <ul className="list-disc pl-5 space-y-1 my-2">{children}</ul>
            ),
            ol: ({ children }) => (
              <ol className="list-decimal pl-5 space-y-1 my-2">{children}</ol>
            ),
            p: ({ children }) => (
              <p className="my-2">{children}</p>
            ),
            table: ({ children }) => (
              <div className="overflow-x-auto my-4 max-w-full">
                <table className="border-collapse w-full">
                  {children}
                </table>
              </div>
            ),
            th: ({ children }) => (
              <th className="border border-gray-300 dark:border-slate-500 px-4 py-2 bg-gray-100 dark:bg-slate-700 font-bold text-left whitespace-nowrap">
                {children}
              </th>
            ),
            td: ({ children }) => (
              <td className="border border-gray-300 dark:border-slate-500 px-4 py-2 whitespace-nowrap">
                {children}
              </td>
            ),
          }}
        >
          {content}
        </ReactMarkdown>
      </div>
    );
  },
);
MarkdownRenderer.displayName = 'MarkdownRenderer';

export default MarkdownRenderer;
