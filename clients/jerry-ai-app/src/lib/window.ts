/**
 * 跨环境的窗口管理工具
 *
 * 设计目标：
 *   - Tauri 桌面端 → 调用 Rust 命令 `open_editor_window` 打开独立桌面窗口
 *   - 浏览器 / 非 Tauri 环境 → 用 window.open 打开新标签页（兜底）
 *   - 调用方无需关心当前环境
 *
 * 用法：
 *   import { openEditorWindow } from '@/lib/window';
 *   await openEditorWindow(123);          // 打开文档 #123
 *   await openEditorWindow();             // 草稿模式
 *   await openEditorWindow(123, '需求文档.md'); // 自定义窗口标题
 */

/**
 * 检测当前是否运行在 Tauri 环境中
 * 使用 Tauri 注入的全局对象判断，无需 import @tauri-apps/api
 */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * 当前是否为移动端视口（< 768px）
 *
 * 与 useIsMobile 断点一致，供非 Hook 场景使用（如 SSE 回调、事件监听）。
 * 用途：磁盘分析是桌面端专属功能——手机聊天里不展示磁盘卡片、不自动开窗。
 */
export function isMobileViewport(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.matchMedia('(max-width: 767px)').matches
  );
}

/**
 * 当前窗口是否是独立编辑器窗口（通过 URL query 判断）
 */
export function isStandaloneWindow(): boolean {
  if (typeof window === 'undefined') return false;
  const hash = window.location.hash;
  return hash.includes('windowMode=standalone');
}

/**
 * 从当前 URL 的 hash query 中读取参数（供外部模块读取自定义 query，如引用定位的 anchor）
 */
export function readHashQueryValue(name: string): string | null {
  return readHashQuery(name);
}

/**
 * 从当前 URL 的 hash query 中读取参数
 */
function readHashQuery(name: string): string | null {
  const hash = window.location.hash;
  const queryStart = hash.indexOf('?');
  if (queryStart < 0) return null;
  const params = new URLSearchParams(hash.slice(queryStart + 1));
  return params.get(name);
}

/**
 * 打开编辑器窗口
 *
 * @param documentId 文档 ID；不传则进入草稿模式
 * @param title 窗口标题（仅 Tauri 桌面端生效）
 * @param transientToken 跨窗口传递内容的 token（可选）
 * @param anchor 引用定位锚点文本（可选，原始未编码文本，函数内部统一 encodeURIComponent）；
 *               编辑器窗口加载后滚动高亮到该片段位置（RAG 引用定位闭环）。
 *               推荐传引用携带的 chunk 全文（CitationItem.content，可达数百字）：
 *               编辑器会做 chunk 级块区间匹配，把"标题+段落+表格"等多个命中块
 *               整体高亮；传短 snippet（如 120 字）时降级为单块/单行定位。
 *               上限建议 2000 字符（浏览器降级路径走 URL query，超长截断）。
 * @returns 窗口 label（Tauri）或空字符串（浏览器）
 */
export async function openEditorWindow(
  documentId?: number,
  title?: string,
  transientToken?: string,
  anchor?: string,
): Promise<string> {
  const encodedAnchor = anchor ? encodeURIComponent(anchor) : null;

  if (isTauri()) {
    // 动态 import 避免 Web 环境构建报错
    const { invoke } = await import('@tauri-apps/api/core');
    try {
      const label = await invoke<string>('open_editor_window', {
        documentId: documentId ?? null,
        title: title ?? null,
        transientToken: transientToken ?? null,
        anchor: encodedAnchor,
      });
      return label;
    } catch (err) {
      console.error('[window] 打开 Tauri 编辑器窗口失败，降级到浏览器新标签', err);
      // 降级到浏览器新标签
    }
  }

  // 浏览器环境兜底
  const id = documentId ?? 'new';
  const tokenParam = transientToken ? `&transientToken=${encodeURIComponent(transientToken)}` : '';
  const anchorParam = encodedAnchor ? `&anchor=${encodedAnchor}` : '';
  const url = `${window.location.pathname}#/editor/${id}?windowMode=standalone${tokenParam}${anchorParam}`;
  const newWindow = window.open(url, '_blank', 'noopener,noreferrer');
  if (!newWindow) {
    console.warn('[window] 浏览器拦截了新标签页，请检查弹窗权限');
  }
  return '';
}

/**
 * 关闭当前窗口（仅在 Tauri 环境有效；浏览器环境会尝试 window.close()）
 */
export async function closeCurrentWindow(): Promise<void> {
  if (isTauri()) {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().close();
    return;
  }
  window.close();
}

/**
 * 打开磁盘空间分析窗口（桌面端专属）
 *
 * 独立窗口加载 #/disk?windowMode=standalone（Rust 侧单例：已存在则激活前置）。
 * 非 Tauri 环境（浏览器 dev）静默忽略——磁盘扫描依赖 Rust 命令，浏览器无意义。
 * @returns 窗口 label（Tauri）；浏览器环境返回空字符串
 */
export async function openDiskAnalyzerWindow(): Promise<string> {
  if (!isTauri()) return '';
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<string>('open_disk_analyzer_window');
}

/**
 * localStorage key 前缀：用于跨窗口传递聊天上传的文档内容
 * 每次调用生成唯一 token，避免不同窗口冲突
 */
const TRANSIENT_CONTENT_KEY_PREFIX = 'editor-transient-content:';

interface TransientContent {
  contentJson: unknown;
  fileName: string;
  /** 来源格式标记：'xlsx' 时编辑器把 sheet 文本转为网格表格（旧消息无此字段） */
  sourceFormat?: string;
  createdAt: number;
}

/** 生成唯一 token */
function generateToken(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 打开编辑器并加载指定内容（用于聊天里"在编辑器中打开"功能）
 *
 * 如果传了 documentId，直接以已有文档模式打开（编辑器从后端加载 contentJson）。
 * 如果没传 documentId，走草稿模式（通过 localStorage 传递 contentJson），兼容旧消息。
 *
 * @param contentJson Tiptap JSONContent（草稿模式时使用）
 * @param fileName 文档文件名（用作窗口标题）
 * @param documentId 后端文档记录 ID（有值时走已有文档模式，编辑保存走版本管理）
 * @param sourceFormat 来源格式标记（'xlsx' 时编辑器做网格化转换；可选，旧调用不传）
 */
export async function openEditorWithContent(
  contentJson: unknown,
  fileName: string,
  documentId?: number,
  sourceFormat?: string,
): Promise<string> {
  // 有 documentId → 已有文档模式，编辑器从后端加载内容
  if (documentId) {
    return openEditorWindow(documentId, `${fileName} - 编辑`);
  }

  // 无 documentId → 草稿模式，通过 localStorage 传递内容（兼容旧消息）
  const token = generateToken();
  const key = `${TRANSIENT_CONTENT_KEY_PREFIX}${token}`;
  const payload: TransientContent = {
    contentJson,
    fileName,
    sourceFormat,
    createdAt: Date.now(),
  };
  try {
    localStorage.setItem(key, JSON.stringify(payload));
    console.log('[window] 写入 transient 内容', { token, fileName, bytes: JSON.stringify(payload).length });
  } catch (err) {
    console.error('[window] 写入临时内容失败（localStorage 可能已满）', err);
    throw err;
  }

  // 同时清理 30 分钟以上的旧 token，避免 localStorage 累积
  cleanupExpiredTransients();

  return openEditorWindow(undefined, `${fileName} - 编辑`, token);
}

/**
 * 读取当前窗口对应的临时内容（编辑器窗口启动时调用）
 *
 * 流程：
 *   1. 从当前 URL 的 hash query 读取 transientToken
 *   2. 用 token 拼出 key 并从 localStorage 读取
 *   3. 读取成功后**不立即删除**，因为 StrictMode 会双调用；
 *      由 cleanupExpiredTransients 在 30 分钟后清理（或下次写入时清理）
 */
export function consumeTransientContent(): {
  contentJson: unknown;
  fileName: string;
  sourceFormat?: string;
} | null {
  const token = readHashQuery('transientToken');
  console.log('[window] 读取 transient token from URL:', token, 'hash:', window.location.hash);
  if (!token) return null;

  const key = `${TRANSIENT_CONTENT_KEY_PREFIX}${token}`;
  const raw = localStorage.getItem(key);
  console.log('[window] 从 localStorage 读取 key:', key, '是否命中:', !!raw);
  if (!raw) return null;

  try {
    const payload = JSON.parse(raw) as TransientContent;
    return {
      contentJson: payload.contentJson,
      fileName: payload.fileName,
      sourceFormat: payload.sourceFormat,
    };
  } catch {
    return null;
  }
}

/**
 * 清理 30 分钟以上的旧 transient token
 * 在每次写入时调用，避免 localStorage 累积过多
 */
function cleanupExpiredTransients(): void {
  const now = Date.now();
  const EXPIRY_MS = 30 * 60 * 1000; // 30 分钟
  const keysToRemove: string[] = [];

  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key || !key.startsWith(TRANSIENT_CONTENT_KEY_PREFIX)) continue;
    try {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const payload = JSON.parse(raw) as TransientContent;
      if (now - payload.createdAt > EXPIRY_MS) {
        keysToRemove.push(key);
      }
    } catch {
      keysToRemove.push(key);
    }
  }

  keysToRemove.forEach(k => localStorage.removeItem(k));
}
