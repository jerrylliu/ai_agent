import React, { useState, useCallback, useEffect, useMemo } from "react";
import { Button } from "../ui/button";
import { Database, ThumbsUp, ThumbsDown, Pencil, FileText, Download, FileCode, FileType, ExternalLink, Loader2, CheckCheck, RefreshCw, AlertTriangle, FileX } from "lucide-react";
import MarkdownRenderer from "@/components/Markdown/MarkdownRenderer";
import { FileCard } from "./FileCard";
import { DiskActionCard } from "./DiskActionCard";
import { PopupMenu, type PopupMenuItem } from "../ui/popup-menu";
import { formatTime, sanitizeMessageContent } from "../../lib/utils";
import { buildCitationAnchorPayload, prepareChatMarkdown } from "../../lib/citation-markdown";
import type { Message, MessageAttachment, DocumentFailure, MessageDocumentCard, WorkflowProgress, CitationItem, CitationSpan, DeliveryReceipt } from "../../types/session";
import { submitFeedback, getDocumentVersions, exportVersion, getDocumentByTitle } from "../../lib/api";
import { openEditorWithContent, openEditorWindow, isMobileViewport } from "../../lib/window";
import { useToastStore } from "../../stores/toast-store";

/* ============== 引用溯源锚点 ============== */

/**
 * 引用定位锚点最大长度：chunk 全文可能几百字，直接整段传会撑大跨窗口参数
 * （浏览器降级路径走 URL query）；2000 字足以覆盖绝大多数 chunk，
 * 超长部分截断后编辑器侧仍有后缀阶梯 + 滑窗兜底。
 * 另有 span（已验证片段）时以 span.end 为下限，保证坐标不越出截断后的 chunk。
 */
const CITATION_ANCHOR_MAX_CHARS = 2000;

/**
 * 角标点击携带的定位信息（来自服务端引用契约或旧消息兼容提示）
 * - span：服务端验证过的原文片段坐标（新消息主路径，坐标定位）
 * - hint：旧消息（无 spans）的句子提示（兼容兜底，客户端文本匹配）
 */
export interface CitationAnchorTarget {
  span?: CitationSpan | null;
  hint?: string | null;
}

/**
 * 聊天态 markdown 前处理（渲染前对 message.content 的唯一改写点，纯函数实现在
 * lib/citation-markdown.ts，与编辑器侧的载荷解析共用格式约定）：
 *   1. sanitizeMessageContent —— 移除 think 块 / 残留 DSML 工具调用控制标签
 *      （模型泄漏的控制标记不应展示给用户，lib/utils）；
 *   2. 引用标注替换 —— （【文档 X】）→ [X](#cite-X-occ) 占位链接（occ 为该
 *      refNum 的出现序号），由 MarkdownRenderer 的 components.a 拦截渲染为
 *      角标 chip；序号与后端 spans 的 occurrence 同源，用于绑定已验证片段。
 *
 * 之所以放在聊天侧而不是渲染器里：文档预览走同一个渲染器，但文档正文
 * 合法包含 DSML 字面量与【文档 X】字样，过滤/替换会篡改文档内容
 * （2026-12-12 预览截断事故根因）。渲染器保持纯渲染，聊天特有语义
 * 由聊天调用方自己负责。
 *
 * 引用替换跳过代码围栏（``` 分节，奇数索引为围栏块，含流式未闭合的围栏）。
 */

/**
 * 打开编辑器并定位到该条引用对应的原文片段（点击与键盘两个入口共用，保证行为一致）。
 * 先做文档存在性检查（plan 5.0b）：历史消息的 citation 持有旧 documentId，
 * 文档已被删除时打开编辑器会得到一个空文档窗口——检查失败则提示并中止，
 * 不进入编辑器、不崩溃、不静默。
 * @param citation 引用条目
 * @param docIdNum 已校验为正整数的文档 ID
 * @param target 角标定位目标（span 为服务端快路径；hint 为编辑器搜索兜底线索；都无则 chunk 级）
 */
async function openCitationSource(
  citation: CitationItem,
  docIdNum: number,
  target?: CitationAnchorTarget,
): Promise<void> {
  // plan 5.0b：文档存在性检查（getDocumentVersions 对已删除文档 404）
  try {
    await getDocumentVersions(docIdNum);
  } catch {
    useToastStore
      .getState()
      .showFeedbackToast(
        '来源文档已删除或无法访问，无法定位原文',
        Math.round(window.innerWidth / 2),
        48,
      );
    return;
  }
  // chunk 全文锚点（定位主范围，也是无 span 时的兜底高亮范围）；历史消息退化为 snippet
  const content = citation.content ?? citation.snippet;
  // 图片引用（plan 4.5）：定位主键是 imageIndex（编辑器图片节点属性查找），
  // anchorSectionText 为节点查不到时的降级锚点——不走 span/hint 文本坐标体系
  if (citation.kind === 'image') {
    const payload = buildCitationAnchorPayload({
      chunk: content.slice(0, CITATION_ANCHOR_MAX_CHARS),
      imageIndex: citation.imageIndex ?? null,
      anchorSectionText: citation.anchorSectionText ?? null,
      versionId: citation.versionId ?? null,
    });
    void openEditorWindow(
      docIdNum,
      `${citation.title} - 查看`,
      undefined,
      payload,
    );
    return;
  }
  // span 偏移相对 citation.content 起点：截断长度必须覆盖 span 结束位置，
  // 否则编辑器按坐标换算会越界（正常 chunk 远小于 2000，此下限仅防超长 chunk）
  const maxChars = target?.span
    ? Math.max(CITATION_ANCHOR_MAX_CHARS, target.span.end)
    : CITATION_ANCHOR_MAX_CHARS;
  const chunkAnchor = content.slice(0, maxChars);
  const payload = buildCitationAnchorPayload({
    chunk: chunkAnchor,
    span: target?.span ?? null,
    hint: target?.hint ?? null,
    versionId: citation.versionId ?? null,
  });
  void openEditorWindow(
    docIdNum,
    `${citation.title} - 查看`,
    undefined,
    payload,
  );
}

/* ============== 用户文档卡片辅助函数 ============== */

/**
 * 文档生成失败卡片（document_failed SSE 事件归集）
 * 视觉上与 FileCard 同构（左侧图标块 + 元信息），红色警示替代格式图标
 */
function DocumentFailureCard({ failure }: { failure: DocumentFailure }) {
  return (
    <div className="my-2 rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50/50 dark:bg-red-950/30 text-card-foreground shadow-sm overflow-hidden">
      <div className="flex items-stretch">
        {/* 图标块 */}
        <div className="flex shrink-0 items-center justify-center px-4 bg-red-100 dark:bg-red-900/40">
          <FileX className="h-8 w-8 text-red-500 dark:text-red-400" aria-hidden="true" />
        </div>
        {/* 元信息 */}
        <div className="flex-1 min-w-0 px-4 py-3">
          <div className="font-medium text-sm truncate text-red-700 dark:text-red-300" title={failure.filename}>
            {failure.filename}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="whitespace-nowrap px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-900/40 text-red-600 dark:text-red-400 font-medium uppercase">
              {failure.format}
            </span>
            <span>·</span>
            <span className="whitespace-nowrap text-red-600 dark:text-red-400">生成失败</span>
          </div>
          <div className="mt-1 text-xs text-red-600/80 dark:text-red-400/80 break-words">
            {failure.reason}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 按文件扩展名返回图标颜色和格式标签（与 FileCard 的 getFormatStyle 对齐） */
function getDocFormatStyle(fileName: string): { color: string; bg: string; label: string } {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  switch (ext) {
    case 'pdf':
      return { color: 'text-red-600 dark:text-red-400', bg: 'bg-red-50 dark:bg-red-950/40', label: 'PDF' };
    case 'docx':
    case 'doc':
      return { color: 'text-blue-600 dark:text-blue-400', bg: 'bg-blue-50 dark:bg-blue-950/40', label: 'Word' };
    case 'xlsx':
    case 'xls':
      return { color: 'text-green-600 dark:text-green-400', bg: 'bg-green-50 dark:bg-green-950/40', label: 'Excel' };
    case 'txt':
      return { color: 'text-gray-600 dark:text-gray-400', bg: 'bg-gray-50 dark:bg-gray-900', label: 'TXT' };
    case 'md':
      return { color: 'text-purple-600 dark:text-purple-400', bg: 'bg-purple-50 dark:bg-purple-950/40', label: 'MD' };
    default:
      return { color: 'text-gray-600 dark:text-gray-400', bg: 'bg-gray-50 dark:bg-gray-900', label: ext.toUpperCase() || 'FILE' };
  }
}

function formatDocSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/** 下载用户上传的原始文件 */
async function downloadUserDoc(fileUrl: string, fileName: string): Promise<void> {
  // Tauri 环境：用系统保存对话框
  if ((window as any).__TAURI_INTERNALS__) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const { writeFile } = await import('@tauri-apps/plugin-fs');
    const ext = fileName.split('.').pop()?.toLowerCase() || 'file';
    const filePath = await save({
      defaultPath: fileName,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    if (!filePath) return;
    const resp = await fetch(fileUrl);
    if (!resp.ok) throw new Error(`下载失败：${resp.status}`);
    const buf = new Uint8Array(await resp.arrayBuffer());
    await writeFile(filePath, buf);
    return;
  }
  // 浏览器环境：fetch → blob → a.download
  const resp = await fetch(fileUrl);
  if (!resp.ok) throw new Error(`下载失败：${resp.status}`);
  const blob = await resp.blob();
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60 * 1000);
}

/** 下载 Blob 到本地（跨环境兼容） */
async function downloadBlob(blob: Blob, fileName: string): Promise<void> {
  // Tauri 环境
  if ((window as any).__TAURI_INTERNALS__) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const { writeFile } = await import('@tauri-apps/plugin-fs');
    const ext = fileName.split('.').pop()?.toLowerCase() || 'file';
    const filePath = await save({
      defaultPath: fileName,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    if (!filePath) return;
    const buf = new Uint8Array(await blob.arrayBuffer());
    await writeFile(filePath, buf);
    return;
  }
  // 浏览器环境
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60 * 1000);
}

/**
 * 按指定格式下载文档最新版本内容
 * 按文件名查后端文档（编辑保存后后端会按文件名创建文档）：
 * - 找到 → 查最新版本 → 导出为 md/txt/docx（包含编辑后的内容）
 * - 没找到 → 回退到下载原始文件
 */
async function downloadLatestContent(
  card: MessageDocumentCard,
  format: 'md' | 'txt' | 'docx',
): Promise<void> {
  // 优先用 card.documentId，没有则按文件名查后端
  let documentId = card.documentId;

  if (!documentId) {
    const title = card.fileName.replace(/\.[^/.]+$/, '');
    try {
      const doc = await getDocumentByTitle(title);
      if (doc && doc.id) {
        documentId = doc.id;
      }
    } catch {
      // 查不到文档，回退到原始文件下载
      await downloadUserDoc(card.fileUrl, card.fileName);
      return;
    }
  }

  if (!documentId) {
    await downloadUserDoc(card.fileUrl, card.fileName);
    return;
  }

  // 查最新版本并导出
  const versions = await getDocumentVersions(documentId);
  if (versions.length === 0) {
    // 版本数据还没准备好，回退原始文件
    await downloadUserDoc(card.fileUrl, card.fileName);
    return;
  }

  // 取版本号最大的（最新版本）
  const latest = versions.sort((a, b) => b.versionNumber - a.versionNumber)[0];
  const blob = await exportVersion(documentId, latest.id, format);

  // 生成文件名：用原始文件名去扩展名 + 目标格式
  const baseName = card.fileName.replace(/\.[^/.]+$/, '');
  await downloadBlob(blob, `${baseName}.${format}`);
}

/** 单个用户文档卡片（套用 FileCard 视觉结构，但不显示过期/收藏/删除） */
function UserDocumentCard({ card }: { card: MessageDocumentCard }) {
  const style = getDocFormatStyle(card.fileName);
  const [downloading, setDownloading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  /** 按格式下载（含最新编辑内容），统一的 loading 和错误处理 */
  const handleDownloadByFormat = useCallback(async (format: 'md' | 'txt' | 'docx') => {
    if (downloading) return;
    setErrorMsg(null);
    setDownloading(true);
    try {
      await downloadLatestContent(card, format);
    } catch (err: any) {
      console.error('下载文档失败：', err);
      setErrorMsg(`下载失败：${err?.message || err}`);
    } finally {
      setDownloading(false);
    }
  }, [downloading, card]);

  // 下载菜单项：始终提供 md/txt/docx（含最新编辑内容）+ 原文件
  const downloadMenuItems: PopupMenuItem[] = [
    {
      id: 'dl-md',
      label: '下载最新内容 (Markdown)',
      icon: <FileCode className="h-3.5 w-3.5" />,
      onClick: () => { void handleDownloadByFormat('md'); },
    },
    {
      id: 'dl-txt',
      label: '下载最新内容 (纯文本)',
      icon: <FileText className="h-3.5 w-3.5" />,
      onClick: () => { void handleDownloadByFormat('txt'); },
    },
    {
      id: 'dl-docx',
      label: '下载最新内容 (Word)',
      icon: <FileType className="h-3.5 w-3.5" />,
      onClick: () => { void handleDownloadByFormat('docx'); },
    },
    {
      id: 'dl-raw',
      label: '下载原文件',
      icon: <Download className="h-3.5 w-3.5" />,
      onClick: async () => {
        setErrorMsg(null);
        setDownloading(true);
        try {
          await downloadUserDoc(card.fileUrl, card.fileName);
        } catch (err: any) {
          setErrorMsg(`下载失败：${err?.message || err}`);
        } finally {
          setDownloading(false);
        }
      },
    },
  ];

  return (
    <div className="my-2 rounded-xl border border-border bg-card text-card-foreground shadow-sm overflow-hidden">
      {/* 移动端窄屏改为上下两行（主信息 + 操作按钮），避免单行挤压导致文字竖排扭曲 */}
      <div className="flex flex-col sm:flex-row sm:items-stretch">
        {/* 左侧图标块 + 中间元信息 → 点击下载原文件 */}
        <div
          className="flex flex-1 min-w-0 items-stretch cursor-pointer group hover:bg-muted/30 dark:hover:bg-muted/10"
          onClick={() => { void downloadUserDoc(card.fileUrl, card.fileName); }}
          title="点击下载原文件"
          role="button"
          tabIndex={0}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void downloadUserDoc(card.fileUrl, card.fileName); } }}
        >
          {/* 图标 */}
          <div className={`flex shrink-0 items-center justify-center px-4 ${style.bg}`}>
            <FileText className={`h-8 w-8 ${style.color}`} aria-hidden="true" />
          </div>
          {/* 元信息 */}
          <div className="flex-1 min-w-0 px-4 py-3">
            <div className="font-medium text-sm truncate" title={card.fileName}>
              {card.fileName}
            </div>
            {/* 窄屏允许换行，且各元信息项内部不折行，杜绝逐字竖排 */}
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <span className={`whitespace-nowrap px-1.5 py-0.5 rounded ${style.bg} ${style.color} font-medium`}>
                {style.label}
              </span>
              <span>·</span>
              <span className="whitespace-nowrap">{formatDocSize(card.sizeBytes)}</span>
              {card.charCount > 0 && (
                <>
                  <span>·</span>
                  <span className="whitespace-nowrap">{card.charCount} 字</span>
                </>
              )}
              {card.truncated && (
                <>
                  <span>·</span>
                  {/* 解析上限已可配置（功能 6）：有 limit 显示实际上限，历史旧消息兜底"未知" */}
                  <span
                    className="text-amber-500"
                    title="文档过长，仅发送截取后的部分给 AI。建议上传到文档管理并发布到知识库以获得全文检索能力。"
                  >
                    已按解析上限（{card.limit != null ? `${card.limit} 字` : '未知'}）截取（原文共 {card.totalChars ?? '未知'} 字）
                  </span>
                </>
              )}
            </div>
          </div>
        </div>
        {/* 右侧操作按钮：移动端独占一行右对齐 */}
        <div className="flex items-center justify-end gap-1 pr-2 pb-2 sm:pb-0" onClick={(e) => e.stopPropagation()}>
          {/* 在编辑器中打开 */}
          {card.contentJson != null && (
            <button
              type="button"
              onClick={() => { void openEditorWithContent(card.contentJson, card.fileName, card.documentId, card.sourceFormat); }}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs rounded-md bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
              title="在编辑器中打开"
            >
              <Pencil className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">编辑</span>
            </button>
          )}
          {/* 下载：格式选择菜单 */}
          <PopupMenu items={downloadMenuItems} label="下载选项" />
        </div>
      </div>
      {/* 错误提示条 */}
      {errorMsg && (
        <div className="flex items-start gap-2 px-4 py-2 text-xs bg-red-50 dark:bg-red-950/30 text-red-600 dark:text-red-400 border-t border-red-200 dark:border-red-900">
          <span className="flex-1">{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="text-red-500 hover:text-red-700 dark:hover:text-red-300 font-medium"
            aria-label="关闭错误提示"
          >
            ×
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * 工作流执行结果卡片（只读回看）
 * execute_workflow 完成后随助手消息持久化，重启后仍可查看各步骤执行情况
 */
function WorkflowResultCard({ workflow }: { workflow: WorkflowProgress }) {
  const [expanded, setExpanded] = useState(false);
  const doneCount = workflow.steps.filter(
    (s) => s.status === "success" || s.status === "failed",
  ).length;
  const statusLabel =
    workflow.status === "completed"
      ? "已完成"
      : workflow.status === "partial"
        ? "部分成功"
        : "已失败";
  const statusColor =
    workflow.status === "completed"
      ? "text-green-600 dark:text-green-400"
      : workflow.status === "partial"
        ? "text-amber-600 dark:text-amber-400"
        : "text-red-600 dark:text-red-400";

  return (
    <div className="rounded-md border border-border bg-muted/40 p-2 text-xs">
      <button
        type="button"
        className="flex w-full items-center gap-1.5 text-left"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
      >
        <Database className="h-3 w-3 flex-shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="font-medium">{workflow.name}</span>
        <span className="text-muted-foreground">
          {doneCount}/{workflow.totalSteps}
        </span>
        <span className={statusColor}>{statusLabel}</span>
        {workflow.totalDurationMs !== undefined && (
          <span className="text-muted-foreground">
            （{(workflow.totalDurationMs / 1000).toFixed(1)}s）
          </span>
        )}
        <span className="ml-auto text-muted-foreground">
          {expanded ? "收起" : "展开"}
        </span>
      </button>
      {expanded && (
        <div className="mt-1.5 flex flex-col space-y-1 border-t border-border pt-1.5">
          {workflow.steps.map((step) => (
            <div
              key={step.stepId}
              className="flex items-center gap-2 text-muted-foreground"
            >
              <span
                className={
                  step.status === "success"
                    ? "text-green-500"
                    : step.status === "failed"
                      ? "text-red-500"
                      : ""
                }
              >
                {step.status === "success" ? "✓" : step.status === "failed" ? "✗" : "○"}
              </span>
              <span>{step.description || step.tool || step.stepId}</span>
              {step.durationMs !== undefined && (
                <span>{(step.durationMs / 1000).toFixed(1)}s</span>
              )}
              {step.error && (
                <span className="truncate text-red-500" title={step.error}>
                  {step.error}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 参考来源卡片列表（RAG 可验证生成）
 * citations 非空时渲染在 AI 消息内容下方，与正文角标 [X] 编号对应；
 * 每条默认两行截断，点击展开/收起完整片段
 */
function CitationSources({ citations }: { citations: CitationItem[] }) {
  const [expandedRefs, setExpandedRefs] = useState<Set<number>>(() => new Set());

  const toggleRef = useCallback((ref: number) => {
    setExpandedRefs((prev) => {
      const next = new Set(prev);
      if (next.has(ref)) {
        next.delete(ref);
      } else {
        next.add(ref);
      }
      return next;
    });
  }, []);

  return (
    <div className="mt-2 rounded-md border border-border bg-muted/40 p-2">
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <FileText className="h-3 w-3" aria-hidden="true" />
        参考来源（{citations.length}）
      </div>
      <div className="mt-1.5 space-y-1.5">
        {citations.map((c) => {
          const expanded = expandedRefs.has(c.ref);
          // 还原数字文档 ID（后端入库时 String(documentId)）：非数字形态（防御性兜底值）不显示跳转入口
          const docIdNum = Number.parseInt(c.documentId, 10);
          const canOpenSource = Number.isFinite(docIdNum) && docIdNum > 0;
          return (
            <button
              key={c.ref}
              type="button"
              onClick={() => toggleRef(c.ref)}
              className="block w-full text-left rounded p-1.5 bg-card border border-border hover:bg-accent/50 transition-colors"
              aria-expanded={expanded}
              title={expanded ? "点击收起" : "点击展开完整片段"}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="citation-chip shrink-0 inline-flex items-center px-1 rounded bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 text-[10px] font-medium">
                  {c.kind === 'image' ? `[图${c.ref}]` : `[${c.ref}]`}
                </span>
                <span className="citation-glow min-w-0 text-xs font-medium truncate" title={c.title}>
                  {c.title}
                </span>
                {/* 跳转原文入口：卡片根是 button，内部不能嵌套 button，用 span role=button + stopPropagation。
                    locatable=false（引用校验失败）时不显示入口——点击必跳错位置，
                    宁可隐藏入口不给错定位（plan 3.5 与角标点击降级同语义） */}
                {canOpenSource && c.locatable !== false && (
                  <span
                    role="button"
                    tabIndex={0}
                    className="citation-glow shrink-0 ml-auto inline-flex items-center gap-0.5 text-[11px] cursor-pointer hover:opacity-75 transition-opacity"
                    title="在编辑器中查看原文档"
                    onClick={(e) => {
                      e.stopPropagation();
                      // 编辑器窗口打开后滚动高亮到该片段位置（引用定位闭环）
                      void openCitationSource(c, docIdNum);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        e.stopPropagation();
                        void openCitationSource(c, docIdNum);
                      }
                    }}
                  >
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    查看原文
                  </span>
                )}
              </div>
              <p
                className={`mt-1 text-xs text-muted-foreground leading-relaxed break-words whitespace-pre-line ${
                  // 展开时优先显示 chunk 全文（新消息有 content），限高滚动防长文撑爆卡片；
                  // 历史消息无 content 退化为 snippet（原本展开即全文，行为不变）
                  expanded ? "max-h-64 overflow-y-auto" : "line-clamp-2"
                }`}
              >
                {c.content ?? c.snippet}
              </p>
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface ChatBubbleProps {
  message: Message;
  prevMessage: Message | undefined;
  currentSessionId: string | null;
  feedbackState: Record<string, "positive" | "negative" | null>;
  onFeedbackStateChange: (state: Record<string, "positive" | "negative" | null>) => void;
  onCopyToast: (toast: { show: boolean; message: string; x: number; y: number }) => void;
  onFeedbackToast: (toast: { show: boolean; message: string; x: number; y: number }) => void;
  onUpdateMessage: (id: string, content: string) => Promise<void>;
  onDeleteMessage: (id: string) => void;
  onAlert: (message: string) => void;
  /** 重试上一轮（仅在错误态助手消息上提供）：由 useChat.retryLastTurn 重放会话作业快照 */
  onRetry?: () => void;
  /** 多轮编排 DAG 插槽：由 MessageList 注入，渲染在正文下方（与参考来源/文件卡片同级） */
  orchestrationSlot?: React.ReactNode;
}

const ChatBubble: React.FC<ChatBubbleProps> = ({
  message,
  prevMessage,
  currentSessionId,
  feedbackState,
  onFeedbackStateChange,
  onCopyToast,
  onFeedbackToast,
  onUpdateMessage,
  onDeleteMessage,
  onAlert,
  onRetry,
  orchestrationSlot,
}) => {
  // 局部管理 attachments 的变更（删除/收藏），不需要冒泡到 useChat
  const [localAttachments, setLocalAttachments] = useState<MessageAttachment[] | undefined>(message.attachments);

  // 聊天态 markdown 前处理（卫生过滤 + 引用标注 + 句子提取），见顶部注释；
  // memo 化：流式渲染高频重渲染时不重复执行正则
  const { markdown: displayContent, sentences: citationSentences } = useMemo(
    () => prepareChatMarkdown(message.content),
    [message.content],
  );

  // 当 SSE 流式推送 file_card 事件后，useChat 更新 message.attachments，
  // 但 ChatBubble 是同一实例（key 不变），需主动同步新 key 到 localAttachments
  useEffect(() => {
    if (!message.attachments) {
      setLocalAttachments(undefined);
      return;
    }
    setLocalAttachments(prev => {
      const prevMap = new Map((prev || []).map(a => [a.key, a]));
      return message.attachments!.map(att => {
        const existing = prevMap.get(att.key);
        return existing ? { ...att, favorited: existing.favorited } : att;
      });
    });
  }, [message.attachments]);

  const handleAttachmentDelete = useCallback((key: string) => {
    setLocalAttachments(prev => prev?.filter(a => a.key !== key));
  }, []);

  const handleAttachmentFavoriteChange = useCallback((key: string, favorited: boolean) => {
    setLocalAttachments(prev =>
      prev?.map(a => a.key === key ? { ...a, favorited } : a),
    );
  }, []);

  /**
   * 正文角标点击跳转（MarkdownRenderer 回调）：与"查看原文"入口同一逻辑。
   * target 由渲染侧按角标出现序号解析（citation.spans 中的已验证 span 优先，
   * 旧消息退化为句子提示 hint），使同一引用的多次点击各自定位到实际引用的片段。
   * 非数字 documentId（占位兜底值）无法定位文档，静默忽略（悬停弹层仍可用）
   */
  const handleOpenCitation = useCallback(
    (citation: CitationItem, target?: CitationAnchorTarget) => {
      const docIdNum = Number.parseInt(citation.documentId, 10);
      if (!Number.isFinite(docIdNum) || docIdNum <= 0) return;
      void openCitationSource(citation, docIdNum, target);
    },
    [],
  );

  const attachments = localAttachments;

  return (
    <div
      className={`flex ${message.role === "user" ? "flex-row-reverse" : "flex-row"} gap-3`}
      style={{ maxWidth: message.role === "user" ? '80%' : '100%', minWidth: 0 }}
    >
      {/* 消息内容区域：气泡 + 元信息 */}
      <div className="flex flex-col min-w-0" style={{ maxWidth: '100%' }}>
        {/* 消息气泡容器 */}
        <div className="relative" style={{ maxWidth: '100%' }}>
          {/* 消息气泡：AI 气泡挂磨砂玻璃类（仅桌面端 CSS 生效，移动端自动回退
              bg-card 实底）；用户气泡保持主色实底不磨砂 */}
          <div
            className={`rounded-lg p-3 shadow-sm transition-all duration-200 ${message.role === "user"
              ? "bg-primary text-white rounded-tr-none cyberpunk-user-msg"
              : "bg-card cyberpunk-msg-frosted border border-gray-200 dark:border-slate-600 text-gray-900 dark:text-white rounded-tl-none cyberpunk-ai-msg"
              }`}
            style={{
              maxWidth: '100%',
              wordBreak: 'break-word',
              overflowWrap: 'break-word',
              minWidth: 0,
            }}
          >
            {/* AI消息：使用Markdown渲染 */}
            {message.role === "assistant" ? (
              <div
                className={`min-w-0 ${message.reviewStatus === "draft" ? "opacity-60 transition-opacity" : ""}`}
                style={{ maxWidth: '100%', wordBreak: 'break-word', overflowWrap: 'break-word' }}
              >
                {/* 草稿态标记：审核期间内容半透明，顶部显示"校验中"（审核结果到达后消失） */}
                {message.reviewStatus === "draft" && (
                  <div className="flex items-center gap-1 text-xs text-gray-400 dark:text-gray-500 mb-1">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    校验中
                  </div>
                )}
                <MarkdownRenderer
                  citations={message.citations}
                  citationSentences={citationSentences}
                  onOpenCitation={handleOpenCitation}
                >
                  {displayContent}
                </MarkdownRenderer>
                {/* 多轮编排 DAG：本次回答的执行过程回看，随正文同气泡展示（流式期间在打字气泡中实时展示） */}
                {orchestrationSlot && <div className="mt-2">{orchestrationSlot}</div>}
                {/* 参考来源卡片（RAG 引用定位，与正文角标 [X] 编号对应） */}
                {message.citations && message.citations.length > 0 && (
                  <CitationSources citations={message.citations} />
                )}
                {/* 工作流执行进度卡片（execute_workflow 完成后持久化，可回看） */}
                {message.workflowCards && message.workflowCards.length > 0 && (
                  <div className="mt-2 space-y-2">
                    {message.workflowCards.map((wf, wfIdx) => (
                      <WorkflowResultCard key={`${wf.workflowId}-${wfIdx}`} workflow={wf} />
                    ))}
                  </div>
                )}
                {/* 文件附件卡片（generate_document 等工具产物） */}
                {attachments && attachments.length > 0 && (
                  <div className="mt-2 space-y-2">
                    {attachments.map((att) => (
                      <FileCard
                        key={att.key}
                        attachment={att}
                        onDelete={handleAttachmentDelete}
                        onFavoriteChange={handleAttachmentFavoriteChange}
                      />
                    ))}
                  </div>
                )}
                {/* 文档生成失败提示（document_failed SSE 事件归集，替代"文件悄悄消失"） */}
                {message.documentFailures && message.documentFailures.length > 0 && (
                  <div className="mt-2 space-y-2">
                    {message.documentFailures.map((failure, failIdx) => (
                      <DocumentFailureCard key={`${failure.filename}-${failIdx}`} failure={failure} />
                    ))}
                  </div>
                )}
                {/* 磁盘分析入口卡片（disk_action_card SSE 事件归集，点击才打开窗口）
                    移动端不渲染：磁盘分析是桌面端专属功能，手机上不出任何磁盘 UI */}
                {!isMobileViewport() && message.diskActions && message.diskActions.length > 0 && (
                  <div className="mt-2 space-y-2">
                    {message.diskActions.map((card, cardIdx) => (
                      <DiskActionCard key={`disk-action-${cardIdx}`} card={card} />
                    ))}
                  </div>
                )}
                {/* 交付回执（delivery_receipt SSE 事件归集）：状态独立于回答正文 */}
                {message.deliveryReceipts && message.deliveryReceipts.length > 0 && (
                  <div className="mt-2 space-y-2">
                    {message.deliveryReceipts.map((receipt, receiptIdx) => (
                      <DeliveryReceiptCard
                        key={`${receipt.dedupeKey}-${receiptIdx}`}
                        receipt={receipt}
                      />
                    ))}
                  </div>
                )}
                {/* 错误态：提供重试入口（服务端按会话作业快照重放，不把"重试"当内容） */}
                {message.status === "error" && onRetry && (
                  <div className="mt-2 flex items-center gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      className="h-7 text-xs gap-1"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRetry();
                      }}
                    >
                      <RefreshCw className="h-3 w-3" />
                      重试
                    </Button>
                    <span className="text-xs text-muted-foreground">
                      不会重复发送邮件/通知
                    </span>
                  </div>
                )}
              </div>
            ) : (
              /* 用户消息：支持图片预览 + Markdown渲染 */
              <>
                {message.images && message.images.length > 0 && (
                  <div className="flex flex-wrap gap-2 mb-2">
                    {message.images.map((imgUrl, imgIdx) => (
                      <img
                        key={imgIdx}
                        src={imgUrl}
                        alt={`图片 ${imgIdx + 1}`}
                        className="max-w-[200px] max-h-[200px] object-contain rounded"
                        style={{ cursor: 'pointer' }}
                        onClick={() => window.open(imgUrl, '_blank')}
                      />
                    ))}
                  </div>
                )}
                {/* 用户消息同走前处理（与旧渲染器行为一致）；displayContent 已 memo 化 */}
                <MarkdownRenderer>{displayContent}</MarkdownRenderer>
                {/* 文档卡片：用户上传文档发送时附加（套用 FileCard 视觉结构） */}                {message.documentCards && message.documentCards.length > 0 && (
                  <div className="mt-2 space-y-2">
                    {message.documentCards.map((card) => (
                      <UserDocumentCard key={card.id} card={card} />
                    ))}
                  </div>
                )}
                {/* 兼容旧字段：documentContentJson（已废弃，保留防止历史消息丢失按钮） */}
                {!message.documentCards && message.documentContentJson && (
                  <div className="mt-2 flex items-center gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      className="h-7 text-xs gap-1"
                      onClick={() => {
                        void openEditorWithContent(
                          message.documentContentJson,
                          message.documentFileName || '未命名文档',
                        );
                      }}
                    >
                      <Pencil className="h-3 w-3" />
                      在编辑器中打开
                    </Button>
                    {message.documentFileName && (
                      <span className="text-xs opacity-70 truncate max-w-[200px]">
                        {message.documentFileName}
                      </span>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
          {/* 用户消息操作按钮 */}
          {message.role === "user" && (
            <div className="top-1 right-1 flex space-x-1">
              {/* 编辑消息按钮 */}
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-gray-400 hover:text-blue-500"
                onClick={(e) => {
                  e.stopPropagation();
                  const newContent = prompt('请输入新的消息内容:', message.content);
                  if (newContent && newContent.trim()) {
                    onUpdateMessage(message.id, newContent.trim())
                      .then(() => { })
                      .catch((error) => {
                        onAlert('更新消息失败: ' + (error.message || '未知错误'));
                      });
                  }
                }}
              >
                <svg xmlns="http://www.w3.org/2000/svg" className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                </svg>
              </Button>
              {/* 删除消息按钮 */}
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-gray-400 hover:text-red-500"
                onClick={(e) => {
                  e.stopPropagation();
                  onDeleteMessage(message.id);
                }}
              >
                <svg xmlns="http://www.w3.org/2000/svg" className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </Button>
            </div>
          )}
          {/* AI消息反馈按钮：点赞/点踩/复制 */}
          {message.role === "assistant" && (
            <div className="top-1 right-1 flex space-x-1">
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                title="复制内容"
                onClick={async (e) => {
                  e.stopPropagation();
                  const btn = e.currentTarget;
                  const rect = btn.getBoundingClientRect();
                  try {
                    // 复制内容同样走兜底清洗，避免把残留控制标签复制出去
                    const contentToCopy = sanitizeMessageContent(message.content);
                    await navigator.clipboard.writeText(contentToCopy);
                    onCopyToast({ show: true, message: '内容已复制', x: rect.left, y: rect.top - 8 });
                    setTimeout(() => onCopyToast({ show: false, message: '', x: 0, y: 0 }), 2000);
                  } catch {
                    onCopyToast({ show: true, message: '复制失败，请重试', x: rect.left, y: rect.top - 8 });
                    setTimeout(() => onCopyToast({ show: false, message: '', x: 0, y: 0 }), 2000);
                  }
                }}
              >
                <svg xmlns="http://www.w3.org/2000/svg" className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                </svg>
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className={`h-6 w-6 ${feedbackState[message.id] === 'positive' ? 'text-green-500' : 'text-gray-400 hover:text-green-500'}`}
                title="有帮助"
                onClick={async (e) => {
                  e.stopPropagation();
                  const btn = e.currentTarget;
                  const rect = btn.getBoundingClientRect();
                  try {
                    const result = await submitFeedback({
                      sessionId: currentSessionId || '',
                      userMessage: prevMessage?.role === 'user' ? prevMessage.content : '',
                      assistantMessage: message.content,
                      rating: 'positive',
                      usedKnowledgeBase: message.fromKnowledgeBase,
                    });
                    // created=新记录，updated=从点踩切换为点赞——两种都是"已点赞"
                    // （此前只认 created，切换时误显示"已取消点赞"且按钮不亮，与后端实际记录相反）
                    if (result.action === 'created' || result.action === 'updated') {
                      onFeedbackStateChange({ ...feedbackState, [message.id]: 'positive' });
                      onFeedbackToast({ show: true, message: '已点赞', x: rect.left, y: rect.top - 8 });
                    } else {
                      onFeedbackStateChange({ ...feedbackState, [message.id]: null });
                      onFeedbackToast({ show: true, message: '已取消点赞', x: rect.left, y: rect.top - 8 });
                    }
                    setTimeout(() => onFeedbackToast({ show: false, message: '', x: 0, y: 0 }), 1500);
                  } catch (err) {
                    console.error('提交反馈失败:', err);
                  }
                }}
              >
                <ThumbsUp className="h-3 w-3" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className={`h-6 w-6 ${feedbackState[message.id] === 'negative' ? 'text-red-500' : 'text-gray-400 hover:text-red-500'}`}
                title="需改进"
                onClick={async (e) => {
                  e.stopPropagation();
                  const btn = e.currentTarget;
                  const rect = btn.getBoundingClientRect();
                  try {
                    const result = await submitFeedback({
                      sessionId: currentSessionId || '',
                      userMessage: prevMessage?.role === 'user' ? prevMessage.content : '',
                      assistantMessage: message.content,
                      rating: 'negative',
                      usedKnowledgeBase: message.fromKnowledgeBase,
                    });
                    // created=新记录，updated=从点赞切换为点踩——两种都是"已点踩"（同上）
                    if (result.action === 'created' || result.action === 'updated') {
                      onFeedbackStateChange({ ...feedbackState, [message.id]: 'negative' });
                      onFeedbackToast({ show: true, message: '已点踩', x: rect.left, y: rect.top - 8 });
                    } else {
                      onFeedbackStateChange({ ...feedbackState, [message.id]: null });
                      onFeedbackToast({ show: true, message: '已取消点踩', x: rect.left, y: rect.top - 8 });
                    }
                    setTimeout(() => onFeedbackToast({ show: false, message: '', x: 0, y: 0 }), 1500);
                  } catch (err) {
                    console.error('提交反馈失败:', err);
                  }
                }}
              >
                <ThumbsDown className="h-3 w-3" />
              </Button>
            </div>
          )}
        </div>
        {/* 消息元信息栏：AI 输出自检状态 + 知识库来源标记 + 时间戳 + 已读标记 */}
        <div className="flex items-center mt-1">
          {/* 自检状态徽章（仅 AI 消息）：passed=极小 ✓；revised=已自动修正；warning=仅供参考 */}
          {message.reviewStatus === "passed" && (
            <span
              className="flex items-center text-green-600 dark:text-green-400 mr-2"
              title="已通过 AI 自检"
            >
              <CheckCheck className="h-3 w-3" />
            </span>
          )}
          {message.reviewStatus === "revised" && (
            <span className="text-xs px-1.5 py-0.5 bg-blue-100 dark:bg-blue-900/50 text-blue-700 dark:text-blue-300 rounded mr-2 flex items-center">
              <RefreshCw className="h-3 w-3 mr-0.5" />
              已自动修正
            </span>
          )}
          {message.reviewStatus === "warning" && (
            <span className="text-xs px-1.5 py-0.5 bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300 rounded mr-2 flex items-center">
              <AlertTriangle className="h-3 w-3 mr-0.5" />
              自检未通过，仅供参考
            </span>
          )}
          {message.fromKnowledgeBase && (
            <span className="text-xs px-1.5 py-0.5 bg-green-100 dark:bg-green-900/50 text-green-700 dark:text-green-300 rounded mr-2 flex items-center">
              <Database className="h-3 w-3 mr-0.5" />
              知识库
              {message.contextCount && message.contextCount > 0 && (
                <span className="ml-1 text-xs opacity-75">({message.contextCount}条)</span>
              )}
            </span>
          )}
          <p className="text-xs text-gray-500 dark:text-gray-300 ml-2">
            {formatTime(message.timestamp)}
          </p>
          {message.role === "user" && (
            <span className="text-xs text-gray-400 dark:text-gray-400 ml-2">
              ✓
            </span>
          )}
        </div>
      </div>
    </div>
  );
};

/**
 * 交付回执卡片（delivery_receipt SSE 事件）
 *
 * 与回答正文解耦：即使输出自检重写了正文，回执状态仍然可见，
 * 用户不会出现"邮件已发但回答里只字未提"的感知断层。
 */
function DeliveryReceiptCard({ receipt }: { receipt: DeliveryReceipt }) {
  const ok = receipt.success;
  return (
    <div
      className={`my-2 rounded-xl border px-4 py-3 shadow-sm ${
        ok
          ? "border-emerald-200 dark:border-emerald-900/50 bg-emerald-50/60 dark:bg-emerald-950/30"
          : "border-amber-200 dark:border-amber-900/50 bg-amber-50/60 dark:bg-amber-950/30"
      }`}
    >
      <div className="flex items-start gap-2">
        {ok ? (
          <CheckCheck
            className="h-4 w-4 mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400"
            aria-hidden="true"
          />
        ) : (
          <AlertTriangle
            className="h-4 w-4 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400"
            aria-hidden="true"
          />
        )}
        <div className="min-w-0">
          <div className="text-sm font-medium text-card-foreground">
            {ok ? `已交付到 ${receipt.channel}` : `交付未完成（${receipt.channel}）`}
          </div>
          <div className="mt-0.5 text-xs text-muted-foreground break-words">
            {ok
              ? `送达 ${receipt.delivered} 个接收人${
                  receipt.refIds?.length ? ` · 回执 ${receipt.refIds.join(' / ')}` : ''
                }${receipt.idempotentHit ? ' · 幂等命中，未重复发送' : ''}`
              : (receipt.errors && receipt.errors.length > 0
                  ? receipt.errors
                  : ['未知原因']
                ).join('；')}
          </div>
          <div className="mt-1 text-[10px] text-muted-foreground/70">
            {new Date(receipt.sentAt).toLocaleString('zh-CN')}
          </div>
        </div>
      </div>
    </div>
  );
}

export default ChatBubble;
