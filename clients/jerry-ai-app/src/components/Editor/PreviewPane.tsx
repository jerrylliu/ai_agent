/**
 * PreviewPane - 文档预览组件（方案三第二步：原模原样查看）
 *
 * 双标签（编辑/预览）中的预览态渲染器，按文件类型分流：
 * - md：走**网页渲染**（与聊天同一个 MarkdownRenderer）——服务端 exportVersion
 *   的 md 出口由 document.contentJson 反序列化得到 markdown，预览直接渲染这份
 *   文本，与"导出 .md"下载到的是**同一份字节**，所见即所得由数据源保证；
 *   跟随应用主题（非固定白纸），标题带锚点 id 支持正文目录跳转，
 *   图表懒渲染（大文档首屏只渲染可见区）；
 * - docx：exportVersion 现取最新内容生成 docx Blob（编辑保存后即所见），
 *   docx-preview 按原始 OOXML 渲染（字体/表格边框/页面布局原样）；
 * - pdf：版本原始 fileUrl 经 pdfjs-dist 按页渲染 canvas（版面分毫不差；
 *   PDF 编辑不改动原始字节，fileUrl 即最新内容）。
 *
 * 渲染纪律：
 * - docx/pdf 每次挂载/文件变更只渲染一次；组件卸载与重渲染前清理 DOM 与 pdf.js
 *   资源，防止 canvas 泄漏（pdfjs 的 worker/page 组件必须显式 destroy）；
 * - md 走 React 渲染树，不碰 innerHTML（会被 React 的重渲染逻辑打架）。
 */

import { useEffect, useRef, useState } from 'react';
import { Loader2, FileWarning } from 'lucide-react';
import { exportVersion } from '../../lib/api';
import { MarkdownRenderer } from '@/components/Markdown';

export type PreviewKind = 'docx' | 'pdf' | 'md';

interface PreviewPaneProps {
  kind: PreviewKind;
  /** 文档 ID 与版本 ID：docx 走 exportVersion 现取最新内容 */
  documentId: number;
  versionId: number;
  /** PDF 原始文件 URL（版本 fileUrl，服务端 /files/ 静态服务） */
  pdfUrl?: string;
  /** 预览标题（docx 渲染容器标注用） */
  title?: string;
}

/**
 * 预览容器内的点击拦截（docx 分支用）。
 *
 * 根因：docx-preview 把文档内部超链接（静态目录的 `#_Toc...` 锚点）渲染成
 * 真实的 <a href="#...">，点击会改写 window.location.hash——应用是 hash 路由，
 * hash 不匹配 editor 路由时 App 直接切回聊天页（"点目录跳到聊天界面"的事故）。
 * 拦截后改为在预览容器内滚动到对应书签，跳转语义保留、路由不被污染。
 */
function handlePreviewClick(e: React.MouseEvent<HTMLDivElement>) {
  const anchor = (e.target as HTMLElement).closest('a');
  if (!anchor) return;
  const href = anchor.getAttribute('href') || '';
  if (href.startsWith('#')) {
    // 内部锚点：阻止 hash 导航，改为容器内滚动定位
    e.preventDefault();
    e.stopPropagation();
    const container = e.currentTarget;
    let id = href.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {
      /* 保留原值：非法编码串按原文匹配 */
    }
    const target =
      container.querySelector<HTMLElement>(
        `[id="${CSS.escape(id)}"]`,
      ) ??
      container.querySelector<HTMLElement>(
        `[name="${CSS.escape(id)}"]`,
      );
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    return;
  }
  // 外部相对链接（非 http/blob）：同样防止意外路由/导航，统一拦下
  if (!/^(https?:|blob:|data:)/i.test(href)) {
    e.preventDefault();
    e.stopPropagation();
  }
}

export function PreviewPane({
  kind,
  documentId,
  versionId,
  pdfUrl,
  title,
}: PreviewPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  /** 放大查看的图片地址（点击预览里的图片打开，图表类内容靠它看细节） */
  const [zoomSrc, setZoomSrc] = useState<string | null>(null);
  /**
   * md 预览文本：直接取服务端 exportVersion 的 md 出口（与"导出 .md"同一份字节）。
   * 不在前端做 tiptap→markdown 转换——那会形成第二套序列化实现，
   * "预览与导出一模一样"就只剩口头承诺。
   */
  const [mdText, setMdText] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    // pdf.js 渲染任务的清理句柄（闭包内持有，unmount 时销毁）
    let cleanupPdf: (() => void) | null = null;

    const render = async () => {
      setLoading(true);
      setErrorMsg(null);

      // md：取 markdown 文本，交给 React 渲染（不碰 innerHTML，避免与 React 打架）
      if (kind === 'md') {
        setMdText(null);
        try {
          const blob = await exportVersion(documentId, versionId, 'md');
          if (cancelled) return;
          const text = await blob.text();
          if (!cancelled) setMdText(text);
        } catch (err: unknown) {
          if (!cancelled) {
            const message = err instanceof Error ? err.message : String(err);
            setErrorMsg(`预览加载失败：${message}`);
          }
        } finally {
          if (!cancelled) setLoading(false);
        }
        return;
      }

      const container = containerRef.current;
      if (!container) return;
      container.innerHTML = '';

      try {
        if (kind === 'docx') {
          // 动态 import：docx-preview 只在预览态加载（首屏不付代价）
          const { renderAsync } = await import('docx-preview');
          const blob = await exportVersion(documentId, versionId, 'docx');
          if (cancelled) return;
          await renderAsync(blob, container, undefined, {
            // 跟随主题：预览容器自身有背景，文档白底更接近 Word 观感
            inWrapper: true,
            ignoreWidth: false,
            ignoreHeight: false,
            breakPages: true,
            useBase64URL: true,
          });
        } else {
          // PDF：pdfjs 按页渲染 canvas
          const pdfjs = await import('pdfjs-dist');
          // Vite 打包 worker：显式指向本地副本（避免 CDN 依赖）
          pdfjs.GlobalWorkerOptions.workerSrc = new URL(
            'pdfjs-dist/build/pdf.worker.min.mjs',
            import.meta.url,
          ).toString();
          if (!pdfUrl) throw new Error('缺少 PDF 文件地址');
          // 新版 pdfjs：destroy 挂在 loadingTask 上（文档代理不再暴露）
          const loadingTask = pdfjs.getDocument({ url: pdfUrl });
          const pdf = await loadingTask.promise;
          // 清理句柄必须在拿到文档后立刻持有：若等整页循环渲染完才赋值，
          // 用户中途切回编辑时 cleanup 还是 null，loadingTask.destroy 永远不会
          // 执行 → pdf.js worker 与文档句柄泄漏。destroy 会自动取消进行中的
          // 渲染任务（其 promise 会 reject，被外层 catch 吞掉且 cancelled 已置位）
          cleanupPdf = () => {
            void loadingTask.destroy();
          };
          if (cancelled) {
            cleanupPdf();
            return;
          }
          const pageContainer = document.createElement('div');
          pageContainer.className = 'flex flex-col items-center gap-4 py-4';
          container.appendChild(pageContainer);
          for (let n = 1; n <= pdf.numPages; n++) {
            const page = await pdf.getPage(n);
            // 视口宽度约束：容器 800px 基准，缩放适配移动端
            const baseViewport = page.getViewport({ scale: 1 });
            const scale = Math.min(800 / baseViewport.width, 1.5);
            const viewport = page.getViewport({ scale });
            const canvas = document.createElement('canvas');
            canvas.width = Math.floor(viewport.width);
            canvas.height = Math.floor(viewport.height);
            canvas.className = 'shadow-md rounded bg-white';
            pageContainer.appendChild(canvas);
            const renderTask = page.render({
              canvas,
              canvasContext: canvas.getContext('2d')!,
              viewport,
            });
            await renderTask.promise;
            page.cleanup();
          }
        }
      } catch (err: unknown) {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : String(err);
          setErrorMsg(`预览加载失败：${message}`);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void render();
    return () => {
      cancelled = true;
      cleanupPdf?.();
      if (containerRef.current) containerRef.current.innerHTML = '';
    };
  }, [kind, documentId, versionId, pdfUrl]);

  /** 预览容器内点击：图片优先放大，其余交给锚点拦截 */
  const handleContainerClick = (e: React.MouseEvent<HTMLDivElement>): void => {
    const img = (e.target as HTMLElement).closest('img');
    if (img?.src) {
      e.preventDefault();
      e.stopPropagation();
      setZoomSrc(img.src);
      return;
    }
    handlePreviewClick(e);
  };

  return (
    <div className="h-full flex flex-col overflow-hidden">
      {loading && (
        <div className="flex-1 flex items-center justify-center gap-2 text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin" />
          <span className="text-sm">正在渲染预览...</span>
        </div>
      )}
      {!loading && errorMsg && (
        <div className="flex-1 flex flex-col items-center justify-center gap-2 text-muted-foreground px-6 text-center">
          <FileWarning className="h-8 w-8 opacity-40" />
          <p className="text-sm text-destructive">{errorMsg}</p>
          <p className="text-xs opacity-70">
            可切换回编辑模式继续，或直接下载文件查看
          </p>
        </div>
      )}
      {/* 渲染容器：
          - docx/pdf 用 ref 容器挂原生 DOM（docx-preview / pdfjs canvas）。
          - md 用 React 渲染树（MarkdownRenderer）并且**不能**复用 ref 容器：
            原生容器会被 innerHTML 清空，React 的 DOM 与之冲突。
          点击拦截见 handlePreviewClick——内部锚链接（静态目录/正文目录）会污染
          hash 路由跳去聊天页，必须在容器层拦截改容器内滚动。
          图片点击优先于锚点：超大 mermaid 图表按页宽缩小后文字很小，
          点击放大是唯一的查看手段 */}
      {kind === 'md' ? (
        <div
          title={title}
          onClickCapture={handleContainerClick}
          className={`flex-1 min-h-0 overflow-auto bg-background text-foreground [&_img]:cursor-zoom-in ${
            loading || errorMsg ? 'hidden' : ''
          }`}
        >
          {/* 阅读列宽：900px 上限 + 居中，长文档正文不会拉成一行到底 */}
          <div className="mx-auto w-full max-w-[900px] px-6 py-6 text-[15px] leading-relaxed">
            {mdText !== null && (
              // 渲染器是纯渲染（无过滤概念）：预览直接渲染 exportVersion('md')
              // 的原文，与"导出 .md"下载到的字节一致。allowRawHtml：文档里的
              // <details>/<summary> 等按语义渲染（经 rehype-sanitize 白名单消毒）
              <MarkdownRenderer headingIds lazyCharts allowRawHtml>
                {mdText}
              </MarkdownRenderer>
            )}
          </div>
        </div>
      ) : (
        <div
          ref={containerRef}
          title={title}
          onClickCapture={handleContainerClick}
          className={`flex-1 min-h-0 overflow-auto bg-white text-black [&_img]:cursor-zoom-in ${
            loading || errorMsg ? 'hidden' : ''
          }`}
        />
      )}

      {/* 图片放大层：全屏黑底，点击任意位置关闭 */}
      {zoomSrc && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/85 p-2 cursor-zoom-out"
          onClick={() => setZoomSrc(null)}
          role="dialog"
          aria-label="放大查看图片"
        >
          <img
            src={zoomSrc}
            alt="放大预览"
            className="max-w-full max-h-full object-contain"
          />
          <span className="absolute bottom-4 left-1/2 -translate-x-1/2 text-xs text-white/70">
            点击任意位置关闭
          </span>
        </div>
      )}
    </div>
  );
}
