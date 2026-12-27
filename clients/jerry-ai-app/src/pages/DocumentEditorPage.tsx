/**
 * DocumentEditorPage - 文档编辑器页面
 *
 * 职责：
 *   - 加载文档元信息（标题等）
 *   - 管理编辑器内容的本地状态 + 持久化（M1 阶段先用 localStorage 兜底）
 *   - 提供顶部操作栏：返回、标题展示、保存按钮、未保存指示
 *
 * M1 阶段策略：
 *   - 后端 contentJson 字段尚未落地，本期先用 localStorage 持久化（key: editor-draft-${id}）
 *   - 提供 TODO 标记，待后端接口完成后切换为 PUT /documents/:id/content
 *   - 不强制要求 documentId 必须存在的远端文档，未传 id 时进入"草稿模式"
 *
 * 路由约定（M1.5 多窗口阶段会用到）：
 *   - URL: /editor/:id?windowMode=standalone
 *   - standalone 模式下隐藏全局侧边栏（M1.5 接入）
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Save,
  Loader2,
  CheckCircle2,
  UploadCloud,
  BookOpen,
  Sparkles,
  PanelRightClose,
  Download,
  ShieldCheck,
  ListTree,
  Eye,
  PencilLine,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PopupMenu } from '@/components/ui/popup-menu';
import {
  DocumentEditor,
  type Editor,
  type JSONContent,
} from '@/components/Editor/DocumentEditor';
import { EditorToolbar } from '@/components/Editor/EditorToolbar';
import { SelectionToolbar } from '@/components/Editor/SelectionToolbar';
import { SheetHeaderBar } from '@/components/Editor/SheetHeaderBar';
import { KnowledgePanel } from '@/components/Editor/panels/KnowledgePanel';
import { AIWritingPanel } from '@/components/Editor/panels/AIWritingPanel';
import { TableRulesPanel } from '@/components/Editor/panels/TableRulesPanel';
import { TocPanel } from '@/components/Editor/panels/TocPanel';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { cn } from '@/utils/index';
import {
  getDocument,
  getDocumentContent,
  saveDocumentContent,
  saveDocumentDraft,
  getDocumentByTitle,
  getDocumentVersions,
  publishToVectorStore,
  exportVersion,
  type DocumentItem,
} from '@/lib/api';
import { PreviewPane } from '@/components/Editor/PreviewPane';
import {
  consumeTransientContent,
  isTauri,
  readHashQueryValue,
} from '@/lib/window';
import { parseCitationAnchorPayload } from '@/lib/citation-markdown';
import {
  buildAnchorLocateFeedback,
  findLatestNonTxtVersion,
  isAnchorVersionStale,
  locateAnchorInEditor,
  type AnchorLocateFeedback,
} from '@/components/Editor/anchor-locate';
import {
  docContainsTable,
  flattenDocText,
  isSheetStructuredText,
  maxTableRowCount,
  sheetTextToTableDoc,
  tableDocToSheetText,
  TABLE_SOFT_ROW_LIMIT,
} from '@/lib/table-convert';
import { API_BASE_URL } from '@/lib/constants';

export interface DocumentEditorPageProps {
  /** 要编辑的文档 ID；不传则进入草稿模式 */
  documentId?: number;
  /** 关闭/返回回调，由父级路由处理（M1 没有 react-router，由调用方控制显示/隐藏） */
  onClose?: () => void;
  /** 是否为独立窗口模式（M1.5 多窗口启用时为 true） */
  standalone?: boolean;
}

/** localStorage 草稿 key */
const draftKey = (id?: number) => `editor-draft-${id ?? 'new'}`;

/** 空文档 */
const EMPTY_DOC: JSONContent = {
  type: 'doc',
  content: [{ type: 'paragraph' }],
};

/**
 * xlsx 来源内容表格化：把"sheet 结构化文本段落"转换为 heading + table 节点。
 *
 * 兜底策略（宁可不转，不可转坏）：
 *   - 已含表格（新编辑器保存过）→ 原样返回，不重复转换；
 *   - 内容识别不出 sheet 结构（且无 sourceFormat 提示）→ 原样返回；
 *   - 转换层内部自检失败会自动降级纯文本，任何异常都捕获后原样返回，
 *     保证加载流程永不因表格化而失败。
 *
 * @param json 加载到的文档内容（可能来自后端 contentJson / 聊天 transient / 本地草稿）
 * @param xlsxHint 明确的 Excel 来源信号（sourceFormat 或扩展名），放宽判定条件
 * @returns 表格化后的 doc；不需要/不能转换时返回 null（调用方用原内容）
 */
function tryConvertSheetContent(
  json: JSONContent,
  xlsxHint = false,
): JSONContent | null {
  try {
    if (docContainsTable(json)) return null;
    // 带换行恢复的提取：块级边界补 '\n'，否则 sheet 边界行会与下一个 Sheet 标题粘连
    const text = flattenDocText(json);
    if (!text.trim()) return null;
    // 无明确信号时要求内容能识别出 sheet 结构，避免把普通文档误转成表格
    if (!xlsxHint && !isSheetStructuredText(text)) return null;
    const { doc } = sheetTextToTableDoc(text);
    return doc;
  } catch (err) {
    // 表格化失败一律降级为原始内容（段落形态），不阻塞文档打开
    console.warn('[DocumentEditorPage] Excel 表格化失败，保留纯文本渲染', err);
    return null;
  }
}

/**
 * 加载内容时的表格化入口（contentJson 优先，contentText 兜底恢复）。
 *
 * 历史坏数据恢复：此前 xlsx 的 contentJson 走了 markdown 转换器，连续行被合并成
 * 单段落（换行结构丢失），基于 contentJson 已无法还原 sheet 结构；而 contentText
 * 始终保留原始逐行 sheet 文本，据此重建表格。json 已含表格时直接返回 null
 * （调用方原样使用 json，不重复转换）。
 *
 * @param json 后端/草稿的 contentJson（可能为 null）
 * @param contentText 后端 contentText（原始逐行文本，用于兜底）
 * @param xlsxHint 明确的 Excel 来源信号
 * @returns 转换后的表格 doc；无需转换/无法转换时返回 null
 */
function resolveLoadedContent(
  json: JSONContent | null | undefined,
  contentText: string | null | undefined,
  xlsxHint = false,
): JSONContent | null {
  if (json && docContainsTable(json)) return null;
  const fromJson = json ? tryConvertSheetContent(json, xlsxHint) : null;
  // contentJson 转换已产出表格 → 采用；否则尝试用 contentText 恢复（优先级更高，
  // 因为坏数据转出来的可能是无表格的纯文本降级形态）
  if (fromJson && docContainsTable(fromJson)) return fromJson;
  if (contentText && isSheetStructuredText(contentText)) {
    try {
      const { doc } = sheetTextToTableDoc(contentText);
      if (docContainsTable(doc)) return doc;
    } catch (err) {
      console.warn('[DocumentEditorPage] 从 contentText 恢复表格失败', err);
    }
    // contentText 确认是 sheet 文本但表格化未产出（超硬限降级/解析异常）：
    // 返回 null 用原 json，不采用 fromJson——坏 contentJson 的转换产物含
    // 冗余 heading（sheet 名吞并整行数据），比原 json 更差
    return null;
  }
  return fromJson;
}

/** 锚点定位遇到"编辑器内容尚未同步"时的重试上限，防极端情况下无限循环 */
const ANCHOR_MAX_ATTEMPTS = 5;

export default function DocumentEditorPage({
  documentId,
  onClose,
  standalone = false,
}: DocumentEditorPageProps) {
  const [doc, setDoc] = useState<DocumentItem | null>(null);
  const [content, setContent] = useState<JSONContent>(EMPTY_DOC);
  const [loading, setLoading] = useState<boolean>(!!documentId);
  const [saving, setSaving] = useState<boolean>(false);
  const [publishing, setPublishing] = useState<boolean>(false);
  const [dirty, setDirty] = useState<boolean>(false);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editorInstance, setEditorInstance] = useState<Editor | null>(null);
  const editorRef = useRef<Editor | null>(null);

  /** 右侧面板：是否展开 + 当前 Tab */
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [rightPanelTab, setRightPanelTab] = useState<
    'toc' | 'knowledge' | 'aiwriting' | 'rules'
  >('knowledge');

  /** 主区视图：edit 编辑 | preview 预览（方案三第二步：原模原样查看） */
  const [mainView, setMainView] = useState<'edit' | 'preview'>('edit');

  /**
   * 原始上传格式（最新非 txt 版本的 fileType，与预览/下载的类型判定同一规则）。
   * 表头行确认条只对 Excel 来源文档有意义（纠正上传时启发式识别的表头行号，
   * 写 HeaderRow 指令走 sheet 序列化）；md/docx/pdf 来源的表格是普通文档表格，
   * 表头纠正是无操作——此前只按"内容含表格"显示，md 长文档（44 张表）会把
   * 确认条撑出 8 行且下拉全部无效，是 UI 误导。
   */
  const [sourceFileType, setSourceFileType] = useState<string | null>(null);
  /**
   * 预览类型与渲染源（业界惯例：预览渲染活内容，编辑后点预览即见新内容）。
   * 类型判定按「最新非 txt 版本」（原始上传格式），不能按最新版本判断——
   * 编辑器保存会追加 txt 快照版本，会污染类型判定。
   * - docx 文档：exportVersion 走 document.contentJson（活内容）重造，编辑保存后即所见；
   * - pdf 文档：双视图——编辑过（存在 txt 快照）默认「编辑后内容」（同 docx 活内容
   *   链路），可切回「原样 PDF」（原始上传字节，不含编辑内容）；未编辑过直接原样 PDF；
   * - md 文档：网页渲染（与聊天同一 MarkdownRenderer），内容取 exportVersion('md')，
   *   与"导出 .md"同一份字节；
   * - xlsx 不进入预览态（网格视图即原样）。
   */
  const [previewInfo, setPreviewInfo] = useState<{
    /** 当前视图：md = 网页渲染 markdown；docx = 编辑后内容（活内容重造）；pdf = 原样 PDF */
    kind: 'docx' | 'pdf' | 'md';
    /** 当前视图渲染所用版本 id */
    versionId: number;
    /** 编辑后内容视图的版本 id（仅 PDF 文档存在，切回时使用） */
    editedVersionId?: number;
    /** 原始 PDF 文件地址（仅 PDF 文档存在，经 /files/ 静态服务） */
    pdfUrl?: string;
    /** 原始 PDF 版本 id（仅 PDF 文档存在，切回原样时使用） */
    pdfVersionId?: number;
  } | null>(null);

  /** 当前文档 ID（草稿保存后更新，后续保存走已有文档逻辑） */
  const [currentDocId, setCurrentDocId] = useState<number | undefined>(
    documentId,
  );

  // 同步 documentId prop → currentDocId state
  // useState 只在首次挂载取初始值，切换文档时 prop 变化不会自动更新 state
  // 不同步会导致 KnowledgePanel 的 filter 用旧 documentId，搜出旧文档的内容
  useEffect(() => {
    setCurrentDocId(documentId);
    // 切换文档必须重置预览态：previewInfo 里的 versionId / pdfUrl 指向
    // 旧文档的版本文件，不重置会把上一个文档的内容原样渲染出来
    setMainView('edit');
    setPreviewInfo(null);
    console.log('[DocumentEditorPage] documentId 变化，同步 currentDocId', {
      old: currentDocId,
      new: documentId,
    });
  }, [documentId]);

  /**
   * 待定位的引用锚点（RAG 可验证生成闭环）
   * 两个来源统一进入 pending 队列，编辑器内容就绪后消费一次：
   *   1. 独立窗口 URL query 的 anchor（新建窗口场景，URLSearchParams 已自动解码）
   *   2. Tauri `editor-anchor` 事件（窗口已存在场景，payload 为 encodeURIComponent 串需手动解码）
   *
   * 用递增 seq 而非裸字符串：用户连续点击同一个引用角标时载荷完全相同，
   * 裸字符串 setState 会被 React 判定为无变化而不触发定位；携带 seq 保证
   * 每次点击都重新执行定位并给出反馈。
   */
  interface PendingAnchorRequest {
    value: string;
    seq: number;
  }
  const [pendingAnchor, setPendingAnchor] =
    useState<PendingAnchorRequest | null>(null);
  const anchorRequestSeqRef = useRef(0);
  const enqueuePendingAnchor = useCallback((value: string): void => {
    anchorRequestSeqRef.current += 1;
    setPendingAnchor({ value, seq: anchorRequestSeqRef.current });
  }, []);

  /**
   * 锚点未命中提示：非阻塞浮层文案，null 表示不显示。
   * 用浮层而非 alert——定位失败是"降级为普通打开"，不是错误，
   * 阻塞式弹窗会打断用户阅读文档本身。
   */
  const [anchorNotice, setAnchorNotice] = useState<AnchorLocateFeedback | null>(
    null,
  );

  // 锚点来源 1：独立窗口 URL query（新建窗口场景；URLSearchParams.get 已自动解码）
  useEffect(() => {
    const anchor = readHashQueryValue('anchor');
    if (anchor) enqueuePendingAnchor(anchor);
  }, [enqueuePendingAnchor]);

  // 锚点来源 2：Tauri 事件（编辑器窗口已存在时，Rust 端 emit 推送新锚点）
  // 仅 Tauri 桌面端注册；payload 是前端 encodeURIComponent 后的编码串，需手动解码
  useEffect(() => {
    if (!isTauri()) return;
    // listen 注册是异步的：组件先卸载、监听器后注册成功时，
    // 靠 disposed 标志在 resolve 后立即反注册，避免泄漏一个事件监听器
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import('@tauri-apps/api/event')
      .then(({ listen }) =>
        listen<string>('editor-anchor', (e) => {
          try {
            enqueuePendingAnchor(decodeURIComponent(e.payload));
          } catch {
            enqueuePendingAnchor(e.payload);
          }
        }),
      )
      .then((fn) => {
        if (disposed) {
          fn();
          return;
        }
        unlisten = fn;
      })
      .catch((err) =>
        console.warn('[DocumentEditorPage] 注册 editor-anchor 监听失败', err),
      );
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [enqueuePendingAnchor]);

  // 消费锚点：编辑器实例就绪后定位一次；内容尚未同步（stale）时限次重试
  const anchorAttemptsRef = useRef(0);
  const anchorAttemptSeqRef = useRef(0);
  const [anchorRetryTick, setAnchorRetryTick] = useState(0);
  /** 最新非 txt 版本 id（plan 5.1 版本失效比对；load 时写入） */
  const latestNonTxtVersionIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!pendingAnchor || !editorInstance || loading) return;
    // 新请求到来时重置旧请求的 stale 重试计数
    if (anchorAttemptSeqRef.current !== pendingAnchor.seq) {
      anchorAttemptSeqRef.current = pendingAnchor.seq;
      anchorAttemptsRef.current = 0;
    }
    // DocumentEditor 的 value→Tiptap 同步走 queueMicrotask，本 effect 同步执行时
    // editor.state.doc 可能仍是旧内容（如 EMPTY_DOC），直接匹配会误报"未命中"。
    // 推迟到宏任务：微任务队列（含 setContent）必然已执行完毕，文档内容已就位。
    const request = pendingAnchor;
    const anchor = request.value;
    const timer = window.setTimeout(() => {
      // 载荷解析在消费点统一做（两个锚点来源传的都是不透明串）：
      // 版本化对象 { v, chunk, span?, hint? } → chunk 范围 + 已验证片段（span）
      // 或旧消息句子提示（hint）；纯串（旧消息/查看原文）→ 整体作为 chunk，
      // 只做范围高亮
      const parsedAnchor = parseCitationAnchorPayload(anchor);
      const outcome = locateAnchorInEditor(editorInstance, parsedAnchor);
      if (
        outcome.status === 'stale' &&
        anchorAttemptsRef.current < ANCHOR_MAX_ATTEMPTS
      ) {
        // 内容还没到位：保留 pendingAnchor，通过 tick 变化触发本 effect 下一次重试
        anchorAttemptsRef.current += 1;
        setAnchorRetryTick((t) => t + 1);
        return;
      }
      anchorAttemptsRef.current = 0;
      // 只有仍是本次请求时才清空；若执行期间来了新锚点（seq 变化），保留新请求
      setPendingAnchor((prev) =>
        prev && prev.seq === request.seq ? null : prev,
      );
      // plan 5.1：版本失效提示（非阻塞，定位照常执行；缺失 legacy 数据不提示）
      const versionMismatch = isAnchorVersionStale(
        parsedAnchor.versionId,
        latestNonTxtVersionIdRef.current,
      );
      // 分层反馈：精确原文/章节/段落/来源块/仅文档/未命中都要给用户明确交代，
      // 静默或无差别报错都会让用户误以为定位功能没生效
      setAnchorNotice(buildAnchorLocateFeedback(outcome, versionMismatch));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    pendingAnchor,
    editorInstance,
    loading,
    anchorRetryTick,
  ]);

  // 锚点未命中提示 5 秒后自动消失，避免长期占据顶部空间
  useEffect(() => {
    if (!anchorNotice) return;
    const timer = window.setTimeout(() => setAnchorNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [anchorNotice]);

  // 标题展示
  const title = useMemo(() => {
    if (doc) return doc.title;
    if (documentId) return `文档 #${documentId}`;
    return '未命名草稿';
  }, [doc, documentId]);

  // 初始化：优先从后端获取内容，失败时回退到 localStorage 草稿
  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        if (documentId) {
          // 1. 拉取后端文档元信息
          const remote = await getDocument(documentId);
          if (cancelled) return;
          setDoc(remote);

          // 2. 拉取后端编辑器内容（失败时回退草稿）
          try {
            const content = await getDocumentContent(documentId);
            if (cancelled) return;
            if (content.contentJson) {
              const json = content.contentJson as JSONContent;
              // xlsx 来源的旧版本可能是纯段落形态：能识别 sheet 结构则表格化；
              // contentJson 结构已坏（markdown 合并吞换行）时用 contentText 恢复
              setContent(
                resolveLoadedContent(json, content.contentText) ?? json,
              );
            } else {
              // 后端无 contentJson 时：xlsx 逐行文本可直接重建表格（contentText 兜底），
              // 否则尝试本地草稿
              const recovered = content.contentText
                ? resolveLoadedContent(null, content.contentText)
                : null;
              if (recovered) {
                setContent(recovered);
              } else {
                const cached = localStorage.getItem(draftKey(documentId));
                if (cached) {
                  try {
                    setContent(JSON.parse(cached) as JSONContent);
                  } catch {
                    // 损坏的缓存忽略
                  }
                }
              }
            }
          } catch (err) {
            // 接口失败时回退本地草稿
            const cached = localStorage.getItem(draftKey(documentId));
            if (cached) {
              try {
                if (!cancelled) setContent(JSON.parse(cached) as JSONContent);
              } catch {
                // 损坏的缓存忽略
              }
            }
            // 仅记录，不阻塞渲染
            console.warn('加载远端内容失败，已回退本地草稿', err);
          }

          // 3. 原始上传格式（表头确认条只在 Excel 来源时显示；失败不阻塞加载）
          try {
            const versions = await getDocumentVersions(documentId);
            if (cancelled) return;
            const original = findLatestNonTxtVersion(versions);
            setSourceFileType(original?.fileType ?? null);
            // plan 5.1：记录"最新非 txt 版本" id 供引用锚点的版本失效比对
            // （docx/pdf 编辑保存会追加 txt 快照版本，按"最新非 txt"规则取，
            //  否则编辑一次就全员误报"版本已更新"）
            latestNonTxtVersionIdRef.current = original
              ? String(original.id)
              : null;
          } catch (err) {
            console.warn('[DocumentEditorPage] 加载版本列表失败', err);
          }
        } else {
          // 草稿模式：优先读取跨窗口传递的临时内容（聊天里"在编辑器中打开"）
          const transient = consumeTransientContent();
          console.log(
            '[Editor] 草稿模式启动，临时内容:',
            transient ? `命中(${transient.fileName})` : '未命中',
          );
          if (transient) {
            // Excel 来源信号：sourceFormat 标记或扩展名（旧消息卡片无 sourceFormat，靠扩展名兜底）
            const xlsxHint =
              transient.sourceFormat === 'xlsx' ||
              /\.(xlsx|xls)$/i.test(transient.fileName);
            // 先按文件名查后端，找到则走已有文档模式加载最新内容
            // （聊天卡片的 documentId 可能缺失，但后端可能已通过编辑器保存创建了同名文档）
            const title = transient.fileName.replace(/\.[^/.]+$/, '');
            let foundRemote = false;
            try {
              const existingDoc = await getDocumentByTitle(title);
              if (existingDoc && !cancelled) {
                // 找到已有文档 → 切换为已有文档模式，从后端加载最新内容
                setCurrentDocId(existingDoc.id);
                setDoc(existingDoc);
                try {
                  const contentResp = await getDocumentContent(existingDoc.id);
                  if (!cancelled && contentResp.contentJson) {
                    const json = contentResp.contentJson as JSONContent;
                    setContent(
                      resolveLoadedContent(
                        json,
                        contentResp.contentText,
                        xlsxHint,
                      ) ?? json,
                    );
                  }
                } catch {
                  // 加载远端内容失败，用 transient 快照兜底
                  if (!cancelled) {
                    const json = transient.contentJson as JSONContent;
                    setContent(
                      resolveLoadedContent(json, undefined, xlsxHint) ?? json,
                    );
                  }
                }
                foundRemote = true;
                // 已有文档的来源格式以版本记录为准（transient 提示仅作兜底）
                try {
                  const versions = await getDocumentVersions(existingDoc.id);
                  if (!cancelled) {
                    const original = findLatestNonTxtVersion(versions);
                    setSourceFileType(original?.fileType ?? (xlsxHint ? 'xlsx' : null));
                  }
                } catch {
                  if (!cancelled) setSourceFileType(xlsxHint ? 'xlsx' : null);
                }
              }
            } catch {
              // 查找失败，走 transient 兜底
            }

            // 后端未找到 → 用 transient 的旧快照（来源格式由 transient 提示决定）
            if (!foundRemote && !cancelled) {
              const json = transient.contentJson as JSONContent;
              setContent(resolveLoadedContent(json, undefined, xlsxHint) ?? json);
              setSourceFileType(xlsxHint ? 'xlsx' : null);
              setDoc({
                id: 0,
                title: transient.fileName,
                description: null,
                tags: [],
                currentVersionId: null,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              });
            }
          } else {
            // 没有临时内容 → 尝试本地草稿
            const cached = localStorage.getItem(draftKey(documentId));
            if (cached) {
              try {
                if (!cancelled) setContent(JSON.parse(cached) as JSONContent);
              } catch {
                // 损坏的缓存忽略
              }
            }
          }
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '加载文档失败');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [documentId]);

  // 编辑器内容变化
  const handleChange = useCallback((json: JSONContent) => {
    setContent(json);
    setDirty(true);
  }, []);

  /**
   * 从 Tiptap JSONContent 提取纯文本
   * 用于后端 RAG 分块；递归遍历所有 text 节点，块级节点之间补换行。
   * 表格节点按行提取：单元格用逗号连接、行间换行（避免单元格文字粘连成一坨）。
   */
  const extractText = useCallback((node: JSONContent): string => {
    if (!node) return '';
    if (node.type === 'text') return node.text ?? '';
    // image 块节点（文档导入还原的可访问图片）：输出 alt 文本占位，
    // 保证重存后 contentText 仍标注图片位置（AI/RAG 可见图注语义）
    if (node.type === 'image') {
      const alt = (node.attrs?.alt as string | null)?.trim() ?? '';
      return alt ? `[图片: ${alt}]` : '[图片]';
    }
    if (node.type === 'table') {
      const rows = (node.content ?? []).filter((r) => r.type === 'tableRow');
      if (rows.length === 0) return '';
      const lines = rows.map((row) =>
        (row.content ?? [])
          .map((cell) => extractText(cell).replace(/\n+$/, ''))
          .join(','),
      );
      return lines.join('\n') + '\n';
    }
    const blockTypes = new Set([
      'paragraph',
      'heading',
      'blockquote',
      'codeBlock',
      'listItem',
      'taskItem',
    ]);
    const childTexts = (node.content ?? []).map(extractText);
    const joined = childTexts.join('');
    return blockTypes.has(node.type ?? '') ? joined + '\n' : joined;
  }, []);

  /**
   * 生成用于持久化/RAG/导出的内容文本。
   * 含表格的文档优先走 tableDocToSheetText（sheet 结构化文本：Sheet 标题 + CSV），
   * 服务端 ?format=xlsx 导出据此还原工作簿；序列化失败或无表时回退 extractText 原路径。
   */
  const buildContentText = useCallback(
    (json: JSONContent): string => {
      if (docContainsTable(json)) {
        const sheetText = tableDocToSheetText(json);
        if (sheetText) return sheetText;
      }
      return extractText(json).trim();
    },
    [extractText],
  );

  // 保存
  const handleSave = useCallback(async () => {
    setSaving(true);
    setError(null);
    try {
      const contentText = buildContentText(content);

      if (currentDocId) {
        // 已有文档 → 直接保存（内容变了会自动创建新版本）
        await saveDocumentContent(currentDocId, {
          contentJson: content,
          contentText,
        });
        // 同步清理本地草稿（保存成功后不再需要）
        localStorage.removeItem(draftKey(currentDocId));
      } else if (doc?.title) {
        // 草稿模式且有文件名 → 按文件名保存（创建文档或新增版本）
        const result = await saveDocumentDraft(doc.title, content, contentText);
        setCurrentDocId(result.document.id);
        // 更新 doc 元信息
        setDoc(result.document);
        // 清理草稿模式的本地缓存
        localStorage.removeItem(draftKey(undefined));
      } else {
        // 纯草稿（无文件名）→ 仅本地
        localStorage.setItem(draftKey(documentId), JSON.stringify(content));
      }
      setDirty(false);
      setSavedAt(new Date());
    } catch (err) {
      // 保存失败时把内容存到 localStorage 作为离线兜底，避免数据丢失
      try {
        localStorage.setItem(draftKey(currentDocId), JSON.stringify(content));
      } catch {
        // 存储满 / 隐私模式忽略
      }
      setError(
        err instanceof Error ? err.message : '保存失败，已暂存到本地草稿',
      );
    } finally {
      setSaving(false);
    }
  }, [content, currentDocId, doc, buildContentText]);

  /**
   * 发布到知识库
   * 先保存未保存的修改，再调 publishToVectorStore 向量化 + 激活
   * 需要获取最新版本 ID（DRAFT 版本 currentVersionId 可能为 null）
   * 注意：扫描门禁命中的版本只会暂扣进安全复核队列，并未真正入库，必须按 scanGate 区分提示
   */
  const handlePublish = useCallback(async () => {
    if (!currentDocId) return;
    setPublishing(true);
    setError(null);
    try {
      // 先保存未保存的修改
      if (dirty) {
        const contentText = buildContentText(content);
        await saveDocumentContent(currentDocId, {
          contentJson: content,
          contentText,
        });
        setDirty(false);
        setSavedAt(new Date());
      }

      // 获取最新版本
      const versions = await getDocumentVersions(currentDocId);
      if (!versions || versions.length === 0) {
        throw new Error('未找到可发布的版本');
      }
      // 取最新版本（按 versionNumber 降序）
      const latestVersion = versions.reduce((a, b) =>
        a.versionNumber > b.versionNumber ? a : b,
      );

      const result = await publishToVectorStore(currentDocId, latestVersion.id);
      setSavedAt(new Date());
      // 扫描门禁关闭时 scanGate 为 null，保持旧行为；拦截级与可疑级都会暂扣进安全复核队列
      const verdict = result.scanGate?.verdict;
      if (verdict === 'needs_review' || verdict === 'blocked') {
        const message =
          '安全扫描发现问题，该版本已暂扣等待「安全复核」确认；请到 文档管理 → 安全复核 中点击通过后才会入库';
        setError(message);
        alert(message);
        return;
      }
      setError(null);
      // 用 alert 提示成功（编辑器窗口可能没有 toast 系统）
      alert('已发布到知识库');
    } catch (err) {
      setError(err instanceof Error ? err.message : '发布失败');
    } finally {
      setPublishing(false);
    }
  }, [currentDocId, dirty, content, buildContentText]);

  // ==================== 表格（Excel 网格化）支持 ====================

  /** 表格行数性能提示（非阻塞浮层，手动关闭后本次会话不再打扰） */
  const [tableNotice, setTableNotice] = useState<string | null>(null);
  const [tableNoticeDismissed, setTableNoticeDismissed] = useState(false);
  useEffect(() => {
    if (loading || tableNoticeDismissed) return;
    const rows = maxTableRowCount(content);
    // 500~2000 行可编辑但可能卡顿（>2000 行在转换层已被硬限降级，不会出现在表格态）
    setTableNotice(
      rows > TABLE_SOFT_ROW_LIMIT
        ? `当前表格约 ${rows} 行，编辑可能略卡顿，建议拆分工作表`
        : null,
    );
  }, [content, loading, tableNoticeDismissed]);

  const [downloading, setDownloading] = useState(false);

  /**
   * 切换编辑/预览视图（方案三第二步）。
   * 进入预览前先自动保存未保存修改（预览要反映最新内容），再解析预览方式。
   *
   * 文档类型判定必须用「最早版本（原始上传）」的 fileType，不能用最新版本：
   * 编辑器每次保存都会追加一个 txt 内容快照版本（原始 pdf/docx 版本原封不动），
   * PDF/Word 文档编辑保存后最新版本是 txt，按最新版本判断会把 PDF 误判成 txt。
   *
   * 预览方式：
   *   - pdf：渲染原始 pdf 版本的 fileUrl（编辑不改动 PDF 原始字节）；
   *   - docx：按最新版本文件重造 Blob（exportVersion 语义），所见即编辑后内容；
   *   - xlsx：网格视图即原样，无需预览；
   *   - txt/md 等纯文本：同 docx 走 Blob 重造。
   */
  const handleTogglePreview = useCallback(async () => {
    if (!currentDocId) {
      setError('草稿尚未保存，请先保存后再预览');
      return;
    }
    if (mainView === 'edit') {
      try {
        if (dirty) {
          const contentText = buildContentText(content);
          await saveDocumentContent(currentDocId, {
            contentJson: content,
            contentText,
          });
          setDirty(false);
          setSavedAt(new Date());
        }
        const versions = await getDocumentVersions(currentDocId);
        if (!versions || versions.length === 0) {
          throw new Error('未找到可预览的版本，请先保存文档');
        }
        const latest = versions.reduce((a, b) =>
          a.versionNumber > b.versionNumber ? a : b,
        );
        // 预览类型跟随「最近一次上传的原始文件」= 最新非 txt 版本：
        // 编辑器每次保存追加的 txt 快照不参与类型判定（根因修复，不再被 txt 污染）；
        // 用「最新非 txt」而非「最早版本」，是因为"新增版本"可能换格式
        // （pdf v1 → docx v2），预览应跟随最新格式
        const originalFile = versions
          .slice()
          .sort((a, b) => b.versionNumber - a.versionNumber)
          .find((v) => v.fileType !== 'txt');
        if (!originalFile) {
          throw new Error('未找到原始文件版本，无法原样预览');
        }
        if (originalFile.fileType === 'pdf') {
          // 原始 PDF 文件地址：版本 fileUrl 在库里存的是相对 uploads 根目录的
          // 路径（documents/{id}/v{n}/document.pdf），经 main.ts 的 /files 静态
          // 服务对外暴露，完整地址 = API基址 + /files/ + fileUrl。
          // 必须用 constants 的 API_BASE_URL（带 localhost:3000 兜底）：
          // import.meta.env.VITE_API_BASE_URL 在前端构建中是 undefined，
          // 拼出相对路径会让 pdfjs 报 Invalid PDF url data
          const raw = originalFile.fileUrl;
          const absolute =
            raw.startsWith('http') || raw.startsWith('blob:')
              ? raw
              : raw.startsWith('/')
                ? `${API_BASE_URL}${raw}`
                : `${API_BASE_URL}/files/${raw}`;
          // 双视图（业界惯例：预览渲染活内容）——编辑过（存在 txt 快照版本）的
          // PDF 默认「编辑后内容」，点预览直接看到修改；未编辑过直接原样 PDF
          const hasEdits = versions.some((v) => v.fileType === 'txt');
          setPreviewInfo(
            hasEdits
              ? {
                  kind: 'docx',
                  versionId: latest.id,
                  editedVersionId: latest.id,
                  pdfUrl: absolute,
                  pdfVersionId: originalFile.id,
                }
              : {
                  kind: 'pdf',
                  versionId: originalFile.id,
                  pdfUrl: absolute,
                  pdfVersionId: originalFile.id,
                },
          );
        } else if (originalFile.fileType === 'xlsx') {
          setError('Excel 网格视图即为原样内容，无需预览');
          return;
        } else if (originalFile.fileType === 'md') {
          // markdown 文档：走网页渲染（与聊天同一渲染器），内容取自服务端
          // exportVersion('md')——它由 contentJson 反序列化而来，与"导出 .md"
          // 下载到的是同一份字节，预览/导出天然一致
          setPreviewInfo({ kind: 'md', versionId: latest.id });
        } else {
          // docx / txt 等：按最新版本文件重造 Blob（编辑保存后即所见）
          setPreviewInfo({ kind: 'docx', versionId: latest.id });
        }
        setMainView('preview');
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : '进入预览失败');
        return;
      }
    } else {
      setMainView('edit');
    }
  }, [mainView, currentDocId, dirty, content, buildContentText]);

  /**
   * 通用 Blob 下载：按环境分流（与 DocumentManager.handleExportVersion 同一模式）：
   *   - Tauri：系统保存对话框 + fs 写文件（WebView 默认拒绝 <a download>，
   *     纯浏览器方案在桌面端点击无反应）；
   *   - 浏览器：Blob URL + 临时 <a> 触发下载。
   */
  const downloadBlob = useCallback(async (blob: Blob, fileName: string) => {
    if (isTauri()) {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const { writeFile } = await import('@tauri-apps/plugin-fs');
      const filePath = await save({ defaultPath: fileName });
      if (!filePath) return; // 用户取消保存
      const buf = new Uint8Array(await blob.arrayBuffer());
      await writeFile(filePath, buf);
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, []);

  /**
   * 下载文档：取最新版本导出（编辑后的内容随保存进入最新版本）。
   * 格式按**原始上传类型**决定（最新非 txt 版本的 fileType）：
   *   - xlsx 来源 → Excel（服务端把 sheet 结构化文本还原为工作簿，LookupFill
   *     导出为 INDEX/MATCH 真实公式）；
   *   - 其他（docx/pdf/txt/md 来源）→ Word（服务端从活内容 contentJson 重造，
   *     含静态目录）。
   * 注意不能用"当前内容是否含表格"（hasTable）分流：PDF/Word 文档里解析出的
   * 表格不代表这是 Excel 文档，按内容分流会把 PDF 导成 xlsx。
   * 文件名兜底：title 若带扩展名（老数据）先去掉，避免 xxx.xlsx.xlsx。
   */
  /**
   * 下载文档：取最新版本导出（编辑后的内容随保存进入最新版本）。
   * 格式按**原始上传类型**决定（最新非 txt 版本的 fileType），与预览类型判定同一规则：
   *   - xlsx 来源 → Excel（服务端把 sheet 结构化文本还原为工作簿，LookupFill
   *     导出为 INDEX/MATCH 真实公式）；
   *   - pdf 来源 → PDF（服务端从活内容重造，固定模板排版，编辑前后零样式漂移）；
   *   - md 来源 → .md 原文（服务端从 contentJson 反序列化，与预览同一份字节）；
   *   - 其他（docx/txt 来源）→ Word（服务端从活内容 contentJson 重造，含静态目录）。
   * 注意不能用"当前内容是否含表格"（hasTable）分流：PDF/Word 文档里解析出的
   * 表格不代表这是 Excel 文档，按内容分流会把 PDF 导成 xlsx。
   * 文件名兜底：title 若带扩展名（老数据）先去掉，避免 xxx.pdf.pdf。
   */
  const handleDownloadDocument = useCallback(async () => {
    if (!currentDocId) return;
    setDownloading(true);
    setError(null);
    try {
      // 先保存未保存修改：导出走最新版本，未保存的内容不进版本就会缺失
      // （与预览/发布入口同一守卫——三个出口都必须保证"所见即所得"）
      if (dirty) {
        const contentText = buildContentText(content);
        await saveDocumentContent(currentDocId, {
          contentJson: content,
          contentText,
        });
        setDirty(false);
        setSavedAt(new Date());
      }
      const versions = await getDocumentVersions(currentDocId);
      if (!versions || versions.length === 0) {
        throw new Error('未找到可下载的版本，请先保存文档');
      }
      const latestVersion = versions.reduce((a, b) =>
        a.versionNumber > b.versionNumber ? a : b,
      );
      // 与预览类型判定同一规则：最新非 txt 版本 = 最近一次上传的原始文件
      const original = findLatestNonTxtVersion(versions);
      const format: 'xlsx' | 'docx' | 'pdf' | 'md' =
        original?.fileType === 'xlsx'
          ? 'xlsx'
          : original?.fileType === 'pdf'
            ? 'pdf'
            : original?.fileType === 'md'
              ? // md 来源：导出 .md 原文（服务端从 contentJson 反序列化，
                // 与预览渲染的是同一份 markdown 文本）
                'md'
              : 'docx';
      const blob = await exportVersion(
        currentDocId,
        latestVersion.id,
        format,
        format === 'xlsx' ? { withFormulas: true } : undefined,
      );
      const baseName = title.replace(/\.(xlsx|xls|docx|doc|pdf|md|txt)$/i, '');
      await downloadBlob(blob, `${baseName}.${format}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '下载失败');
    } finally {
      setDownloading(false);
    }
  }, [currentDocId, dirty, content, buildContentText, title, downloadBlob]);

  // 快捷键：Ctrl/Cmd + S 保存
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const isSave = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's';
      if (isSave) {
        e.preventDefault();
        if (!saving && dirty) void handleSave();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [saving, dirty, handleSave]);

  // 离开/关闭未保存提示
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!dirty) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  // 顶部状态文本
  const statusText = useMemo(() => {
    if (saving) return '保存中...';
    if (dirty) return '有未保存的修改';
    if (savedAt) return `已保存 · ${savedAt.toLocaleTimeString()}`;
    return '尚未编辑';
  }, [saving, dirty, savedAt]);

  return (
    // 底部避让：移动端软键盘弹出时，安卓原生 insets 桥把键盘高度注入 --safe-keyboard，
    // 根容器预留等高 padding 让编辑区收缩到键盘上方（与 ChatAgent 同一套避让体系），
    // 否则键盘会盖住正在编辑的底部文字；桌面端这些变量恒为 0，无任何影响
    <div className="flex flex-col h-full w-full bg-background text-foreground cyberpunk-editor-page pb-[calc(var(--safe-bottom)+var(--safe-keyboard))]">
      {/* 顶部栏 */}
      <header className="flex items-center justify-between px-4 py-2 border-b border-border bg-background/80 backdrop-blur cyberpunk-editor-header">
        <div className="flex items-center gap-2 min-w-0">
          {!standalone && onClose && (
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={onClose}
              title="返回"
              className="shrink-0"
            >
              <ArrowLeft className="h-4 w-4" />
            </Button>
          )}
          <div className="flex flex-col min-w-0">
            <h1 className="text-sm font-medium truncate cyberpunk-editor-title">
              {title}
            </h1>
            <span className="text-xs text-muted-foreground flex items-center gap-1 cyberpunk-editor-status">
              {saving && <Loader2 className="h-3 w-3 animate-spin" />}
              {!saving && !dirty && savedAt && (
                <CheckCircle2 className="h-3 w-3 text-green-500" />
              )}
              {statusText}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* 右侧面板切换按钮
              点击逻辑：
              - 面板已关闭 → 打开并切换到对应 Tab
              - 面板已打开且当前 Tab 相同 → 关闭面板
              - 面板已打开但当前 Tab 不同 → 切换到对应 Tab（保持打开） */}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void handleTogglePreview()}
            title="预览 / 编辑切换（预览渲染最新编辑内容，PDF 可切回原样视图）"
          >
            {mainView === 'preview' ? (
              <PencilLine className="h-4 w-4" />
            ) : (
              <Eye className="h-4 w-4" />
            )}
            {mainView === 'preview' ? '编辑' : '预览'}
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => {
              const isSameTab = rightPanelOpen && rightPanelTab === 'toc';
              setRightPanelTab('toc');
              setRightPanelOpen(!isSameTab);
            }}
            title="目录面板"
            className={cn(
              'shrink-0',
              rightPanelOpen &&
                rightPanelTab === 'toc' &&
                'bg-accent text-accent-foreground',
            )}
          >
            <ListTree className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => {
              const isSameTab = rightPanelOpen && rightPanelTab === 'knowledge';
              console.log('[DocumentEditorPage] 切换知识库面板', {
                willOpen: !isSameTab,
              });
              setRightPanelTab('knowledge');
              setRightPanelOpen(!isSameTab);
            }}
            title="知识库面板"
            className={cn(
              'shrink-0',
              rightPanelOpen &&
                rightPanelTab === 'knowledge' &&
                'bg-accent text-accent-foreground',
            )}
          >
            <BookOpen className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => {
              const isSameTab = rightPanelOpen && rightPanelTab === 'aiwriting';
              console.log('[DocumentEditorPage] 切换 AI 写作面板', {
                willOpen: !isSameTab,
              });
              setRightPanelTab('aiwriting');
              setRightPanelOpen(!isSameTab);
            }}
            title="AI 写作面板"
            className={cn(
              'shrink-0',
              rightPanelOpen &&
                rightPanelTab === 'aiwriting' &&
                'bg-accent text-accent-foreground',
            )}
          >
            <Sparkles className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => {
              const isSameTab = rightPanelOpen && rightPanelTab === 'rules';
              console.log('[DocumentEditorPage] 切换表格规则面板', {
                willOpen: !isSameTab,
              });
              setRightPanelTab('rules');
              setRightPanelOpen(!isSameTab);
            }}
            title="表格规则面板"
            className={cn(
              'shrink-0',
              rightPanelOpen &&
                rightPanelTab === 'rules' &&
                'bg-accent text-accent-foreground',
            )}
          >
            <ShieldCheck className="h-4 w-4" />
          </Button>

          <Button
            variant="default"
            size="sm"
            onClick={() => void handleSave()}
            disabled={saving || !dirty}
          >
            {saving ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Save className="h-4 w-4" />
            )}
            保存
          </Button>
          {/* 更多操作下拉：低频动作（下载文档 / 发布知识库）收纳进 ⋮ 菜单，
              避免移动端与"保存"并排过挤；进行中任务以禁用项展示。
              统一入口「下载文档」：点按时按原始上传类型自动选格式
              （xlsx→Excel、pdf→PDF、其他→Word），均导出最新编辑内容 */}
          {currentDocId && (
            <PopupMenu
              label="更多操作"
              items={[
                {
                  id: 'download-doc',
                  label: downloading ? '导出中...' : '下载文档',
                  icon: downloading ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Download className="h-4 w-4" />
                  ),
                  disabled: downloading || saving,
                  onClick: () => void handleDownloadDocument(),
                },
                {
                  id: 'publish-knowledge',
                  label: publishing ? '发布中...' : '发布到知识库',
                  icon: publishing ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <UploadCloud className="h-4 w-4" />
                  ),
                  disabled: publishing || saving,
                  onClick: () => void handlePublish(),
                },
              ]}
            />
          )}
        </div>
      </header>

      {/* 错误提示 */}
      {error && (
        <div className="px-4 py-2 text-xs text-destructive bg-destructive/10 border-b border-destructive/30">
          {error}
        </div>
      )}

      {/* 引用锚点定位反馈：命中/降级/未命中都给用户明确反馈，5 秒自动消失，可手动关闭 */}
      {anchorNotice && (
        <div
          className={`flex items-start gap-2 px-4 py-2 text-xs border-b border-border ${
            anchorNotice.tone === 'success'
              ? 'text-emerald-700 dark:text-emerald-300 bg-emerald-500/10'
              : anchorNotice.tone === 'info'
                ? 'text-sky-700 dark:text-sky-300 bg-sky-500/10'
                : 'text-amber-700 dark:text-amber-300 bg-amber-500/10'
          }`}
        >
          <span className="flex-1">{anchorNotice.text}</span>
          <button
            type="button"
            onClick={() => setAnchorNotice(null)}
            className="text-muted-foreground hover:text-foreground font-medium"
            aria-label="关闭提示"
          >
            ×
          </button>
        </div>
      )}

      {/* 表格过大性能提示：非阻塞，可手动关闭（关闭后本次会话不再打扰） */}
      {tableNotice && (
        <div className="flex items-start gap-2 px-4 py-2 text-xs text-amber-600 dark:text-amber-400 bg-amber-500/10 border-b border-amber-500/30">
          <span className="flex-1">{tableNotice}</span>
          <button
            type="button"
            onClick={() => {
              setTableNotice(null);
              setTableNoticeDismissed(true);
            }}
            className="text-muted-foreground hover:text-foreground font-medium"
            aria-label="关闭提示"
          >
            ×
          </button>
        </div>
      )}

      {/* 表头行确认条：只对 Excel 来源文档显示（HeaderRow 纠错仅作用于 sheet
          序列化，md/docx/pdf 的普通表格纠正无效，见 sourceFileType 注释）；
          表格多时默认折叠为一行摘要，点开再纠正 */}
      {!loading && sourceFileType === 'xlsx' && (
        <SheetHeaderBar content={content} onChange={handleChange} />
      )}

      {/* 选中文字浮动工具栏（润色/翻译/改写）— 浮动定位，不受面板布局影响 */}
      {!loading && <SelectionToolbar editor={editorInstance} />}

      {/* 主内容区：预览（原样渲染）/ 编辑器 + 右侧面板（知识库 / AI 写作）
          注意：切换预览用 CSS 隐藏编辑器而不是条件卸载——Tiptap 的 useEditor
          会在组件卸载时销毁 editor 实例，而页面的 editorInstance 仍持有已销毁
          的旧实例，切回编辑时 EditorToolbar/SelectionToolbar 拿销毁实例渲染
          会抛错导致页面空白（"返回编辑打不开"的根因）。保持挂载还顺带保留了
          光标与滚动位置，切换零成本。 */}
      <main className="flex-1 min-h-0 overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center h-full text-muted-foreground gap-2">
            <Loader2 className="h-4 w-4 animate-spin" />
            正在加载文档...
          </div>
        ) : (
          <>
            {/* 编辑器区：预览态整体隐藏（不卸载） */}
            <div
              className={cn(
                'h-full',
                mainView === 'preview' && 'hidden',
              )}
            >
              {rightPanelOpen ? (
                <div className="flex h-full">
                  {/* 左侧：工具栏 + 编辑器 */}
                  <div className="flex-1 min-w-0 flex flex-col">
                    <EditorToolbar editor={editorInstance} />
                    <div className="flex-1 min-h-0">
                      <DocumentEditor
                        value={content}
                        onChange={handleChange}
                        onReady={(editor) => {
                          editorRef.current = editor;
                          setEditorInstance(editor);
                        }}
                        placeholder="在这里开始你的创作..."
                      />
                    </div>
                  </div>

                  {/* 右侧：知识库 / AI 写作面板 */}
                  <div className="w-80 shrink-0 border-l border-border">
                    <Tabs
                      value={rightPanelTab}
                      onValueChange={(v) =>
                        setRightPanelTab(
                          v as 'toc' | 'knowledge' | 'aiwriting' | 'rules',
                        )
                      }
                      className="h-full flex flex-col"
                    >
                      <TabsList className="w-full rounded-none border-b border-border">
                        <TabsTrigger value="toc" className="flex-1 gap-1">
                          <ListTree className="h-3.5 w-3.5" />
                          目录
                        </TabsTrigger>
                        <TabsTrigger value="knowledge" className="flex-1 gap-1">
                          <BookOpen className="h-3.5 w-3.5" />
                          知识库
                        </TabsTrigger>
                        <TabsTrigger value="aiwriting" className="flex-1 gap-1">
                          <Sparkles className="h-3.5 w-3.5" />
                          AI 写作
                        </TabsTrigger>
                        <TabsTrigger value="rules" className="flex-1 gap-1">
                          <ShieldCheck className="h-3.5 w-3.5" />
                          规则
                        </TabsTrigger>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="shrink-0 mr-1"
                          onClick={() => setRightPanelOpen(false)}
                          title="关闭面板"
                        >
                          <PanelRightClose className="h-4 w-4" />
                        </Button>
                      </TabsList>
                      <TabsContent
                        value="toc"
                        className="flex-1 min-h-0 overflow-hidden"
                      >
                        <TocPanel editor={editorInstance} />
                      </TabsContent>
                      <TabsContent
                        value="knowledge"
                        className="flex-1 min-h-0 overflow-hidden"
                      >
                        <KnowledgePanel
                          editor={editorInstance}
                          documentId={currentDocId}
                        />
                      </TabsContent>
                      <TabsContent
                        value="aiwriting"
                        className="flex-1 min-h-0 overflow-hidden"
                      >
                        <AIWritingPanel
                          editor={editorInstance}
                          documentId={currentDocId}
                        />
                      </TabsContent>
                      <TabsContent
                        value="rules"
                        className="flex-1 min-h-0 overflow-hidden"
                      >
                        <TableRulesPanel
                          editor={editorInstance}
                          documentId={currentDocId}
                        />
                      </TabsContent>
                    </Tabs>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col h-full">
                  <EditorToolbar editor={editorInstance} />
                  <div className="flex-1 min-h-0">
                    <DocumentEditor
                      value={content}
                      onChange={handleChange}
                      onReady={(editor) => {
                        editorRef.current = editor;
                        setEditorInstance(editor);
                      }}
                      placeholder="在这里开始你的创作..."
                    />
                  </div>
                </div>
              )}
            </div>

            {/* 预览态：覆盖编辑器区（编辑器仅隐藏，随时可无损切回） */}
            {mainView === 'preview' && previewInfo && (
              <div className="h-full flex flex-col">
                <div className="flex items-center justify-between px-3 py-1.5 border-b border-border bg-muted/40">
                  <div className="flex items-center gap-2 min-w-0">
                    {/* PDF 文档双视图切换：编辑后内容（活内容）⇄ 原样 PDF */}
                    {previewInfo.pdfUrl && (
                      <div className="flex items-center gap-1 shrink-0">
                        <Button
                          variant={
                            previewInfo.kind === 'docx'
                              ? 'secondary'
                              : 'ghost'
                          }
                          size="sm"
                          className="h-7"
                          onClick={() =>
                            setPreviewInfo({
                              ...previewInfo,
                              kind: 'docx',
                              versionId:
                                previewInfo.editedVersionId ??
                                previewInfo.versionId,
                            })
                          }
                        >
                          编辑后内容
                        </Button>
                        <Button
                          variant={
                            previewInfo.kind === 'pdf' ? 'secondary' : 'ghost'
                          }
                          size="sm"
                          className="h-7"
                          onClick={() =>
                            setPreviewInfo({
                              ...previewInfo,
                              kind: 'pdf',
                              versionId:
                                previewInfo.pdfVersionId ??
                                previewInfo.versionId,
                            })
                          }
                        >
                          原样 PDF
                        </Button>
                      </div>
                    )}
                    <span className="text-xs text-muted-foreground truncate">
                      {previewInfo.kind === 'pdf'
                        ? '原始上传的 PDF（只读，不含编辑内容）'
                        : previewInfo.pdfUrl
                          ? '编辑后内容预览（与导出下载一致）'
                          : '原样预览（只读）—— 内容与下载后的文件一致'}
                    </span>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleTogglePreview()}
                  >
                    <PencilLine className="h-4 w-4" />
                    返回编辑
                  </Button>
                </div>
                <div className="flex-1 min-h-0">
                  <PreviewPane
                    kind={previewInfo.kind}
                    documentId={currentDocId!}
                    versionId={previewInfo.versionId}
                    pdfUrl={previewInfo.pdfUrl}
                    title={title}
                  />
                </div>
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
