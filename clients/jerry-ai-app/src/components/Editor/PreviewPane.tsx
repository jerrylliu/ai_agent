/**
 * PreviewPane - 文档预览组件（方案三第二步：原模原样查看）
 *
 * 双标签（编辑/预览）中的预览态渲染器，按文件类型分流：
 * - docx：exportVersion 现取最新内容生成 docx Blob（编辑保存后即所见），
 *   docx-preview 按原始 OOXML 渲染（字体/表格边框/页面布局原样）；
 * - pdf：版本原始 fileUrl 经 pdfjs-dist 按页渲染 canvas（版面分毫不差；
 *   PDF 编辑不改动原始字节，fileUrl 即最新内容）；
 * - xlsx/txt/md：无独立预览（xlsx 网格本身就是原样视图，txt/md 即纯文本），
 *   由调用方控制不进入预览态。
 *
 * 渲染纪律：
 * - 每次挂载/文件变更只渲染一次；组件卸载与重渲染前清理 DOM 与 pdf.js 资源，
 *   防止 canvas 泄漏（pdfjs 的 worker/page 组件必须显式 destroy）。
 * - docx-preview 与 pdfjs 都是浏览器端渲染，无服务端开销。
 */

import { useEffect, useRef, useState } from 'react';
import { Loader2, FileWarning } from 'lucide-react';
import { exportVersion } from '../../lib/api';

export type PreviewKind = 'docx' | 'pdf';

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

  useEffect(() => {
    let cancelled = false;
    // pdf.js 渲染任务的清理句柄（闭包内持有，unmount 时销毁）
    let cleanupPdf: (() => void) | null = null;

    const render = async () => {
      setLoading(true);
      setErrorMsg(null);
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
      {/* 渲染容器：始终挂载（loading 态隐藏而非卸载，避免 ref 抖动）。
          点击拦截见 handlePreviewClick——docx 内部锚链接（静态目录）会污染
          hash 路由跳去聊天页，必须在容器层拦截改容器内滚动 */}
      <div
        ref={containerRef}
        title={title}
        onClickCapture={handlePreviewClick}
        className={`flex-1 min-h-0 overflow-auto bg-white text-black ${
          loading || errorMsg ? 'hidden' : ''
        }`}
      />
    </div>
  );
}
