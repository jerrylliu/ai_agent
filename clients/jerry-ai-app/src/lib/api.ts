// API 端点常量导入
import { API_ENDPOINTS, API_BASE_URL } from './constants';
import { Session, Message } from '../types/session';
import type { CitationItem, DeliveryReceipt } from '../types/session';
import type { GateInstance, QuantumCommandResultDto } from '../types/quantum';
import type { AppVersionInfo } from '../types/update';
import type {
  DiskChatRequest,
  DiskDigest,
  DiskFollowupRequest,
  DiskInterpretRequest,
  DiskInterpretResult,
  DiskRecipientInput,
  DiskReportRequest,
  DiskReportResult,
  DiskReportTaskView,
  DiskToolResultPayload,
} from '../types/disk';
import {
  parseSSEFrames,
  handleSSEEvents,
  type ConfirmationRequestEvent,
  type FileCardEvent,
  type DiskActionCardEvent,
  type DocumentFailedEvent,
  type WorkflowEvent,
  type ResearchPlanEvent,
  type AgentNodeEvent,
  type AgentStatusEvent,
  type OrchestrationPlanEvent,
  type OrchestrationSnapshot,
  type ResearchEvidenceEvent,
} from './sse-parser';

// 重新导出 SSE 类型，供其他模块使用
export type {
  ConfirmationRequestEvent,
  FileCardEvent,
  DiskActionCardEvent,
  DocumentFailedEvent,
  WorkflowEvent,
  ResearchPlanEvent,
  AgentNodeEvent,
  AgentStatusEvent,
  OrchestrationPlanEvent,
  OrchestrationSnapshot,
  ResearchEvidenceEvent,
} from './sse-parser';

// 类型定义
export interface ChatHistoryItem {
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  images?: string[];
  /** 用户消息携带的文档卡片（聊天上传文档时附加） */
  documentCards?: unknown[];
  /** 助手消息携带的工作流进度卡片（execute_workflow 执行摘要，可回看） */
  workflowCards?: unknown[];
  /** 助手消息携带的引用来源（可验证生成，随消息持久化供历史恢复） */
  citations?: unknown[];
  /** 助手消息生成失败的文档（document_failed 回执，随消息持久化供历史恢复） */
  documentFailures?: unknown[];
  /** 助手消息的磁盘分析入口卡片（随消息持久化，刷新会话后不丢失） */
  diskActions?: unknown[];
  /**
   * 消息幂等键（≤64 字符）：同一条逻辑消息在重试 / 多副本下复用同一值，
   * 服务端以 (sessionId, messageKey) 唯一索引兜底，只落一行。
   * 用户消息用其消息 id；不传时服务端走旧的"查最后一条"兼容逻辑。
   */
  clientMessageId?: string;
}

export interface ChatHistoryRecord extends ChatHistoryItem {
  id: number;
  userId: string;
  createdAt: string;
  updatedAt: string;
  /** 后端 getSessionHistory 关联的文件附件（generate_document 产物） */
  attachments?: Array<{
    key: string;
    filename: string;
    format: string;
    sizeBytes: number;
    downloadUrl: string;
    previewUrl: string;
    expiresAt: number;
    favorited: boolean;
  }>;
}

export interface UploadResponse {
  url: string;
}

// 错误处理函数
// 抛出的 Error 会带上 HTTP status 字段，便于调用方区分限流(429)等场景做差异化处理
async function handleResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({
      message: '请求失败',
    }));
    const msg = Array.isArray(errorData.message)
      ? errorData.message.join('; ')
      : errorData.message || `请求失败: ${response.status}`;
    // 后端 ZodValidationPipe 的 400 响应体带 errors 数组（字段级失败原因），
    // 拼进 message 用户才能看到「具体哪个字段不合法」，而不是笼统的「校验失败」
    const details = Array.isArray(errorData.errors)
      ? errorData.errors
          .map((e: { path?: string; message?: string }) =>
            e?.path ? `${e.path}: ${e.message ?? ''}` : (e?.message ?? ''),
          )
          .filter(Boolean)
          .join('; ')
      : '';
    const error = new Error(details ? `${msg}（${details}）` : msg) as Error & {
      status: number;
    };
    error.status = response.status;
    // 匿名身份失效（服务端密钥轮换 / token 过期）：清除本地并异步补发，
    // 使用户下一次操作自动恢复，而不是持续 401
    if (response.status === 401 && localStorage.getItem(ANON_TOKEN_KEY)) {
      localStorage.removeItem(ANON_TOKEN_KEY);
      void ensureAnonymousIdentity();
    }
    throw error;
  }
  return response.json() as Promise<T>;
}

// ==================== 认证相关辅助函数 ====================

const TOKEN_KEY = 'miaoma_auth_token';
/**
 * 匿名身份 token 的本地存储键（服务端签发、不可伪造）。
 * 登录态存在时优先使用登录 token，匿名 token 仅作为未登录身份。
 */
const ANON_TOKEN_KEY = 'miaoma_anon_token';

/**
 * 获取身份请求头（不含 Content-Type）
 *
 * multipart/form-data 请求专用：Content-Type 的 boundary 必须由浏览器自动生成，
 * 手动设置 application/json 反而会让后端解析不了文件。
 */
function getIdentityHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  } else {
    // 未登录：携带服务端签发的匿名身份（验签后作为独立 userId），
    // 避免所有匿名用户共享 default 导致数据互相可见
    const anonToken = localStorage.getItem(ANON_TOKEN_KEY);
    if (anonToken) {
      headers['X-Anon-Token'] = anonToken;
    }
  }
  return headers;
}

/**
 * 获取认证请求头
 * 如果本地存储中有 token，自动添加 Authorization header
 */
function getAuthHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...getIdentityHeaders(),
  };
}

/**
 * 统一 HTTP 请求入口（前端所有 API 请求必须走这里）
 *
 * 为什么需要：后端有多个控制器挂了 OptionalAuthGuard（documents / chat /
 * memory / api-kg / api-disk / embedding / ai / table-rule / speech 等），
 * 任何一处漏带身份头都会得到 401「缺少有效身份凭证」。此前每个 API 函数
 * 各自拼 header，已多次出现表单上传漏带、新接口忘记带的问题。这里统一注入，
 * 从根上保证新增接口不会再犯。
 *
 * 规则：
 *   - 同源 API 请求自动注入身份头（登录 Authorization 优先，否则匿名 X-Anon-Token）；
 *   - 外部 URL 不注入，避免把凭证发给第三方；
 *   - FormData / Blob / URLSearchParams 不设置 Content-Type，让浏览器生成 boundary；
 *   - 其余带 body 的请求默认 application/json；调用方显式设置的 header 优先。
 */
function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = normalizeHeaders(init.headers);
  const isExternal =
    /^https?:\/\//i.test(input) && !input.startsWith(API_BASE_URL);

  if (!isExternal) {
    for (const [key, value] of Object.entries(getIdentityHeaders())) {
      if (!hasHeader(headers, key)) headers[key] = value;
    }
  }

  const body = init.body;
  const isFormLike =
    body instanceof FormData ||
    body instanceof Blob ||
    body instanceof URLSearchParams;
  if (body != null && !isFormLike && !hasHeader(headers, 'Content-Type')) {
    headers['Content-Type'] = 'application/json';
  }

  return globalThis.fetch(input, { ...init, headers });
}

/** 把 HeadersInit 归一化为普通对象（便于大小写不敏感合并与测试断言） */
function normalizeHeaders(headers?: HeadersInit): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      result[key] = value;
    });
  } else if (Array.isArray(headers)) {
    for (const [key, value] of headers) result[key] = value;
  } else {
    Object.assign(result, headers);
  }
  return result;
}

/** 大小写不敏感地判断 header 是否存在 */
function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

/**
 * 确保未登录客户端持有服务端签发的匿名身份 token。
 *
 * 为什么需要：后端 OptionalAuthGuard 在无登录态且无合法匿名 token 时返回 401，
 * 每台设备必须持有自己的匿名身份，才能与其他用户的数据隔离。
 *
 * 已有登录 token 或未过期的匿名 token 时直接返回；token 过期/损坏则重新签发。
 * 失败不阻塞应用（后端不可用时请求本就会失败），由调用方按错误处理。
 */
export async function ensureAnonymousIdentity(): Promise<void> {
  if (localStorage.getItem(TOKEN_KEY)) return;

  const existing = localStorage.getItem(ANON_TOKEN_KEY);
  if (existing && !isJwtExpired(existing)) return;
  if (existing) localStorage.removeItem(ANON_TOKEN_KEY);

  try {
    const response = await apiFetch(`${API_BASE_URL}/auth/anonymous-token`);
    if (!response.ok) return;
    const data = (await response.json()) as { token?: string };
    if (typeof data.token === 'string' && data.token) {
      localStorage.setItem(ANON_TOKEN_KEY, data.token);
    }
  } catch {
    // 后端不可用时静默失败，由业务请求的错误处理暴露给用户
  }
}

/**
 * 本地判断 JWT 是否已过期（仅解码 payload，不验签——验签由服务端负责）。
 * 用于避免拿着过期匿名 token 反复 401。
 */
function isJwtExpired(token: string): boolean {
  try {
    const payload = token.split('.')[1];
    if (!payload) return true;
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(atob(base64)) as { exp?: number };
    if (typeof json.exp !== 'number') return false;
    return json.exp * 1000 <= Date.now();
  } catch {
    return true;
  }
}

// API 调用函数

/** chat_history 实时事件（与后端 chat-event-bus 对应） */
export interface ChatHistoryRealtimeEvent {
  ownerUserId: string;
  sessionId: string;
  role: string;
  source: 'web' | 'feishu';
  at: number;
}

/**
 * 订阅 chat_history 实时事件（SSE）。
 *
 * 用于双端实时同步：飞书入站回复 / Web→飞书回流等任意来源写库后，
 * Web 端立即收到信号并刷新，无需依赖 5 秒轮询。
 *
 * 同时监听 HITL 多端广播事件（confirmation_request / confirmation_resolved）：
 * 工具确认请求原先只走"触发它的那条聊天流"，换设备（如手机端空闲）收不到提示；
 * 后端现在会广播到该用户的所有 /chat/events 连接，任何在线端都能弹确认框。
 *
 * EventSource 无法自定义请求头，token 通过 query 传入（与后端 /chat/events 约定一致）。
 * 返回关闭函数，组件卸载时调用以释放连接。
 */
export function subscribeChatEvents(
  onEvent: (event: ChatHistoryRealtimeEvent) => void,
  onStatusChange?: (connected: boolean) => void,
  options?: {
    onConfirmationRequest?: (event: ConfirmationRequestEvent) => void;
    onConfirmationResolved?: (event: {
      id: string;
      confirmed: boolean;
      source: 'web' | 'feishu' | 'timeout';
    }) => void;
    /** 文档域变更事件（AI 工具或任意端改动文档后广播，文档面板据此刷新） */
    onDocumentChanged?: (event: {
      action: 'created' | 'updated' | 'deleted';
      documentId: number;
      title?: string;
      at: number;
    }) => void;
    /** 知识源变更事件（AI 或任意端增删/同步知识源后广播，知识源面板据此刷新） */
    onKnowledgeSourceChanged?: (event: {
      action: 'created' | 'updated' | 'deleted' | 'syncing';
      sourceId: number;
      name?: string;
      at: number;
    }) => void;
    /** 设置变更事件（模型切换 / 功能开关全局默认变更后广播，多端同步显示） */
    onSettingsChanged?: (event: {
      section: 'model' | 'features';
      at: number;
    }) => void;
  },
): () => void {
  // EventSource 无法自定义请求头：登录态传登录 token，未登录传匿名 token，
  // 后端两者都验签，都没有则拒绝建连（不再回退 default 共享身份）。
  const token =
    localStorage.getItem(TOKEN_KEY) || localStorage.getItem(ANON_TOKEN_KEY);
  const url = `${API_ENDPOINTS.BASE_URL}/chat/events${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  const source = new EventSource(url);

  source.addEventListener('open', () => onStatusChange?.(true));
  source.addEventListener('ready', () => onStatusChange?.(true));
  source.addEventListener('chat_history', (e) => {
    try {
      onEvent(JSON.parse(e.data));
    } catch {
      /* 单条事件解析失败忽略，等待下一条 */
    }
  });
  source.addEventListener('confirmation_request', (e) => {
    try {
      options?.onConfirmationRequest?.(JSON.parse(e.data));
    } catch {
      /* 单条事件解析失败忽略 */
    }
  });
  source.addEventListener('confirmation_resolved', (e) => {
    try {
      options?.onConfirmationResolved?.(JSON.parse(e.data));
    } catch {
      /* 单条事件解析失败忽略 */
    }
  });
  source.addEventListener('document_changed', (e) => {
    try {
      options?.onDocumentChanged?.(JSON.parse(e.data));
    } catch {
      /* 单条事件解析失败忽略 */
    }
  });
  source.addEventListener('knowledge_source_changed', (e) => {
    try {
      options?.onKnowledgeSourceChanged?.(JSON.parse(e.data));
    } catch {
      /* 单条事件解析失败忽略 */
    }
  });
  source.addEventListener('settings_changed', (e) => {
    try {
      options?.onSettingsChanged?.(JSON.parse(e.data));
    } catch {
      /* 单条事件解析失败忽略 */
    }
  });
  source.addEventListener('error', () => {
    // EventSource 会自动重连；这里只同步状态，交给轮询兜底
    onStatusChange?.(false);
  });

  return () => {
    source.close();
    onStatusChange?.(false);
  };
}

// ==================== 功能开关全局默认（settings/features） ====================

/** 服务端可广播全局默认的三个功能开关（与后端 FeaturesConfigUpdateSchema 对应） */
export interface FeatureDefaults {
  memoryEnabled: boolean;
  summaryEnabled: boolean;
  injectMemoryOnNewSession: boolean;
}

/**
 * 获取功能开关当前生效的全局默认值。
 * 拉取失败（后端未启动/网络异常）返回 null，调用方维持本地值即可。
 */
export async function fetchFeatureDefaults(): Promise<FeatureDefaults | null> {
  try {
    const response = await apiFetch(API_ENDPOINTS.SETTINGS_FEATURES, {
      method: 'GET',
      headers: getAuthHeaders(),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as {
      success: boolean;
      data?: { defaults?: FeatureDefaults };
    };
    return data?.data?.defaults ?? null;
  } catch {
    return null;
  }
}

// ==================== 聊天直传解析上限（settings/upload-extract） ====================

/** 聊天直传解析上限配置（与后端 GET /settings/upload-extract 响应对应） */
export interface UploadExtractSettings {
  /** 字符截断上限（0 = 不人为限制，仅受模型窗口预检约束） */
  maxChars: number;
  /** 段数上限（按比例放宽，0 = 不限；只影响编辑器预览，不影响 AI 读到的文本） */
  maxParagraphs: number;
  /** 当前模型上下文窗口按 ≈4 字符/token 估算的字符数 */
  modelWindowChars: number;
}

/**
 * 获取聊天直传解析上限配置。
 * 拉取失败（后端未启动/网络异常）返回 null，调用方维持本地缓存值即可。
 */
export async function fetchUploadExtractSettings(): Promise<UploadExtractSettings | null> {
  try {
    const response = await apiFetch(API_ENDPOINTS.SETTINGS_UPLOAD_EXTRACT, {
      method: 'GET',
      headers: getAuthHeaders(),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as {
      success: boolean;
      data?: UploadExtractSettings;
    };
    return data?.data ?? null;
  } catch {
    return null;
  }
}

/**
 * 更新聊天直传解析上限（0 = 不人为限制）。
 * 失败时抛出错误（message 为后端返回的中文原因），由调用方展示。
 */
export async function updateUploadExtractSettings(
  maxChars: number,
): Promise<UploadExtractSettings> {
  const response = await apiFetch(API_ENDPOINTS.SETTINGS_UPLOAD_EXTRACT, {
    method: 'PUT',
    headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxChars }),
  });
  const data = (await response.json()) as {
    success: boolean;
    message?: string;
  };
  if (!response.ok || !data.success) {
    throw new Error(data.message || '保存失败');
  }
  // 保存成功后重新拉取完整配置（含段数上限与模型窗口估算）
  const settings = await fetchUploadExtractSettings();
  if (!settings) {
    throw new Error('已保存，但刷新配置失败');
  }
  return settings;
}

/**
 * 保存聊天记录
 * @param data 聊天历史项数据
 * @throws 保存失败时抛出错误
 */
export async function saveChatHistory(
  data: ChatHistoryItem,
): Promise<{ id: number }> {
  const response = await apiFetch(API_ENDPOINTS.CHAT_HISTORY, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(data),
  });
  if (!response.ok) {
    throw new Error('保存聊天记录失败');
  }
  return response.json();
}

export interface ToolStatusEvent {
  toolName: string;
  label: string;
  status: 'calling' | 'executing' | 'done';
  iteration?: number;
  error?: boolean;
}

export interface SessionAction {
  type:
    | 'switch_session'
    | 'create_session'
    | 'delete_session'
    | 'refresh_sessions';
  payload: any;
}

export interface AIStreamResponse {
  stream: ReadableStream<string>;
  usedKnowledgeBase: boolean;
  contextCount: number;
  sessionAction: SessionAction | null;
  onToolStatus: ((event: ToolStatusEvent) => void) | null;
  /** 本轮 SSE 推送的文件卡片（generate_document 生成） */
  fileCards: FileCardEvent[];
  /** 本轮生成失败的文档（generate_document 延迟落盘失败回执） */
  documentFailed: DocumentFailedEvent[];
  /** 本轮 SSE 推送的引用列表（可验证生成，流结束后一次性推送） */
  citations: CitationItem[];
}

/**
 * 输出自检结果事件（后端 sendReviewResult 推送，流结束前到达）
 * status：passed=审核通过；revising=不通过正在重写（随后跟 content_reset + 重写流）；
 * revised=重写完成（reviewPassed 标记二审是否通过）；review_error=审核流程自身失败（fail-open 放行）
 */
export interface ReviewResultEvent {
  status: 'passed' | 'revising' | 'revised' | 'review_error';
  /** 不通过原因（revising 时携带） */
  reason?: string;
  /** revised 时的二审结果：true=重写后通过，false=重写后仍未通过 */
  reviewPassed?: boolean;
}

/**
 * 获取 AI 响应流
 * @param message 用户消息
 * @param images 用户消息中的图片URL数组
 * @param history 历史消息列表
 * @returns 包含流和RAG元数据的对象
 * @throws 获取失败时抛出错误
 */
/**
 * 聊天直传文档块（指令-数据分离）。
 * message 字段只承载用户话语，文档全文改走 documentBlocks 结构化字段，
 * 服务端意图检测/路由/注入检测只看话语，文档仅在 prompt 组装时拼回上下文。
 */
export interface ChatDocumentBlock {
  /** 文档文件名（服务端拼上下文时显示为【文档：xx】标题） */
  fileName: string;
  /** 提取后的文档全文本（可能带截断） */
  text: string;
  /** 是否被解析上限截断 */
  truncated?: boolean;
  /** 原始文件 URL（无文本时兜底引用） */
  fileUrl?: string;
}

/** 客户端可显式声明的回合动作（与服务端白名单一致） */
export type ClientTurnActionKind =
  | 'retry'
  | 'regenerate'
  | 'continue'
  | 'cancel';

export interface ClientTurnAction {
  kind: ClientTurnActionKind;
  /** 指定要重放的作业 id；缺省由服务端按会话最近可重放作业解析 */
  targetJobId?: string;
}

export async function getAIResponse(
  message: string,
  images: string[] = [],
  history: Message[] = [],
  sessionId?: string,
  signal?: AbortSignal,
  options?: {
    memoryEnabled?: boolean;
    summaryEnabled?: boolean;
    injectMemory?: boolean;
    imageModel?: string;
    onToolStatus?: ((event: ToolStatusEvent) => void) | null;
    onConfirmationRequest?: ((event: ConfirmationRequestEvent) => void) | null;
    onWorkflowEvent?: ((event: WorkflowEvent) => void) | null;
    onConfirmationResolved?:
      | ((event: {
          id: string;
          confirmed: boolean;
          source: 'web' | 'feishu';
        }) => void)
      | null;
    /** 深度研究计划确认请求（research_plan SSE 事件，方案第⑤项） */
    onResearchPlan?: ((event: ResearchPlanEvent) => void) | null;
    /** 研究图节点进度（agent_node SSE 事件） */
    onAgentNode?: ((event: AgentNodeEvent) => void) | null;
    /** Agent 生命周期状态（agent_status SSE 事件：Supervisor 分派/fallback） */
    onAgentStatus?: ((event: AgentStatusEvent) => void) | null;
    /** 多轮编排计划（orchestration_plan SSE 事件） */
    onOrchestrationPlan?: ((event: OrchestrationPlanEvent) => void) | null;
    /** SSE 心跳事件回调（审查 P1-#3 修正：前端用它做流空闲超时检测） */
    onHeartbeat?: (() => void) | null;
    /** 研究证据增量（research_evidence SSE 事件） */
    onResearchEvidence?: ((event: ResearchEvidenceEvent) => void) | null;
    onFileCard?: ((event: FileCardEvent) => void) | null;
    /** 磁盘分析入口卡片（disk_action_card SSE 事件，用户点击才打开窗口） */
    onDiskActionCard?: ((event: DiskActionCardEvent) => void) | null;
    /**
     * 客户端是否已开启「识别到磁盘意图时自动打开分析窗口」。
     * 仅用于让工具回复措辞与真实行为一致（已打开 / 请点击卡片），不改变服务端行为。
     */
    autoOpenDisk?: boolean | null;
    /**
     * 助手消息幂等键（≤64 字符）：本次生成的稳定 id。
     * 服务端在流结束落库时作为 messageKey，重试 / 多副本下只落一行。
     */
    clientMessageId?: string;
    /** generate_document 生成失败回执（document_failed SSE 事件） */
    onDocumentFailed?: ((event: DocumentFailedEvent) => void) | null;
    /** 交付回执（delivery_receipt SSE 事件：邮件/飞书真实发送结果） */
    onDeliveryReceipt?: ((event: DeliveryReceipt) => void) | null;
    onCitations?: ((event: { citations: CitationItem[] }) => void) | null;
    /** metadata SSE 事件实时回调：该事件在流式内容前到达，等流返回后再读返回值会恒为 false/0 */
    onMetadata?:
      | ((metadata: {
          usedKnowledgeBase: boolean;
          contextCount: number;
        }) => void)
      | null;
    /** 输出自检结果回调（review_result SSE 事件，流结束前到达） */
    onReviewResult?: ((event: ReviewResultEvent) => void) | null;
    /** 重写热替换回调（content_reset SSE 事件）：服务端判不通过让原模型重写时，清空已流出的旧文本 */
    onContentReset?: (() => void) | null;
    /** 聊天直传文档块：与用户话语分离传输，服务端判定类逻辑只看 message 话语 */
    documentBlocks?: ChatDocumentBlock[];
    /**
     * 客户端显式回合动作（UI 重试/继续/取消按钮）。
     * 不传时由服务端按文本 + 会话作业状态解析（旧客户端兼容）。
     */
    turnAction?: ClientTurnAction;
  },
): Promise<AIStreamResponse> {
  const doFetch = () =>
    apiFetch(`${API_ENDPOINTS.PROMPT}`, {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({
        message,
        images,
        history,
        sessionId,
        documentBlocks: options?.documentBlocks,
        ...options,
      }),
      signal,
    });

  let response = await doFetch();
  // 匿名身份失效（过期/服务端密钥轮换）时自动补发并重试一次，
  // 避免用户因本地旧 token 而完全无法开始对话
  if (response.status === 401 && localStorage.getItem(ANON_TOKEN_KEY)) {
    localStorage.removeItem(ANON_TOKEN_KEY);
    await ensureAnonymousIdentity();
    response = await doFetch();
  }
  if (!response.ok) {
    throw new Error('获取 AI 响应失败');
  }

  const stream = response.body!.pipeThrough(new TextDecoderStream());
  let usedKnowledgeBase = false;
  let contextCount = 0;
  let sessionAction: SessionAction | null = null;
  const toolStatusCallback = options?.onToolStatus ?? null;
  const confirmationCallback = options?.onConfirmationRequest ?? null;
  const workflowEventCallback = options?.onWorkflowEvent ?? null;
  const confirmationResolvedCallback = options?.onConfirmationResolved ?? null;
  const fileCardCallback = options?.onFileCard ?? null;
  const diskActionCardCallback = options?.onDiskActionCard ?? null;
  const documentFailedCallback = options?.onDocumentFailed ?? null;
  const documentFailedEvents: DocumentFailedEvent[] = [];
  const citationsCallback = options?.onCitations ?? null;
  const metadataCallback = options?.onMetadata ?? null;
  const reviewResultCallback = options?.onReviewResult ?? null;
  const contentResetCallback = options?.onContentReset ?? null;
  const fileCards: FileCardEvent[] = [];
  const citations: CitationItem[] = [];
  // 重写热替换缓冲：同一网络 chunk 内可能连续到达 [content, content_reset, content]，
  // 若 content 立即 enqueue，reset 无法撤回已入队文本，旧尾巴会拼在重写文本前。
  // 先攒后发：每个网络 chunk 的事件全部处理完再统一 enqueue，reset 天然丢弃缓冲旧文本
  let pendingText = '';

  const modifiedStream = new ReadableStream<string>({
    async start(controller) {
      const reader = stream.getReader();
      let buffer = '';

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += value;

          const { events, remainingBuffer } = parseSSEFrames(buffer);
          buffer = remainingBuffer;

          handleSSEEvents(events, {
            onMetadata: (metadata) => {
              usedKnowledgeBase = metadata.usedKnowledgeBase || false;
              contextCount = metadata.contextCount || 0;
              if (metadataCallback) metadataCallback(metadata);
            },
            onSessionAction: (action) => {
              sessionAction = action;
            },
            onToolStatus: (event) => {
              if (toolStatusCallback) {
                toolStatusCallback(event);
              }
            },
            onWorkflowEvent: (event) => {
              if (workflowEventCallback) {
                workflowEventCallback(event);
              }
            },
            onConfirmationRequest: (event) => {
              if (confirmationCallback) {
                confirmationCallback(event);
              }
            },
            onConfirmationResolved: (event) => {
              if (confirmationResolvedCallback) {
                confirmationResolvedCallback(event);
              }
            },
            onResearchPlan: (event) => {
              options?.onResearchPlan?.(event);
            },
            onAgentNode: (event) => {
              options?.onAgentNode?.(event);
            },
            onHeartbeat: () => {
              options?.onHeartbeat?.();
            },
            onAgentStatus: (event) => {
              options?.onAgentStatus?.(event);
            },
            onOrchestrationPlan: (event) => {
              options?.onOrchestrationPlan?.(event);
            },
            onResearchEvidence: (event) => {
              options?.onResearchEvidence?.(event);
            },
            onFileCard: (event) => {
              fileCards.push(event);
              if (fileCardCallback) {
                fileCardCallback(event);
              }
            },
            onDiskActionCard: (event) => {
              if (diskActionCardCallback) {
                diskActionCardCallback(event);
              }
            },
            onDocumentFailed: (event) => {
              documentFailedEvents.push(event);
              if (documentFailedCallback) {
                documentFailedCallback(event);
              }
            },
            onDeliveryReceipt: (event) => {
              options?.onDeliveryReceipt?.(event);
            },
            onCitations: (event) => {
              citations.push(...event.citations);
              if (citationsCallback) {
                citationsCallback(event);
              }
            },
            onContent: (text) => {
              // 先攒入缓冲，本 chunk 事件处理完统一 enqueue（见 pendingText 注释）
              pendingText += text;
            },
            onContentReset: () => {
              // 丢弃缓冲中的旧文本，并通知上层清空已累计的流式内容（跨 chunk 场景）
              pendingText = '';
              if (contentResetCallback) {
                contentResetCallback();
              }
            },
            onReviewResult: (event) => {
              if (reviewResultCallback) {
                reviewResultCallback(event);
              }
            },
          });
          // 本网络 chunk 处理完毕，缓冲文本统一入队（reset 后缓冲已清空）
          if (pendingText) {
            controller.enqueue(pendingText);
            pendingText = '';
          }
        }
        controller.close();
      } catch (e) {
        controller.error(e);
      }
    },
  });

  return {
    stream: modifiedStream,
    usedKnowledgeBase,
    contextCount,
    sessionAction,
    onToolStatus: toolStatusCallback,
    fileCards,
    documentFailed: documentFailedEvents,
    citations,
  };
}

/**
 * 获取指定会话的历史记录
 * @param sessionId 会话 ID
 * @returns 聊天记录列表
 */
export async function getSessionHistory(
  sessionId: string,
): Promise<ChatHistoryRecord[]> {
  const response = await apiFetch(
    `${API_ENDPOINTS.CHAT_HISTORY}?sessionId=${sessionId}`,
    {
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<ChatHistoryRecord[]>(response);
}

/**
 * 获取会话最近一次多轮编排运行快照（刷新页面后还原真实 DAG 状态）
 * @param sessionId 会话 ID
 * @returns 快照（计划 + 节点事件 + 运行状态）；从未编排过为 null
 */
export async function getOrchestrationSnapshot(
  sessionId: string,
): Promise<OrchestrationSnapshot | null> {
  const response = await apiFetch(
    `${API_ENDPOINTS.ORCHESTRATION_PLAN}?sessionId=${encodeURIComponent(sessionId)}`,
    { headers: getAuthHeaders() },
  );
  const data = await handleResponse<{
    snapshot: OrchestrationSnapshot | null;
  }>(response);
  return data.snapshot ?? null;
}

/**
 * 获取所有聊天记录
 * @returns 所有聊天记录列表
 */
export async function getAllChatHistory(): Promise<ChatHistoryRecord[]> {
  const response = await apiFetch(API_ENDPOINTS.ALL_CHAT_HISTORY, {
    headers: getAuthHeaders(),
  });
  return handleResponse<ChatHistoryRecord[]>(response);
}

// 会话相关 API

/**
 * 获取所有会话列表
 * @returns 会话列表
 */
export async function getSessions(): Promise<Session[]> {
  const response = await apiFetch(`${API_ENDPOINTS.BASE_URL}/chat/sessions`, {
    headers: getAuthHeaders(),
  });
  return handleResponse<Session[]>(response);
}

/**
 * 创建新会话
 * @param sessionId 会话 ID
 * @param title 会话标题
 * @returns 创建的会话对象
 */
export async function createSession(
  sessionId: string,
  title: string,
): Promise<Session> {
  const response = await apiFetch(`${API_ENDPOINTS.BASE_URL}/chat/sessions`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({ sessionId, title }),
  });
  return handleResponse<Session>(response);
}

/**
 * 获取指定会话详情
 * @param sessionId 会话 ID
 * @returns 会话对象
 */
export async function getSession(sessionId: string): Promise<Session> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/chat/sessions/${sessionId}`,
    {
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<Session>(response);
}

/**
 * 更新会话标题
 * @param sessionId 会话 ID
 * @param title 新标题
 * @throws 更新失败时抛出错误
 */
export async function updateSessionTitle(
  sessionId: string,
  title: string,
): Promise<void> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/chat/sessions/${sessionId}`,
    {
      method: 'PUT',
      headers: getAuthHeaders(),
      body: JSON.stringify({ title }),
    },
  );
  if (!response.ok) {
    throw new Error('更新会话标题失败');
  }
}

/**
 * 删除会话
 * @param sessionId 会话 ID
 * @throws 删除失败时抛出错误
 */
export async function deleteSession(sessionId: string): Promise<void> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/chat/sessions/${sessionId}`,
    {
      method: 'DELETE',
      headers: getAuthHeaders(),
    },
  );
  if (!response.ok) {
    throw new Error('删除会话失败');
  }
}

/**
 * 切换会话置顶状态
 * @param sessionId 会话 ID
 * @throws 操作失败时抛出错误
 */
export async function toggleSessionPin(sessionId: string): Promise<void> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/chat/sessions/${sessionId}/pin`,
    {
      method: 'PATCH',
      headers: getAuthHeaders(),
    },
  );
  if (!response.ok) {
    throw new Error('切换会话置顶状态失败');
  }
}

/**
 * 复制会话：创建一个新会话，复制原会话的所有消息
 * @param sessionId 原会话 ID
 * @returns 新创建的会话对象
 */
export async function duplicateSession(sessionId: string): Promise<Session> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/chat/sessions/${sessionId}/duplicate`,
    {
      method: 'POST',
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<Session>(response);
}

/**
 * 导出会话：返回会话信息和所有消息
 * @param sessionId 会话 ID
 * @param format 导出格式 (json / markdown / text)
 * @returns 导出内容（包含 content 和 filename）
 */
export async function exportSession(
  sessionId: string,
  format: 'json' | 'markdown' | 'text' = 'json',
): Promise<{
  content?: string;
  filename: string;
  session?: any;
  messages?: any[];
  exportedAt?: string;
}> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/chat/sessions/${sessionId}/export?format=${format}`,
    { headers: getAuthHeaders() },
  );
  return handleResponse<{
    content?: string;
    filename: string;
    session?: any;
    messages?: any[];
    exportedAt?: string;
  }>(response);
}

/**
 * 获取指定会话的消息列表
 * @param sessionId 会话 ID
 * @returns 消息记录列表
 */
export async function getSessionMessages(
  sessionId: string,
): Promise<ChatHistoryRecord[]> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/chat/sessions/${sessionId}/messages`,
    {
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<ChatHistoryRecord[]>(response);
}

/**
 * 上传文件
 * @param file 要上传的文件
 * @returns 包含文件 URL 的响应
 */
export async function uploadFile(file: File): Promise<UploadResponse> {
  const formData = new FormData();
  formData.append('file', file);
  const response = await apiFetch(`${API_ENDPOINTS.BASE_URL}/upload`, {
    method: 'POST',
    body: formData,
  });
  return handleResponse<UploadResponse>(response);
}

/** 文档提取响应（POST /upload/extract） */
export interface ExtractDocumentResponse {
  /** 提取的纯文本 */
  text: string;
  /** 转换为 Tiptap JSONContent 格式，可直接喂给编辑器 */
  contentJson: unknown;
  /** 原始文件名 */
  fileName: string;
  /** 文件大小（字节） */
  sizeBytes: number;
  /** 文件下载 URL */
  fileUrl: string;
  /** 是否被截断（超过配置的解析上限） */
  truncated: boolean;
  /** 截断上限（0 = 未人为限制，仅受模型窗口约束） */
  limit: number;
  /** 文档原始总字符数（截断前） */
  totalChars?: number;
  /** 当前模型上下文窗口按 ≈4 字符/token 估算的字符数（发送前预检用） */
  modelWindowChars?: number;
  /** 后端创建的文档记录 ID（已废弃：输入框上传不再入库，此字段恒为 undefined） */
  documentId?: number;
  /** 来源格式标记：'xlsx' 时前端编辑器把 sheet 文本转为网格表格；其他格式为 undefined */
  sourceFormat?: string;
  /** Excel 各 sheet 名称（仅 sourceFormat='xlsx' 时有值） */
  sheetNames?: string[];
}

/**
 * 上传文档并提取纯文本内容
 * 与 uploadFile 的区别：这个接口会解析文档内容，让 AI 能真正读到
 *
 * @param file 要提取的文档文件（docx/pdf/xlsx/txt/md 等）
 * @returns 提取结果，包含 text / contentJson / fileUrl 等
 */
export async function extractDocument(
  file: File,
): Promise<ExtractDocumentResponse> {
  const formData = new FormData();
  formData.append('file', file);
  const response = await apiFetch(`${API_ENDPOINTS.BASE_URL}/upload/extract`, {
    method: 'POST',
    body: formData,
  });
  return handleResponse<ExtractDocumentResponse>(response);
}

/**
 * 更新消息内容
 * @param id 消息 ID
 * @param content 新内容
 * @throws 更新失败时抛出错误
 */
export async function updateMessage(
  id: string,
  content: string,
): Promise<void> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/chat/messages/${id}`,
    {
      method: 'PUT',
      headers: getAuthHeaders(),
      body: JSON.stringify({ content }),
    },
  );
  if (!response.ok) {
    throw new Error('更新消息失败');
  }
}

/**
 * 删除消息
 * @param id 消息 ID
 * @throws 删除失败时抛出错误
 */
export async function deleteMessage(id: string): Promise<void> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/chat/messages/${id}`,
    {
      method: 'DELETE',
      // 必须带身份头：后端 OptionalAuthGuard 无 Authorization/X-Anon-Token 时直接 401，
      // 且 SessionService.deleteMessage 需要 userId 做会话归属校验（IDOR 防护）
      headers: getAuthHeaders(),
    },
  );
  if (!response.ok) {
    throw new Error('删除消息失败');
  }
}

// ============================================
// 知识库相关 API
// ============================================

/**
 * 上传文档到知识库
 * @param file 要上传的文档文件
 * @returns 上传结果，包含是否成功、消息和文档数量
 */
export async function uploadToKnowledgeBase(file: File): Promise<{
  success: boolean;
  message: string;
  documentCount?: number;
}> {
  const formData = new FormData();
  formData.append('file', file);

  const response = await apiFetch(API_ENDPOINTS.KNOWLEDGE_UPLOAD, {
    method: 'POST',
    body: formData,
  });

  return handleResponse<{
    success: boolean;
    message: string;
    documentCount?: number;
  }>(response);
}

// ============================================
// 模型管理 API
// ============================================

export interface AvailableModel {
  id: string;
  provider: 'ollama' | 'deepseek' | 'zhipu';
  name: string;
  description: string;
  requiresApiKey: boolean;
  supportsVision: boolean;
  supportsFunctionCalling: boolean;
}

export interface ModelInfoResponse {
  success: boolean;
  currentModelId: string;
  availableModels: AvailableModel[];
  hasDeepseekApiKey: boolean;
  hasZhipuApiKey: boolean;
  supportsVision: boolean;
  supportsFunctionCalling: boolean;
}

export async function getModelInfo(): Promise<ModelInfoResponse> {
  const response = await apiFetch(API_ENDPOINTS.MODELS);
  return handleResponse<ModelInfoResponse>(response);
}

export async function switchModel(modelId: string): Promise<{
  success: boolean;
  message: string;
  currentModel?: any;
}> {
  const response = await apiFetch(API_ENDPOINTS.MODELS_SWITCH, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({ modelId }),
  });
  return handleResponse<{
    success: boolean;
    message: string;
    currentModel?: any;
  }>(response);
}

export async function setModelApiKey(
  provider: string,
  apiKey: string,
): Promise<{
  success: boolean;
  message: string;
}> {
  const response = await apiFetch(API_ENDPOINTS.MODELS_APIKEY, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({ provider, apiKey }),
  });
  return handleResponse<{
    success: boolean;
    message: string;
  }>(response);
}

/**
 * 探测模型能力（vision / function calling / tool_choice）
 *
 * 使用应用内存中的 API Key 探测，结果写入后端 capabilities.json。
 * 探测完成后需刷新模型信息（重新调用 getModels）以获取更新后的能力值。
 */
export interface ProbeResult {
  supportsToolChoice: boolean;
  supportsVision: boolean;
  supportsFunctionCalling: boolean;
  probeNotes: string;
}

export async function probeModelCapabilities(): Promise<{
  success: boolean;
  message: string;
  lastProbedAt?: string;
  models?: Record<string, ProbeResult>;
  log?: string[];
}> {
  const response = await apiFetch(API_ENDPOINTS.MODELS_PROBE, {
    method: 'POST',
    headers: getAuthHeaders(),
  });
  return handleResponse<{
    success: boolean;
    message: string;
    lastProbedAt?: string;
    models?: Record<string, ProbeResult>;
    log?: string[];
  }>(response);
}

// ============================================
// 认证相关 API
// ============================================

export interface UserInfo {
  id: number;
  email: string | null;
  phone: string | null;
  username: string | null;
  avatar: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AuthResponse {
  success: boolean;
  message: string;
  user: UserInfo;
  token: string;
}

export async function register(body: {
  email?: string;
  phone?: string;
  password: string;
  username?: string;
}): Promise<AuthResponse> {
  const response = await apiFetch(API_ENDPOINTS.AUTH_REGISTER, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(body),
  });
  return handleResponse<AuthResponse>(response);
}

export async function login(body: {
  account: string;
  password: string;
}): Promise<AuthResponse> {
  const response = await apiFetch(API_ENDPOINTS.AUTH_LOGIN, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(body),
  });
  return handleResponse<AuthResponse>(response);
}

export async function getProfile(token: string): Promise<UserInfo> {
  const headers = getAuthHeaders();
  headers['Authorization'] = `Bearer ${token}`;
  const response = await apiFetch(API_ENDPOINTS.AUTH_PROFILE, {
    method: 'GET',
    headers,
  });
  return handleResponse<UserInfo>(response);
}

export async function updateProfile(
  token: string,
  body: { username?: string; avatar?: string },
): Promise<{ success: boolean; message: string; user: UserInfo }> {
  const headers = getAuthHeaders();
  headers['Authorization'] = `Bearer ${token}`;
  const response = await apiFetch(API_ENDPOINTS.AUTH_PROFILE, {
    method: 'PUT',
    headers,
    body: JSON.stringify(body),
  });
  return handleResponse<{ success: boolean; message: string; user: UserInfo }>(
    response,
  );
}

export async function verifyToken(token: string): Promise<{
  success: boolean;
  valid: boolean;
  user: UserInfo;
}> {
  const headers = getAuthHeaders();
  headers['Authorization'] = `Bearer ${token}`;
  const response = await apiFetch(API_ENDPOINTS.AUTH_VERIFY, {
    method: 'GET',
    headers,
  });
  return handleResponse<{ success: boolean; valid: boolean; user: UserInfo }>(
    response,
  );
}

export async function changePassword(
  token: string,
  body: { oldPassword: string; newPassword: string },
): Promise<{ success: boolean; message: string }> {
  const headers = getAuthHeaders();
  headers['Authorization'] = `Bearer ${token}`;
  const response = await apiFetch(API_ENDPOINTS.AUTH_CHANGE_PASSWORD, {
    method: 'PUT',
    headers,
    body: JSON.stringify(body),
  });
  return handleResponse<{ success: boolean; message: string }>(response);
}

// ============================================
// 语音识别 API
// ============================================

export interface TranscribeResult {
  taskId: string;
  status: 'pending' | 'success' | 'failed';
  text?: string;
  segments?: Array<{ start: number; end: number; text: string }>;
  message?: string;
}

/** 提交长音频转写任务 */
export async function submitTranscribe(
  file: File,
  format?: string,
): Promise<{ taskId: string; status: string }> {
  const formData = new FormData();
  formData.append('file', file);
  if (format) formData.append('format', format);

  const token = localStorage.getItem('miaoma_auth_token');
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const response = await apiFetch(API_ENDPOINTS.SPEECH_TRANSCRIBE, {
    method: 'POST',
    headers,
    body: formData,
  });
  return handleResponse<{ taskId: string; status: string }>(response);
}

/** 查询长音频转写结果 */
export async function queryTranscribe(
  taskId: string,
): Promise<TranscribeResult> {
  const response = await apiFetch(`${API_ENDPOINTS.SPEECH_TRANSCRIBE}/${taskId}`, {
    headers: getAuthHeaders(),
  });
  return handleResponse<TranscribeResult>(response);
}

// ============================================
// 生成文档管理 API（下载/预览/删除/收藏）
// ============================================

/**
 * 用户主动删除生成的文档
 */
export async function deleteGeneratedDocument(
  key: string,
): Promise<{ success: boolean; message?: string }> {
  const response = await apiFetch(`${API_BASE_URL}/chat/documents/${key}`, {
    method: 'DELETE',
    headers: getAuthHeaders(),
  });
  return handleResponse<{ success: boolean; message?: string }>(response);
}

/**
 * 切换文档收藏状态
 * 收藏的文档不参与自动清理（TTL/idle 都不删除）
 */
export async function setDocumentFavorite(
  key: string,
  favorited: boolean,
): Promise<{ success: boolean; favorited: boolean; message?: string }> {
  const response = await apiFetch(
    `${API_BASE_URL}/chat/documents/${key}/favorite`,
    {
      method: 'PATCH',
      headers: getAuthHeaders(),
      body: JSON.stringify({ favorited }),
    },
  );
  return handleResponse<{
    success: boolean;
    favorited: boolean;
    message?: string;
  }>(response);
}

/** 收藏文档的 API 返回类型（与 MessageAttachment 对齐） */
export interface FavoriteDocument {
  key: string;
  filename: string;
  format: string;
  sizeBytes: number;
  downloadUrl: string;
  previewUrl: string;
  expiresAt: number;
  favorited: boolean;
}

/**
 * 获取当前用户所有收藏且未过期的文档清单
 * 用于"我的收藏"面板跨会话展示
 */
export async function fetchFavoriteDocuments(): Promise<FavoriteDocument[]> {
  const response = await apiFetch(`${API_BASE_URL}/chat/documents/favorites`, {
    method: 'GET',
    headers: getAuthHeaders(),
  });
  const result = await handleResponse<{
    success: boolean;
    data: FavoriteDocument[];
  }>(response);
  return result.data || [];
}

export async function uploadAvatar(
  token: string,
  file: File,
): Promise<{ success: boolean; message: string; user: UserInfo }> {
  const formData = new FormData();
  formData.append('file', file);
  const response = await apiFetch(API_ENDPOINTS.AUTH_AVATAR, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
    },
    body: formData,
  });
  return handleResponse<{ success: boolean; message: string; user: UserInfo }>(
    response,
  );
}

/**
 * 获取知识库状态
 * @returns 知识库状态信息
 */
export async function getKnowledgeBaseStatus(): Promise<{
  status: 'ready' | 'empty' | 'error';
  message: string;
  hasContentUpdate?: boolean;
  stats?: {
    documentCount: number;
    uploadedDocumentCount: number;
    knowledgeSourcePageCount: number;
    collectionName: string;
    activeVersionCount?: number;
    totalVersionCount?: number;
    totalChunkCount?: number;
    lastUpdatedAt?: string | null;
  };
}> {
  const response = await apiFetch(API_ENDPOINTS.KNOWLEDGE_STATUS, {
    method: 'GET',
  });

  const data = await handleResponse<any>(response);

  const documentCount = data.documentCount ?? data.stats?.documentCount ?? 0;
  const uploadedDocumentCount = data.uploadedDocumentCount ?? 0;
  const knowledgeSourcePageCount = data.knowledgeSourcePageCount ?? 0;
  const isEmpty = documentCount === 0;

  return {
    status: isEmpty ? 'empty' : data.status || 'ready',
    message: data.message || '',
    hasContentUpdate: data.hasContentUpdate || false,
    stats: {
      documentCount,
      uploadedDocumentCount,
      knowledgeSourcePageCount,
      collectionName: data.collectionName || data.stats?.collectionName || '',
      activeVersionCount: data.activeVersionCount,
      totalVersionCount: data.totalVersionCount,
      totalChunkCount: data.totalChunkCount,
      lastUpdatedAt: data.lastUpdatedAt,
    },
  };
}

/**
 * 搜索知识库
 * @param query 搜索查询
 * @param topK 返回结果数量（默认3）
 * @param filter 元数据过滤条件（如 { documentId: "42" } 只搜当前文档）
 * @param signal AbortSignal，用于中断请求
 * @returns 搜索结果
 */
export async function searchKnowledgeBase(
  query: string,
  topK: number = 3,
  filter?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{
  success: boolean;
  query: string;
  results: Array<{
    content: string;
    metadata: any;
    score: number;
  }>;
  context: string;
}> {
  const response = await apiFetch(API_ENDPOINTS.KNOWLEDGE_SEARCH, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({ query, topK, filter }),
    signal,
  });

  return handleResponse<{
    success: boolean;
    query: string;
    results: Array<{
      content: string;
      metadata: any;
      score: number;
    }>;
    context: string;
  }>(response);
}

export async function clearKnowledgeBase(): Promise<{
  success: boolean;
  message: string;
}> {
  const response = await apiFetch(
    API_ENDPOINTS.KNOWLEDGE_SEARCH.replace('/search', '/clear'),
    {
      method: 'DELETE',
    },
  );

  return handleResponse<{
    success: boolean;
    message: string;
  }>(response);
}

// ============================================
// 摘要相关 API
// ============================================

export interface SessionSummaryData {
  id?: number;
  sessionId: string;
  summaryContent: string;
  coveredMessageCount: number;
  userId?: string;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * 获取指定会话的摘要
 * @param sessionId 会话 ID
 * @returns 摘要数据
 */
export async function getSessionSummary(
  sessionId: string,
): Promise<SessionSummaryData> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/memory/sessions/${sessionId}/summary`,
    {
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<SessionSummaryData>(response);
}

/**
 * 手动触发摘要生成/更新
 * @param sessionId 会话 ID
 * @returns 生成的摘要数据
 */
export async function generateSessionSummary(
  sessionId: string,
): Promise<SessionSummaryData> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/memory/sessions/${sessionId}/summary`,
    {
      method: 'POST',
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<SessionSummaryData>(response);
}

// ============================================
// 用户记忆相关 API
// ============================================

export interface UserMemoryData {
  id: number;
  content: string;
  category: string;
  sourceSessionId: string | null;
  userId: string;
  importance: number;
  accessCount: number;
  /** 向量库同步状态：false = 待同步（检索层暂未收录，兜底仍可用） */
  vectorSynced: boolean;
  /** 身份类型：my_email/my_phone/my_feishu_id/contact；null = 普通自由文本记忆 */
  kind: string | null;
  /** 结构化精确值（如 2656280677@qq.com），仅 kind 非空时有意义 */
  value: string | null;
  /** self = 用户本人；其他 = 第三方名字 */
  owner: string | null;
  /** 联系人标签（kind=contact 时有值，如"妈妈"） */
  label: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UserMemoriesResponse {
  success: boolean;
  memories: UserMemoryData[];
  count: number;
}

/**
 * 获取用户的所有记忆
 * @param userId 用户 ID（默认 'default'）
 * @returns 记忆列表
 */
export async function getUserMemories(
  userId?: string,
): Promise<UserMemoriesResponse> {
  const url = userId
    ? `${API_ENDPOINTS.BASE_URL}/memory/memories?userId=${userId}`
    : `${API_ENDPOINTS.BASE_URL}/memory/memories`;
  const response = await apiFetch(url, {
    headers: getAuthHeaders(),
  });
  return handleResponse<UserMemoriesResponse>(response);
}

/**
 * 手动添加一条用户记忆
 * @param content 记忆内容
 * @param category 分类（preference | fact | decision | context | skill）
 * @param importance 重要性（1-5）
 * @returns 新增的记忆
 */
export async function addUserMemory(
  content: string,
  category: string = 'fact',
  importance: number = 3,
  structured?: MemoryStructuredFields,
): Promise<{ success: boolean; memory: UserMemoryData }> {
  const response = await apiFetch(`${API_ENDPOINTS.BASE_URL}/memory/memories`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({ content, category, importance, ...structured }),
  });
  return handleResponse<{ success: boolean; memory: UserMemoryData }>(response);
}

/**
 * 删除一条用户记忆
 * @param id 记忆 ID
 */
export async function deleteUserMemory(
  id: number,
): Promise<{ success: boolean; message: string }> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/memory/memories/${id}`,
    {
      method: 'DELETE',
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<{ success: boolean; message: string }>(response);
}

/** 结构化身份字段（记忆结构化·第二期）：随添加/编辑记忆接口可选传入 */
export interface MemoryStructuredFields {
  kind?: string;
  value?: string;
  owner?: string;
  label?: string;
}

/**
 * 更新一条用户记忆
 * @param id 记忆 ID
 * @param content 新内容
 * @param category 新分类
 * @param importance 新重要性
 * @param structured 可选结构化字段（编辑身份记忆时传；校验失败返回 success:false + message）
 */
export async function updateUserMemory(
  id: number,
  content: string,
  category?: string,
  importance?: number,
  structured?: MemoryStructuredFields,
): Promise<{ success: boolean; memory?: UserMemoryData; message?: string }> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/memory/memories/${id}`,
    {
      method: 'PUT',
      headers: getAuthHeaders(),
      body: JSON.stringify({ content, category, importance, ...structured }),
    },
  );
  return handleResponse<{ success: boolean; memory?: UserMemoryData; message?: string }>(response);
}

/**
 * 清空用户所有记忆
 * @param userId 用户 ID
 */
export async function clearUserMemories(
  userId?: string,
): Promise<{ success: boolean; message: string }> {
  const url = userId
    ? `${API_ENDPOINTS.BASE_URL}/memory/memories?userId=${userId}`
    : `${API_ENDPOINTS.BASE_URL}/memory/memories`;
  const response = await apiFetch(url, {
    method: 'DELETE',
    headers: getAuthHeaders(),
  });
  return handleResponse<{ success: boolean; message: string }>(response);
}

/**
 * 手动触发记忆提取
 * @param sessionId 会话 ID
 */
export async function extractMemories(
  sessionId: string,
): Promise<UserMemoriesResponse> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/memory/memories/extract/${sessionId}`,
    {
      method: 'POST',
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<UserMemoriesResponse>(response);
}

/**
 * 全量重建当前用户的记忆向量（"全部同步"按钮）
 * 手动对账 / 存量迁移 / 假空自愈三合一
 */
export async function rebuildMemoryVectors(): Promise<{
  success: boolean;
  syncedCount?: number;
  message?: string;
}> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/memory/memories/rebuild-vectors`,
    {
      method: 'POST',
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<{
    success: boolean;
    syncedCount?: number;
    message?: string;
  }>(response);
}

/**
 * 单条补传：把指定记忆同步到向量库（"待同步"条目的补传按钮）
 * @param id 记忆 ID
 */
export async function syncMemoryVector(
  id: number,
): Promise<{ success: boolean; message?: string }> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/memory/memories/${id}/sync-vector`,
    {
      method: 'POST',
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<{ success: boolean; message?: string }>(response);
}

// ============================================
// 文档版本管理 API
// ============================================

export interface DocumentItem {
  id: number;
  title: string;
  description: string | null;
  tags: string[] | null;
  currentVersionId: number | null;
  createdAt: string;
  updatedAt: string;
}

/** 注入扫描发现项（与后端 ScanFinding 对应） */
export interface ScanFindingItem {
  /** 产生阶段：静态签名扫描 / LLM chunk 级判定 */
  stage: 'static' | 'llm';
  /** 严重级别：拦截（直接拒绝）/ 可疑（需人工复核）/ 仅记录 */
  severity: 'blocked' | 'suspicious' | 'info';
  /** 发现项类型标识（如 block-pattern / zero-width / llm-judge） */
  type: string;
  /** 发现项描述（中文） */
  detail: string;
  /** 命中 chunk 的序号（LLM 判定阶段） */
  chunkIndex?: number;
  /** 命中位置附近的原文片段（溯源用） */
  evidence?: string;
}

/** 版本注入扫描状态 */
export type VersionScanStatus =
  | 'pending'
  | 'scanning'
  | 'passed'
  | 'needs_review'
  | 'approved'
  | 'rejected';

export interface DocumentVersionItem {
  id: number;
  documentId: number;
  versionNumber: number;
  fileUrl: string;
  fileSize: number;
  fileType: string;
  checksum: string | null;
  status: 'draft' | 'active' | 'archived';
  parsingStatus: 'pending' | 'parsing' | 'success' | 'failed';
  /** 注入扫描门禁状态 */
  scanStatus: VersionScanStatus;
  /** 扫描发现项明细（复核界面展示） */
  scanFindings: ScanFindingItem[] | null;
  /** 最近一次扫描完成时间 */
  scannedAt: string | null;
  uploadedBy: string;
  createdAt: string;
  updatedAt: string;
  /**
   * PDF 解析质量报告（Phase 2.6 门禁，仅 PDF 版本可能非空）：
   * verdict='low' 时版本时间线标记"解析质量较低"；
   * reject 级在上传入口已被拦截，不会出现在版本列表中
   */
  parseQuality?: {
    extractableRatio: number | null;
    mojibakeRate: number;
    verdict: 'pass' | 'low' | 'reject';
    reasons: string[];
    textChars: number;
    baselineChars: number | null;
  } | null;
}

/** 发布接口的扫描门禁结果（扫描关闭时为 null） */
export interface ScanGateResult {
  verdict: 'passed' | 'needs_review' | 'blocked';
  findings: ScanFindingItem[];
}

/** 待人工复核条目 */
export interface PendingScanReviewItem {
  version: DocumentVersionItem;
  documentTitle: string;
}

export interface DocumentAuditLogItem {
  id: number;
  documentId: number;
  versionId: number | null;
  action:
    | 'upload'
    | 'activate'
    | 'archive'
    | 'rollback'
    | 'delete'
    | 'scan_hold'
    | 'scan_reject'
    | 'review_approve'
    | 'review_reject';
  operator: string;
  detail: string | null;
  createdAt: string;
}

export interface DiffLine {
  value: string;
  added?: boolean;
  removed?: boolean;
}

/** 获取文档列表 */
export async function getDocuments(): Promise<DocumentItem[]> {
  const response = await apiFetch(`${API_ENDPOINTS.DOCUMENTS}`, {
    headers: getAuthHeaders(),
  });
  const data = await handleResponse<{
    success: boolean;
    documents: DocumentItem[];
  }>(response);
  return data.documents ?? [];
}

/**
 * 修改文档元信息（标题/描述/标签）
 *
 * 仅更新传入的字段，未传字段保持不变；tags 传空数组表示清空全部标签
 */
export async function updateDocumentMeta(
  id: number,
  meta: { title?: string; description?: string; tags?: string[] },
): Promise<void> {
  const response = await apiFetch(`${API_ENDPOINTS.DOCUMENTS}/${id}`, {
    method: 'PUT',
    headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(meta),
  });
  await handleResponse<{ success: boolean }>(response);
}

/** 获取单个文档详情 */
export async function getDocument(id: number): Promise<DocumentItem> {
  const response = await apiFetch(`${API_ENDPOINTS.DOCUMENTS}/${id}`, {
    headers: getAuthHeaders(),
  });
  return handleResponse<DocumentItem>(response);
}

/** 按标题查找文档（用于编辑器草稿模式按文件名匹配已有文档） */
export async function getDocumentByTitle(
  title: string,
): Promise<DocumentItem | null> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/by-title?title=${encodeURIComponent(title)}`,
    {
      headers: getAuthHeaders(),
    },
  );
  const data = await handleResponse<{
    success: boolean;
    document: DocumentItem | null;
  }>(response);
  return data.document ?? null;
}

/** 富文本编辑器内容响应 */
export interface DocumentContentResponse {
  success: boolean;
  // unknown 已包含 null，写成 `unknown | null` 会被 TS 判为冗余联合
  contentJson: unknown;
  contentText: string | null;
  contentUpdatedAt: string | null;
}

/** 获取文档的富文本编辑器内容 */
export async function getDocumentContent(
  id: number,
): Promise<DocumentContentResponse> {
  const response = await apiFetch(`${API_ENDPOINTS.DOCUMENTS}/${id}/content`, {
    headers: getAuthHeaders(),
  });
  return handleResponse<DocumentContentResponse>(response);
}

/** 保存文档的富文本编辑器内容 */
export async function saveDocumentContent(
  id: number,
  payload: { contentJson: unknown; contentText: string },
): Promise<{ success: boolean; contentUpdatedAt: string | null }> {
  const response = await apiFetch(`${API_ENDPOINTS.DOCUMENTS}/${id}/content`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
    body: JSON.stringify(payload),
  });
  return handleResponse<{ success: boolean; contentUpdatedAt: string | null }>(
    response,
  );
}

/**
 * 草稿保存：按文件名匹配创建文档或新增版本
 *
 * 用于聊天输入框上传的文件：上传时仅解析不入库，
 * 用户在编辑器中编辑保存时调用此接口，按文件名决定是新建文档还是新增版本。
 *
 * @param fileName 原始文件名（用于匹配已有文档）
 * @param contentJson Tiptap JSONContent 编辑器内容
 * @param contentText 纯文本内容（用于 RAG 分块）
 * @returns 创建/更新的文档和版本信息
 */
export async function saveDocumentDraft(
  fileName: string,
  contentJson: unknown,
  contentText: string,
): Promise<{
  success: boolean;
  message: string;
  document: DocumentItem;
  version: DocumentVersionItem | null;
  isNew: boolean;
}> {
  const response = await apiFetch(`${API_ENDPOINTS.DOCUMENTS}/save-draft`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
    body: JSON.stringify({ fileName, contentJson, contentText }),
  });
  return handleResponse<{
    success: boolean;
    message: string;
    document: DocumentItem;
    version: DocumentVersionItem | null;
    isNew: boolean;
  }>(response);
}

/**
 * 发布文档版本到知识库（向量化 + 激活）
 * - DRAFT 版本：向量化 → 激活
 * - ACTIVE 版本：删除旧向量 → 重新向量化（重新发布）
 */
export async function publishToVectorStore(
  documentId: number,
  versionId: number,
): Promise<{
  success: boolean;
  version: DocumentVersionItem;
  /** 扫描门禁结果；后端关闭注入扫描（DOC_SCAN_ENABLED=false）时为 null */
  scanGate: ScanGateResult | null;
}> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/versions/${versionId}/publish`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
    },
  );
  return handleResponse<{
    success: boolean;
    version: DocumentVersionItem;
    scanGate: ScanGateResult | null;
  }>(response);
}

/** 获取待人工复核的版本列表（注入扫描判定为可疑） */
export async function getScanPendingReviews(): Promise<
  PendingScanReviewItem[]
> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/scan/pending-reviews`,
    {
      headers: getAuthHeaders(),
    },
  );
  const data = await handleResponse<{
    success: boolean;
    items: PendingScanReviewItem[];
  }>(response);
  return data.items ?? [];
}

/** 复核通过：后端校验内容未被篡改后发布入库 */
export async function approveScanReview(
  versionId: number,
): Promise<{ success: boolean; version: DocumentVersionItem }> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/scan/${versionId}/approve`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ operator: 'reviewer' }),
    },
  );
  return handleResponse<{ success: boolean; version: DocumentVersionItem }>(
    response,
  );
}

/** 批量复核通过结果（单条失败不中断其余条目，失败项保留在复核队列） */
export interface BulkApproveScanReviewResult {
  success: boolean;
  /** 本次成功通过并发布的版本 id 列表 */
  approvedVersionIds: number[];
  /** 失败条目明细（保留在复核队列中） */
  failed: Array<{
    versionId: number;
    documentTitle: string;
    versionNumber: number;
    error: string;
  }>;
}

/** 批量复核通过（全部确认）：串行放行复核队列中全部待复核版本 */
export async function approveAllScanReviews(): Promise<BulkApproveScanReviewResult> {
  const response = await apiFetch(`${API_ENDPOINTS.DOCUMENTS}/scan/approve-all`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
    body: JSON.stringify({ operator: 'reviewer' }),
  });
  return handleResponse<BulkApproveScanReviewResult>(response);
}

/** 复核拒绝：该版本不允许发布入库 */
export async function rejectScanReview(
  versionId: number,
  reason?: string,
): Promise<{ success: boolean; version: DocumentVersionItem }> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/scan/${versionId}/reject`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ operator: 'reviewer', reason }),
    },
  );
  return handleResponse<{ success: boolean; version: DocumentVersionItem }>(
    response,
  );
}

/** 上传文档（新建或新增版本） */
export async function uploadDocument(
  file: File,
  options?: {
    documentId?: number;
    title?: string;
    description?: string;
    tags?: string[];
  },
): Promise<{
  success: boolean;
  document: DocumentItem;
  version: DocumentVersionItem;
}> {
  const formData = new FormData();
  formData.append('file', file);
  if (options?.documentId)
    formData.append('documentId', String(options.documentId));
  if (options?.title) formData.append('title', options.title);
  if (options?.description) formData.append('description', options.description);
  if (options?.tags) formData.append('tags', JSON.stringify(options.tags));

  const response = await apiFetch(`${API_ENDPOINTS.DOCUMENTS}/upload`, {
    method: 'POST',
    // 身份头必须带：DocumentController 挂了 OptionalAuthGuard，
    // 缺 Authorization / X-Anon-Token 会被 401「缺少有效身份凭证」拒绝。
    // 不设 Content-Type，交给浏览器生成 multipart boundary。
    headers: getIdentityHeaders(),
    body: formData,
  });
  return handleResponse<{
    success: boolean;
    document: DocumentItem;
    version: DocumentVersionItem;
  }>(response);
}

/** 获取文档版本列表 */
export async function getDocumentVersions(
  documentId: number,
): Promise<DocumentVersionItem[]> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/versions`,
    {
      headers: getAuthHeaders(),
    },
  );
  const data = await handleResponse<{
    success: boolean;
    versions: DocumentVersionItem[];
  }>(response);
  return data.versions ?? [];
}

/** 导出指定版本内容到 md/txt/docx/xlsx 格式，返回 Blob */
export async function exportVersion(
  documentId: number,
  versionId: number,
  format: 'md' | 'txt' | 'docx' | 'xlsx' | 'pdf',
  /** xlsx 专用：传 true 时服务端把 LookupFill 关联填充改写为 INDEX/MATCH 真实公式 */
  options?: { withFormulas?: boolean },
): Promise<Blob> {
  const withFormulas =
    format === 'xlsx' && options?.withFormulas ? '&withFormulas=1' : '';
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/versions/${versionId}/export?format=${format}${withFormulas}`,
    { headers: getAuthHeaders() },
  );
  if (!response.ok) {
    throw new Error(`导出失败：${response.status}`);
  }
  return response.blob();
}

// ==================== AI 表格指令（M2 指令下推） ====================

/** 单个操作的执行报告项（与后端 OpReport 同构） */
export interface TableOpsReportItem {
  type: string;
  targetSheet: string;
  /** 中文执行结果说明（如"已删除 12 行""求和结果 41400 已追加"） */
  message: string;
}

/** AI 表格指令执行响应（与后端 TableOpsRunResult 同构） */
export interface TableOpsRunResponse {
  /** 是否成功；false 时 message 说明原因 */
  ok: boolean;
  /** 执行后的完整 sheet 结构化文本；语义填充分批报价时省略 */
  sheetText?: string;
  report?: TableOpsReportItem[];
  message?: string;
  /** 语义填充（功能 4）：命中填充意图时携带映射结果或分批报价 */
  semanticFill?: SemanticFillInfo;
  /** ReAct 循环的整体结果总结（模型产出，面向用户一句话）；降级旧路径时省略 */
  summary?: string;
  /**
   * clarify 反问载荷（两阶段交互第一阶段结果）：存在时表示指令的数据依赖
   * 参数不明（填充来源/关联键/更新条件/公式影响面/删除范围），**未修改任何
   * 数据**——渲染确认卡，用户选定策略后调 confirmTableOps 完成第二阶段
   */
  clarify?: ClarifyPayload;
}

// ==================== clarify 反问确认（两阶段交互） ====================

/** clarify 场景类型（与后端 ClarifyKindSchema 同构） */
export type ClarifyKind =
  | 'fill-source'
  | 'join-key'
  | 'condition'
  | 'aggregate-scope'
  | 'formula-preview'
  | 'destructive-preview';

/**
 * 用户选定策略（与后端 StrategySchema 同构）。选项自带的 strategy 原样回传；
 * 需要用户补充输入的策略（固定值自定义/键候选选择）由确认卡按此形状构造
 */
export type ClarifyStrategy =
  | {
      type: 'cross-sheet-lookup';
      targetSheet?: string;
      targetColumn: string;
      targetKeyColumn: string;
      sourceSheet: string;
      sourceKeyColumn: string;
      sourceValueColumn: string;
      keyMappings?: Array<{ targetKeyColumn: string; sourceKeyColumn: string }>;
    }
  | {
      type: 'ai-mapping-preview';
      targetSheet?: string;
      targetColumn: string;
      basisColumns?: string[];
    }
  | {
      type: 'fill-constant';
      targetSheet?: string;
      targetColumn: string;
      value: string;
    }
  | { type: 'keep-empty' }
  | {
      type:
        | 'condition-op'
        | 'aggregate-op'
        | 'formula-confirm'
        | 'confirm-pending';
      /** 后端编译/内嵌的确定性操作（前端不修改，原样回传） */
      op: Record<string, unknown>;
    };

/** 反问选项（选项内容由后端确定性分析器产出，前端展示 label/description 并回传 strategy） */
export interface ClarifyStrategyOption {
  id: string;
  label: string;
  description?: string;
  strategy: ClarifyStrategy;
}

/** fill-source 的单列空缺分组（多列空缺场景，每列独立选策略） */
export interface ClarifyColumnGroup {
  column: string;
  gapCount: number;
  candidates: ClarifyStrategyOption[];
}

/** join-key 的候选键对（附重合率，降序） */
export interface ClarifyKeyCandidate {
  label: string;
  targetKeyColumn: string;
  sourceKeyColumn: string;
  /** 0~1：目标表键值在来源表中的覆盖率，低于阈值时后端才转反问 */
  overlapRate: number;
}

/**
 * clarify 反问载荷：后端确定性分析器产出（选项内容不含 LLM 意见），
 * 前端渲染确认卡；confirm 时原样回传 clarify + 选定的 strategy
 */
export interface ClarifyPayload {
  kind: ClarifyKind;
  question: string;
  /** fill-source：按列分组的候选（每列独立选策略） */
  columns?: ClarifyColumnGroup[];
  /** 单列/非填充场景的顶层选项 */
  options?: ClarifyStrategyOption[];
  /** join-key：候选键对 */
  keyCandidates?: ClarifyKeyCandidate[];
  /** condition：目标列值分布（值 + 行数） */
  valueDistribution?: Array<{ value: string; count: number }>;
  /** formula-preview / destructive-preview：确定性预览 */
  previewHeaders?: string[];
  previewRows?: string[][];
  /** destructive-preview / formula-preview：预计影响行数/覆盖格数 */
  affectedCount?: number;
  /** ReAct 中途反问时的执行基底（前端不应用到编辑器，confirm 原样回传） */
  baseSheetText?: string;
  baseSheetTextHash?: string;
  /**
   * 发起指令时原文的 sha1（仅 ReAct 中途反问且已执行前缀时与 baseSheetTextHash
   * 不同）。confirm 时服务端凭它校验 liveSheetText——检测卡片停留期间的编辑。
   */
  originSheetTextHash?: string;
  /** 多 op 计划被 clarify 切分的前/后段（confirm 时服务端拼回） */
  baseOps?: Record<string, unknown>[];
  pendingOps?: Record<string, unknown>[];
}

/** 表格指令实时进度事件（ReAct 循环逐轮推送，SSE） */
export interface TableOpsProgressEvent {
  seq: number;
  /** thought=模型的判断打算 / action=正在执行的操作 / observation=执行结果观察 */
  phase: 'thought' | 'action' | 'observation';
  text: string;
}

/**
 * 消费表格指令类 SSE 流（table-ops / table-ops/confirm 共用）：
 * progress 事件转 onProgress，result 事件聚合为最终响应。
 * 非流式响应（后端旧版本/网关降级为 JSON）由调用方先行处理。
 */
async function consumeTableOpsStream(
  response: Response,
  onProgress?: (event: TableOpsProgressEvent) => void,
): Promise<TableOpsRunResponse> {
  const reader = response.body?.getReader();
  if (!reader) {
    return { ok: false, message: '当前环境不支持流式响应，请更新应用' };
  }
  const decoder = new TextDecoder();
  let buffer = '';
  let finalResult: TableOpsRunResponse | null = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const { events, remainingBuffer } = parseSSEFrames(buffer);
    buffer = remainingBuffer;
    for (const ev of events) {
      if (ev.eventType === 'progress') {
        try {
          onProgress?.(JSON.parse(ev.eventData) as TableOpsProgressEvent);
        } catch (e) {
          console.warn('[api] 表格指令进度事件解析失败:', e);
        }
      } else if (ev.eventType === 'result') {
        try {
          finalResult = JSON.parse(ev.eventData) as TableOpsRunResponse;
        } catch (e) {
          console.warn('[api] 表格指令结果事件解析失败:', e);
        }
      }
      // [DONE] 帧无 eventType（裸 data），parseSSEFrames 已跳过，循环靠 reader.done 收尾
    }
  }
  return (
    finalResult ?? { ok: false, message: '连接中断，未收到执行结果，请重试' }
  );
}

/**
 * 执行 AI 表格指令（SSE 流式）：自然语言指令 + 当前表格数据 → 服务端 ReAct
 * 工具循环（LLM 逐轮选操作，执行器精确执行）→ onProgress 实时收到每轮进度
 * （"正在使用加法求和计算……"），最终返回新文本 + 执行报告。
 * 无副作用，确认应用由前端负责。
 *
 * 响应可能携带 clarify（数据依赖参数不明，未修改数据）——此时渲染确认卡，
 * 用户选定策略后调 confirmTableOps 完成第二阶段。
 *
 * documentId 传入后（已保存文档），每个操作执行后过该文档的启用表格规则
 * （功能 5 规则门禁，违规即回滚该步）。未保存文档省略（无规则可查）。
 */
export async function runTableOps(
  params: {
    instruction: string;
    sheetText: string;
    documentId?: number;
  },
  onProgress?: (event: TableOpsProgressEvent) => void,
): Promise<TableOpsRunResponse> {
  const response = await apiFetch(`${API_ENDPOINTS.DOCUMENTS}/table-ops`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(params),
  });

  // 双保险：非 SSE 响应（后端旧版本 / 网关降级为 JSON）按旧协议解析
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('text/event-stream')) {
    return handleResponse<TableOpsRunResponse>(response);
  }
  return consumeTableOpsStream(response, onProgress);
}

/**
 * clarify 确认（两阶段交互第二阶段，SSE 流式）：用户在确认卡选定策略后回传 →
 * 服务端编译为确定性 ops（全程无 LLM）→ 执行 → 返回新文本 + 报告。
 *
 * TOCTOU 校验基于**编辑器实时文本**（tableDocToSheetText 实时序列化，未保存的
 * 手改也参与比对）：
 *   - 无前缀 op（baseOps 空）：sheetText = 实时文本，服务端 hash 校验直接拦截
 *     卡片停留期间的任何编辑（保存与否无关）；
 *   - 有前缀 op：执行基底必须是 clarify.baseSheetText（中间态，编辑器里没有），
 *     实时文本经 liveSheetText 附带，服务端凭 originSheetTextHash 校验原文未变。
 */
export async function confirmTableOps(
  params: {
    sheetText: string;
    sheetTextHash: string;
    /** 编辑器实时文本：clarify.originSheetTextHash 存在（有前缀 op）时必传 */
    liveSheetText?: string;
    clarify: ClarifyPayload;
    strategies: ClarifyStrategy[];
    instruction?: string;
    documentId?: number;
  },
  onProgress?: (event: TableOpsProgressEvent) => void,
): Promise<TableOpsRunResponse> {
  const response = await apiFetch(`${API_ENDPOINTS.DOCUMENTS}/table-ops/confirm`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(params),
  });

  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('text/event-stream')) {
    return handleResponse<TableOpsRunResponse>(response);
  }
  return consumeTableOpsStream(response, onProgress);
}

// ==================== 语义填充（功能 4） ====================

/** 规则提议（AI 建议把依据列取值白名单存为校验规则，用户确认后调 batchCreateTableRules 入库） */
export interface SemanticFillSuggestRule {
  name: string;
  column: string;
  values: string[];
  /** 规则绑定的目标工作表（多 sheet 文档里列可能在第二个 sheet；缺省 = 第一个工作表） */
  targetSheet?: string;
}

/**
 * 映射路径结果：后端已完成填充（新文本在 TableOpsRunResponse.sheetText，
 * 应用走通用确认流），本对象用于展示映射明细与规则提议卡片。
 */
export interface SemanticFillMappingResult {
  path: 'mapping';
  ok: true;
  targetColumn: string;
  /** 实际使用的依据列 */
  hintColumns: string[];
  emptyCount: number;
  distinctCount: number;
  /** 去重值映射明细（依据值 → 填充值） */
  mapping: Array<{ from: string; to: string }>;
  appliedRows: number;
  suggestRule?: SemanticFillSuggestRule;
}

/** 分批报价：去重值太多无法一次映射，需任务模式分批处理（未执行，等用户确认） */
export interface SemanticFillBatchQuote {
  path: 'batch';
  ok: true;
  targetColumn: string;
  hintColumns: string[];
  emptyCount: number;
  distinctCount: number;
  /** 需要的批次数 */
  batchCount: number;
  /** 每批行数 */
  batchRows: number;
  /** 目标工作表名（start 时原样回传，多 sheet 不落到第一张表） */
  targetSheet?: string;
  /** 参照工作表名（跨表填充时 start 时原样回传） */
  referenceSheet?: string;
}

export type SemanticFillInfo =
  | SemanticFillMappingResult
  | SemanticFillBatchQuote;

/** start 创建任务的回执 */
export interface SemanticFillStartResult {
  taskId: string;
  targetColumn: string;
  hintColumns: string[];
  emptyCount: number;
  batchCount: number;
  batchRows: number;
}

/** 任务状态（GET status 响应体；与后端 SemanticFillTaskStatus 同构） */
export interface SemanticFillTaskStatus {
  taskId: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  targetColumn: string;
  hintColumns: string[];
  emptyCount: number;
  batchCount: number;
  completedBatches: number;
  /** 进度 0~1 */
  progress: number;
  appliedRows: number;
  /** 用户已请求取消、当前批完成后停止 */
  cancelRequested: boolean;
  /** 终态且有已填充内容时的结果（failed/cancelled 时也可能是已完成批次的部分结果） */
  filledText?: string;
  error?: string;
  failedBatch?: number;
}

/** GET status 响应：任务不存在（已过期/服务重启）时 found:false */
export interface SemanticFillStatusResponse {
  found: boolean;
  task?: SemanticFillTaskStatus;
}

/**
 * 创建分批填充任务：服务端按传入的最新表格文本重新统计空缺并切批，
 * 立即开始后台执行，返回 taskId 供轮询。任务状态存服务端内存，
 * 服务重启后任务作废（status 返回 found:false）。
 */
export async function startSemanticFillTask(params: {
  instruction: string;
  sheetText: string;
  targetColumn: string;
  hintColumns: string[];
  targetSheet?: string;
  /** 参照工作表名（跨表填充："按 B 表内容补 A 表"） */
  referenceSheet?: string;
  documentId?: number;
}): Promise<SemanticFillStartResult> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/table-ops/semantic-fill/start`,
    {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(params),
    },
  );
  return handleResponse<SemanticFillStartResult>(response);
}

/** 查询分批填充任务的进度与结果 */
export async function getSemanticFillStatus(
  taskId: string,
): Promise<SemanticFillStatusResponse> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/table-ops/semantic-fill/status/${encodeURIComponent(taskId)}`,
    { headers: getAuthHeaders() },
  );
  return handleResponse<SemanticFillStatusResponse>(response);
}

/** 请求取消任务：协作式取消（当前批完成后停止），已完成批次结果保留可应用 */
export async function cancelSemanticFillTask(
  taskId: string,
): Promise<{ cancelled: boolean; message: string }> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/table-ops/semantic-fill/cancel/${encodeURIComponent(taskId)}`,
    { method: 'POST', headers: getAuthHeaders() },
  );
  return handleResponse<{ cancelled: boolean; message: string }>(response);
}

// ==================== 表格规则器（功能 5"表格的 ESLint"） ====================

/** 修复动作（与后端 FixActionSchema 同构）；规则未配置 = 只标记不修复 */
export type TableRuleFixAction =
  | { kind: 'fixedValue'; value: string }
  | { kind: 'formula'; expression: string }
  | { kind: 'deleteRow' };

/** 规则定义（与后端 TableRuleSchema discriminatedUnion 同构，type 与 params 联动） */
export type TableRuleInput =
  | {
      name: string;
      type: 'notEmpty';
      params: { column: string };
      fixAction?: TableRuleFixAction;
      targetSheet?: string;
    }
  | {
      name: string;
      type: 'allowedValues';
      params: { column: string; values: string[] };
      fixAction?: TableRuleFixAction;
      targetSheet?: string;
    }
  | {
      name: string;
      type: 'numericRange';
      params: { column: string; min?: number; max?: number };
      fixAction?: TableRuleFixAction;
      targetSheet?: string;
    }
  | {
      name: string;
      type: 'unique';
      params: { column: string };
      fixAction?: TableRuleFixAction;
      targetSheet?: string;
    }
  | {
      name: string;
      type: 'formula';
      params: { targetColumn: string; expression: string };
      fixAction?: TableRuleFixAction;
      targetSheet?: string;
    };

/** 后端返回的规则（含元数据；脏数据兜底时 params 可能回显原始 JSON） */
export type TableRuleDto = TableRuleInput & {
  id: number;
  documentId: number;
  enabled: boolean;
  /** 来源：manual 手写 / ai 提议入库 */
  source: string;
  createdAt: string;
  updatedAt: string;
};

/** 单条违规记录（与后端 RuleViolation 同构） */
export interface TableRuleViolation {
  ruleId: number;
  ruleName: string;
  ruleType: TableRuleInput['type'];
  /** 违规所在工作表名（规则绑定了 targetSheet 时前端据此区分展示） */
  sheetName: string;
  /** 数据行号（1 起，不含表头），与编辑器"第 N 行"口径一致 */
  rowIndex: number;
  column: string;
  currentValue: string;
  expectation: string;
  /** 该规则是否配置了修复动作 */
  fixable: boolean;
}

/** 失效规则（绑定的列/表达式引用列在表中不存在，面板标红处理） */
export interface TableRuleInvalidInfo {
  ruleId: number;
  ruleName: string;
  reason: string;
}

/** 检查结果（干跑，纯只读，与后端 RuleCheckResult 同构） */
export interface TableRuleCheckResult {
  checkedRules: number;
  violations: TableRuleViolation[];
  invalidRules: TableRuleInvalidInfo[];
  /** 违规清单是否因超出展示上限被截断 */
  truncated: boolean;
}

/** 单条规则的修复报告项 */
export interface TableRuleFixReportItem {
  ruleId: number;
  ruleName: string;
  message: string;
}

/** 修复响应：新表格文本 + 报告 + 过期跳过行数 */
export interface TableRuleFixResponse {
  sheetText: string;
  report: TableRuleFixReportItem[];
  /** 表格在检查后被改过、行号对不上的行数（服务端自动跳过，防篡改） */
  skippedStale: number;
}

/** 单列统计（AI 提议规则的依据） */
export interface TableRuleColumnStats {
  column: string;
  totalRows: number;
  emptyCount: number;
  distinctValues: string[];
  distinctCount: number;
  numericCount: number;
  numericMin?: number;
  numericMax?: number;
}

/** 单工作表统计 */
export interface TableRuleSheetStats {
  sheetName: string;
  columns: TableRuleColumnStats[];
}

/** AI 提议响应：统计 + 候选规则（不落库，用户确认后批量入库） */
export interface TableRuleSuggestResponse {
  stats: TableRuleSheetStats[];
  candidates: TableRuleInput[];
}

/** 规则更新入参；fixAction 传 null 表示清除修复动作 */
export interface TableRuleUpdatePatch {
  name?: string;
  enabled?: boolean;
  params?: Record<string, unknown>;
  fixAction?: Record<string, unknown> | null;
}

/** 拉取文档的全部规则（含停用） */
export async function listTableRules(
  documentId: number,
): Promise<TableRuleDto[]> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/table-rules`,
    { headers: getAuthHeaders() },
  );
  // 后端直接返回数组；非数组（异常响应）兜底为空列表
  const data = await handleResponse<TableRuleDto[] | null>(response);
  return Array.isArray(data) ? data : [];
}

/** 新增一条规则（手动创建） */
export async function createTableRule(
  documentId: number,
  rule: TableRuleInput,
): Promise<TableRuleDto> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/table-rules`,
    {
      method: 'POST',
      headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(rule),
    },
  );
  return handleResponse<TableRuleDto>(response);
}

/** 批量入库（AI 提议确认后，source 标记 ai），返回逐条成败 */
export async function batchCreateTableRules(
  documentId: number,
  rules: TableRuleInput[],
): Promise<{
  created: TableRuleDto[];
  failed: { name: string; reason: string }[];
}> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/table-rules/batch`,
    {
      method: 'POST',
      headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ rules }),
    },
  );
  return handleResponse<{
    created: TableRuleDto[];
    failed: { name: string; reason: string }[];
  }>(response);
}

/** 更新规则（改名/启停/改参数/改修复动作；fixAction 传 null 清除） */
export async function updateTableRule(
  ruleId: number,
  patch: TableRuleUpdatePatch,
): Promise<TableRuleDto> {
  const response = await apiFetch(`${API_ENDPOINTS.TABLE_RULES}/${ruleId}`, {
    method: 'PUT',
    headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return handleResponse<TableRuleDto>(response);
}

/** 删除单条规则 */
export async function deleteTableRule(
  ruleId: number,
): Promise<{ success: boolean }> {
  const response = await apiFetch(`${API_ENDPOINTS.TABLE_RULES}/${ruleId}`, {
    method: 'DELETE',
    headers: getAuthHeaders(),
  });
  return handleResponse<{ success: boolean }>(response);
}

/** 规则检查（干跑，无副作用）：违规行清单 + 失效规则 */
export async function checkTableRules(
  documentId: number,
  sheetText: string,
): Promise<TableRuleCheckResult> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/table-rules/check`,
    {
      method: 'POST',
      headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ sheetText }),
    },
  );
  return handleResponse<TableRuleCheckResult>(response);
}

/** 应用修复（用户确认后调用）：服务端以最新检查结果校验行号，过期行自动跳过 */
export async function fixTableRules(
  documentId: number,
  sheetText: string,
  items: { ruleId: number; rowIndex: number }[],
): Promise<TableRuleFixResponse> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/table-rules/fix`,
    {
      method: 'POST',
      headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ sheetText, items }),
    },
  );
  return handleResponse<TableRuleFixResponse>(response);
}

/** 列级统计（AI 提议依据，纯只读） */
export async function getTableRuleStats(
  documentId: number,
  sheetText: string,
): Promise<TableRuleSheetStats[]> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/table-rules/stats`,
    {
      method: 'POST',
      headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ sheetText }),
    },
  );
  return handleResponse<TableRuleSheetStats[]>(response);
}

/** AI 看列级统计提议规则候选（不落库，展示给用户确认） */
export async function suggestTableRules(
  documentId: number,
  sheetText: string,
): Promise<TableRuleSuggestResponse> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/table-rules/suggest`,
    {
      method: 'POST',
      headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ sheetText }),
    },
  );
  return handleResponse<TableRuleSuggestResponse>(response);
}

/** 激活版本 */
export async function activateVersion(
  documentId: number,
  versionId: number,
): Promise<{ success: boolean; version: DocumentVersionItem }> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/versions/${versionId}`,
    {
      method: 'PATCH',
      headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    },
  );
  return handleResponse<{ success: boolean; version: DocumentVersionItem }>(
    response,
  );
}

/** 归档版本 */
export async function archiveVersion(
  documentId: number,
  versionId: number,
): Promise<{ success: boolean; version: DocumentVersionItem }> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/versions/${versionId}`,
    {
      method: 'PATCH',
      headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'archived' }),
    },
  );
  return handleResponse<{ success: boolean; version: DocumentVersionItem }>(
    response,
  );
}

/** 回滚到指定版本 */
export async function rollbackVersion(
  documentId: number,
  versionId: number,
): Promise<{
  success: boolean;
  document: DocumentItem;
  activatedVersion: DocumentVersionItem;
}> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/rollback`,
    {
      method: 'POST',
      headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ versionId }),
    },
  );
  return handleResponse<{
    success: boolean;
    document: DocumentItem;
    activatedVersion: DocumentVersionItem;
  }>(response);
}

/** 删除版本 */
export async function deleteVersion(
  documentId: number,
  versionId: number,
): Promise<{ success: boolean; message: string }> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/versions/${versionId}`,
    {
      method: 'DELETE',
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<{ success: boolean; message: string }>(response);
}

/** 删除文档 */
export async function deleteDocument(
  id: number,
): Promise<{ success: boolean; message: string }> {
  const response = await apiFetch(`${API_ENDPOINTS.DOCUMENTS}/${id}`, {
    method: 'DELETE',
    headers: getAuthHeaders(),
  });
  return handleResponse<{ success: boolean; message: string }>(response);
}

/** 对比两个版本 */
export async function diffVersions(
  documentId: number,
  v1: number,
  v2: number,
): Promise<{ success: boolean; diff: DiffLine[] }> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/diff?v1=${v1}&v2=${v2}`,
    {
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<{ success: boolean; diff: DiffLine[] }>(response);
}

/** 获取审计日志 */
export async function getDocumentAuditLogs(
  documentId: number,
): Promise<DocumentAuditLogItem[]> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/${documentId}/audit-log`,
    {
      headers: getAuthHeaders(),
    },
  );
  const data = await handleResponse<{
    success: boolean;
    logs: DocumentAuditLogItem[];
  }>(response);
  return data.logs ?? [];
}

export interface PendingVectorOpItem {
  id: number;
  versionId: number;
  operation: 'remove' | 'update_status' | 'reindex';
  status: 'pending' | 'processing' | 'completed' | 'failed';
  retryCount: number;
  errorMessage: string | null;
  params: Record<string, any> | null;
  createdAt: string;
}

export async function getPendingVectorOps(): Promise<PendingVectorOpItem[]> {
  const response = await apiFetch(`${API_ENDPOINTS.DOCUMENTS}/pending-ops`, {
    headers: getAuthHeaders(),
  });
  const data = await handleResponse<{
    success: boolean;
    ops: PendingVectorOpItem[];
  }>(response);
  return data.ops ?? [];
}

export async function retrySingleVectorOp(
  opId: number,
): Promise<{ success: boolean; error?: string }> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/pending-ops/${opId}/retry`,
    {
      method: 'POST',
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<{ success: boolean; error?: string }>(response);
}

export async function deletePendingVectorOp(
  opId: number,
): Promise<{ success: boolean }> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/pending-ops/${opId}`,
    {
      method: 'DELETE',
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<{ success: boolean }>(response);
}

export async function retryAllFailedOps(): Promise<{
  success: boolean;
  retried: number;
  total: number;
}> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DOCUMENTS}/scheduler/retry-failed-ops`,
    {
      method: 'POST',
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<{ success: boolean; retried: number; total: number }>(
    response,
  );
}

// ============================================
// 知识源管理 API
// ============================================

export interface KnowledgeSourceItem {
  id: number;
  name: string;
  type: 'web' | 'feishu';
  config: Record<string, any>;
  syncInterval: number;
  lastSyncStatus: 'idle' | 'syncing' | 'success' | 'failed';
  lastSyncAt: string | null;
  lastSyncError: string | null;
  enabled: boolean;
  hasContentUpdate: boolean;
  maxDepth: number;
  maxPages: number;
  preferMarkdown: boolean;
  enableJsRendering: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeSourceStats {
  total: number;
  enabled: number;
  syncing: number;
  failed: number;
  success: number;
}

export interface KnowledgeSourceSyncLog {
  id: number;
  sourceId: number;
  status: 'running' | 'success' | 'failed';
  pagesFetched: number;
  chunksAdded: number;
  chunksUpdated: number;
  pagesNew: number;
  pagesUpdated: number;
  pagesDeleted: number;
  updatedPageDetails: Array<{ title: string; url: string }> | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export async function getKnowledgeSources(): Promise<KnowledgeSourceItem[]> {
  const response = await apiFetch(API_ENDPOINTS.KNOWLEDGE_SOURCES, {
    headers: getAuthHeaders(),
  });
  const data = await handleResponse<{
    success: boolean;
    data: KnowledgeSourceItem[];
  }>(response);
  return data.data;
}

export async function getKnowledgeSource(
  id: number,
): Promise<KnowledgeSourceItem> {
  const response = await apiFetch(`${API_ENDPOINTS.KNOWLEDGE_SOURCES}/${id}`, {
    headers: getAuthHeaders(),
  });
  const data = await handleResponse<{
    success: boolean;
    data: KnowledgeSourceItem;
  }>(response);
  return data.data;
}

export async function createKnowledgeSource(body: {
  name: string;
  type: string;
  config: Record<string, any>;
  syncInterval?: number;
  maxDepth?: number;
  maxPages?: number;
  preferMarkdown?: boolean;
  enableJsRendering?: boolean;
}): Promise<KnowledgeSourceItem> {
  const response = await apiFetch(API_ENDPOINTS.KNOWLEDGE_SOURCES, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(body),
  });
  const data = await handleResponse<{
    success: boolean;
    data: KnowledgeSourceItem;
  }>(response);
  return data.data;
}

export async function updateKnowledgeSource(
  id: number,
  body: Partial<{
    name: string;
    config: Record<string, any>;
    syncInterval: number;
    maxDepth: number;
    maxPages: number;
    preferMarkdown: boolean;
    enableJsRendering: boolean;
    enabled: boolean;
  }>,
): Promise<KnowledgeSourceItem> {
  const response = await apiFetch(`${API_ENDPOINTS.KNOWLEDGE_SOURCES}/${id}`, {
    method: 'PUT',
    headers: getAuthHeaders(),
    body: JSON.stringify(body),
  });
  const data = await handleResponse<{
    success: boolean;
    data: KnowledgeSourceItem;
  }>(response);
  return data.data;
}

export async function deleteKnowledgeSource(id: number): Promise<void> {
  await apiFetch(`${API_ENDPOINTS.KNOWLEDGE_SOURCES}/${id}`, {
    method: 'DELETE',
    headers: getAuthHeaders(),
  });
}

export async function syncKnowledgeSource(
  id: number,
): Promise<KnowledgeSourceSyncLog> {
  const response = await apiFetch(
    `${API_ENDPOINTS.KNOWLEDGE_SOURCES}/${id}/sync`,
    {
      method: 'POST',
      headers: getAuthHeaders(),
    },
  );
  const data = await handleResponse<{
    success: boolean;
    data: KnowledgeSourceSyncLog;
  }>(response);
  return data.data;
}

export async function resetKnowledgeSourceStatus(id: number): Promise<void> {
  await apiFetch(`${API_ENDPOINTS.KNOWLEDGE_SOURCES}/${id}/reset-status`, {
    method: 'POST',
    headers: getAuthHeaders(),
  });
}

export async function acknowledgeKnowledgeSourceUpdate(
  id: number,
): Promise<void> {
  await apiFetch(`${API_ENDPOINTS.KNOWLEDGE_SOURCES}/${id}/acknowledge-update`, {
    method: 'POST',
    headers: getAuthHeaders(),
  });
}

export async function getKnowledgeSourceStats(): Promise<KnowledgeSourceStats> {
  const response = await apiFetch(`${API_ENDPOINTS.KNOWLEDGE_SOURCES}/stats`, {
    headers: getAuthHeaders(),
  });
  const data = await handleResponse<{
    success: boolean;
    data: KnowledgeSourceStats;
  }>(response);
  return data.data;
}

export async function getKnowledgeSourceSyncLogs(
  id: number,
  limit: number = 20,
): Promise<KnowledgeSourceSyncLog[]> {
  const response = await apiFetch(
    `${API_ENDPOINTS.KNOWLEDGE_SOURCES}/${id}/logs?limit=${limit}`,
    { headers: getAuthHeaders() },
  );
  const data = await handleResponse<{
    success: boolean;
    data: KnowledgeSourceSyncLog[];
  }>(response);
  return data.data;
}

export async function batchSyncKnowledgeSources(
  sourceIds: number[],
): Promise<Array<{ sourceId: number; success: boolean; message: string }>> {
  const response = await apiFetch(
    `${API_ENDPOINTS.KNOWLEDGE_SOURCES}/batch/sync`,
    {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ sourceIds }),
    },
  );
  const data = await handleResponse<{
    success: boolean;
    data: Array<{ sourceId: number; success: boolean; message: string }>;
  }>(response);
  return data.data;
}

// ============================================
// LLM 用量统计 API
// ============================================

export interface LlmUsageStats {
  totalCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  avgResponseTimeMs: number;
  knowledgeBaseHitRate: number;
  dailyStats: Record<
    string,
    { calls: number; inputTokens: number; outputTokens: number }
  >;
  recentRecords: Array<{
    id: number;
    userId: string;
    sessionId: string;
    modelId: string;
    inputTokens: number;
    outputTokens: number;
    historyCount: number;
    usedKnowledgeBase: boolean;
    imageCount: number;
    responseTimeMs: number;
    userMessage: string;
    createdAt: string;
  }>;
}

/**
 * 获取 LLM 用量统计
 * @param days 统计最近多少天（默认 7 天）
 */
export async function getLlmUsageStats(
  days: number = 7,
): Promise<LlmUsageStats> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/chat/llm-usage?days=${days}`,
    {
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<LlmUsageStats>(response);
}

// ============================================
// 准确率评估 API
// ============================================

/**
 * 提交消息反馈（点赞/点踩）
 */
export async function submitFeedback(params: {
  sessionId: string;
  userMessage: string;
  assistantMessage: string;
  rating: 'positive' | 'negative';
  comment?: string;
  modelId?: string;
  usedKnowledgeBase?: boolean;
}): Promise<{ action: 'created' | 'updated' | 'removed'; rating?: string }> {
  const response = await apiFetch(`${API_ENDPOINTS.BASE_URL}/chat/feedback`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(params),
  });
  return handleResponse<{
    action: 'created' | 'updated' | 'removed';
    rating?: string;
  }>(response);
}

export interface EvaluationStats {
  humanEvaluation: {
    totalFeedbacks: number;
    positiveCount: number;
    negativeCount: number;
    satisfactionRate: number;
    recentFeedbacks: Array<{
      id: number;
      userId: string;
      sessionId: string;
      userMessage: string;
      assistantMessage: string;
      rating: 'positive' | 'negative';
      comment: string;
      modelId: string;
      usedKnowledgeBase: boolean;
      createdAt: string;
    }>;
  };
  autoEvaluation: {
    totalEvaluations: number;
    avgScore: number;
    recentEvaluations: Array<{
      id: number;
      userId: string;
      sessionId: string;
      userMessage: string;
      assistantMessage: string;
      score: number;
      reason: string;
      dimension: string;
      modelId: string;
      usedKnowledgeBase: boolean;
      responseTimeMs: number;
      createdAt: string;
    }>;
    /** 在线 judge 三维判分统计（judgeFaithful=null 的行不计入分母；judgedCount=0 表示还没有判分数据） */
    judge: {
      judgedCount: number;
      faithfulCount: number;
      relevantCount: number;
      faithfulnessRate: number;
      relevanceRate: number;
      /** 幻觉明细：faithful=false 的回答，摘出 judge 判定的编造原句 */
      unfaithfulDetails: Array<{
        id: number;
        question: string;
        claims: string[];
        judgeReason: string;
        createdAt: string;
        judgeModel: string;
      }>;
    };
  };
  dailyFeedback: Record<string, { positive: number; negative: number }>;
}

/**
 * 获取准确率评估统计
 */
export async function getEvaluationStats(
  days: number = 7,
): Promise<EvaluationStats> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/chat/evaluation-stats?days=${days}`,
    {
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<EvaluationStats>(response);
}

// ============================================
// 工具调用统计 API
// ============================================

export interface ToolUsageStats {
  totalCalls: number;
  successCalls: number;
  failedCalls: number;
  successRate: number;
  avgDurationMs: number;
  byTool: Record<
    string,
    {
      calls: number;
      successRate: number;
      avgDurationMs: number;
    }
  >;
  dailyStats: Record<
    string,
    {
      calls: number;
      successCalls: number;
    }
  >;
  recentRecords: Array<{
    id: number;
    userId: string;
    sessionId: string;
    toolName: string;
    success: boolean;
    durationMs: number;
    paramsSummary: string;
    errorMessage: string;
    modelId: string;
    createdAt: string;
  }>;
}

/**
 * 获取工具调用统计
 * @param days 统计最近多少天（默认 7 天）
 */
export async function getToolUsageStats(
  days: number = 7,
): Promise<ToolUsageStats> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/chat/tool-usage?days=${days}`,
    {
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<ToolUsageStats>(response);
}

/**
 * 响应工具调用确认请求
 */
export async function respondToConfirmation(
  confirmationId: string,
  confirmed: boolean,
): Promise<{ success: boolean; confirmationId: string }> {
  const response = await apiFetch(`${API_ENDPOINTS.BASE_URL}/chat/confirm`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({ confirmationId, confirmed }),
  });
  return handleResponse<{ success: boolean; confirmationId: string }>(response);
}

/**
 * 响应深度研究计划确认请求（方案第⑤项）
 *
 * 确认后研究图的续跑输出走原 /chat/prompt 的 SSE 连接（后端 runner 持有原始 res），
 * 本端点只 resolve 挂起并立即返回。
 * @returns success=false 表示无对应挂起（已超时取消/服务重启丢失），前端应关闭弹窗并提示
 */
export async function respondToResearchPlan(
  threadId: string,
  confirmed: boolean,
): Promise<{ success: boolean; threadId: string }> {
  const response = await apiFetch(
    `${API_ENDPOINTS.BASE_URL}/chat/research/resume`,
    {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ threadId, confirmed }),
    },
  );
  return handleResponse<{ success: boolean; threadId: string }>(response);
}

// ============================================
// 缓存与限流管理 API
// ============================================

export interface CacheConfig {
  maxEntries: number;
  maxItemSizeKB: number;
  defaultTTLMinutes: number;
  /**
   * 缓存总字节预算（MB）
   * 与 maxEntries 构成双约束：条数上限只约束「条数」，真实占用是条数 × 单条大小的乘积，
   * 只调条数无法给内存上硬顶（1000 条 × 50KB = 50MB，这个乘积在 UI 上完全看不出来）。
   */
  maxTotalSizeMB: number;
}

/**
 * 缓存统计（与后端 fundamentals/cache.ts 的 CacheStats 一一对应）
 */
export interface CacheStats {
  /** L1（内存）命中次数 */
  hits: number;
  /** L2（Redis）命中次数；Redis 未启用时恒为 0 */
  l2Hits: number;
  misses: number;
  /** 综合命中率 = (hits + l2Hits) / (hits + l2Hits + misses) */
  hitRate: number;
  size: number;
  maxSize: number;
  /**
   * 当前条目的加权体积（KB）= 各条目 JSON 字节数之和。
   * 不是进程真实驻留内存（RSS），真实占用通常还要再乘 1.5~3。
   */
  weightedSizeKB: number;
  /** 字节预算上限（KB） */
  maxTotalSizeKB: number;
  /** 当前条目的平均大小（KB） */
  avgEntrySizeKB: number;
  /** 当前条目大小的 95 分位（KB）；均值会被大量小结果拉低，掩盖少数巨型条目 */
  p95EntrySizeKB: number;
  /** 因超过单条大小上限而被拒绝写入的次数 */
  rejectedOversize: number;
  /** 因单条体积就撑爆整个字节预算而被拒绝写入的次数 */
  rejectedBudget: number;
  /** 累计淘汰条目数 */
  evictedTotal: number;
  /** 因条目数达到上限而淘汰的次数 */
  evictedBySize: number;
  /** 因字节预算超限而淘汰的次数 */
  evictedByBudget: number;
  /** 因 TTL 过期在读取时被回收的次数 */
  evictedByTTL: number;
  /** 因配置变更（容量/预算调小）而淘汰的次数 */
  evictedByConfig: number;
  /** 被单飞合并掉的并发回源次数，数值越高说明击穿压力越大 */
  coalescedRequests: number;
  /**
   * 单飞回源超时次数，非 0 说明 Embedding / 向量库出现过挂死。
   * 比 l2Errors 更早的劣化预警信号。
   */
  dedupeTimeouts: number;
  /** L2（Redis）读写异常次数 */
  l2Errors: number;
  /** L2 是否已就绪 */
  l2Enabled: boolean;
}

export interface RateLimiterConfig {
  fastPoolMax: number;
  streamingPoolMax: number;
  /** 等待 provider RPM 令牌的超时（毫秒） */
  tokenWaitTimeout: number;
  /** 等待并发槽位的排队超时（毫秒） */
  queueWaitTimeout: number;
}

export interface RateLimiterStatus {
  fastPool: { running: number; max: number; queueLength: number };
  streamingPool: { running: number; max: number; queueLength: number };
  tokenBuckets: Record<string, number>;
}

/** 获取缓存统计 */
export async function getCacheStats(): Promise<CacheStats> {
  const response = await apiFetch(API_ENDPOINTS.CACHE_STATS, {
    headers: getAuthHeaders(),
  });
  return handleResponse<CacheStats>(response);
}

/** 获取缓存配置 */
export async function getCacheConfig(): Promise<CacheConfig> {
  const response = await apiFetch(API_ENDPOINTS.CACHE_CONFIG, {
    headers: getAuthHeaders(),
  });
  return handleResponse<CacheConfig>(response);
}

/** 更新缓存配置 */
export async function updateCacheConfig(
  config: Partial<CacheConfig>,
): Promise<{ success: boolean; message: string }> {
  const response = await apiFetch(API_ENDPOINTS.CACHE_CONFIG, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(config),
  });
  return handleResponse<{ success: boolean; message: string }>(response);
}

// ============================================
// AI 写作补全 API（编辑器幽灵补全 / 续写 / 改写）
// ============================================

/** 补全模式 */
export type CompletionMode = 'autocomplete' | 'continue' | 'rewrite';

/**
 * 请求 AI 写作补全（SSE 流式）
 *
 * 复用 sse-parser 解析 SSE 帧，通过 onDelta 回调实时推送文本片段。
 *
 * @param payload.mode      补全模式
 * @param payload.context   光标前文本或选中文本
 * @param payload.instruction 改写指令（仅 rewrite）
 * @param onDelta           每收到一个文本片段的回调
 * @param signal            AbortSignal，用于取消
 */
export async function requestCompletionStream(
  payload: { mode: CompletionMode; context: string; instruction?: string },
  onDelta: (text: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const response = await apiFetch(`${API_BASE_URL}/ai/completion`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(payload),
    signal,
  });

  if (!response.ok) {
    throw new Error(`AI 补全请求失败 (HTTP ${response.status})`);
  }

  const stream = response.body!.pipeThrough(new TextDecoderStream());
  const reader = stream.getReader();
  let buffer = '';

  // 监听 abort 信号：主动 cancel reader 中断流读取
  // 仅靠 fetch signal 无法中断已开始的流式读取，必须手动 cancel
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort);

  // 超时保护：12 秒无数据视为连接 hang，自动中断
  // 后端心跳间隔 5 秒，正常情况每 5 秒内有数据；12 秒 = 2 个心跳周期 + 余量
  // 防止 SSE 流异常时 reader.read() 永远不返回，导致 finally 不执行、状态卡死
  const IDLE_TIMEOUT_MS = 12000;
  // read() 的返回类型是 ReadableStreamReadResult<string>，
  // 此前用条件类型推导写成了 never，导致 value 被推断为 never
  const readWithIdleTimeout = (): Promise<ReadableStreamReadResult<string>> => {
    let timeoutId: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(
        () => reject(new Error('AI 补全超时（30秒无响应）')),
        IDLE_TIMEOUT_MS,
      );
    });
    return Promise.race([
      reader.read().then((result) => {
        clearTimeout(timeoutId);
        return result;
      }),
      timeout,
    ]);
  };

  try {
    while (true) {
      // 保险：abort 后即使 reader.read() 没立即 reject 也主动跳出
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const { done, value } = await readWithIdleTimeout();
      if (done) break;

      buffer += value;
      const { events, remainingBuffer } = parseSSEFrames(buffer);
      buffer = remainingBuffer;

      for (const event of events) {
        if (event.eventType === 'content') {
          try {
            const text = JSON.parse(event.eventData);
            onDelta(text);
          } catch {
            onDelta(event.eventData);
          }
        } else if (event.eventType === 'error') {
          try {
            const data = JSON.parse(event.eventData);
            throw new Error(data.message || 'AI 补全出错');
          } catch (e) {
            if (e instanceof Error && e.message !== 'Unexpected') throw e;
            throw new Error('AI 补全出错');
          }
        }
        // done / heartbeat 事件忽略
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

/**
 * 请求 AI 补全（非流式，一次性返回完整结果）
 *
 * 用于自动补全场景：短文本、abort 100% 可靠、无流式 hang 风险
 *
 * @param payload.mode      补全模式
 * @param payload.context   光标前文本或选中文本
 * @param payload.instruction 改写指令（仅 rewrite）
 * @param signal            AbortSignal，用于取消
 * @returns 补全文本
 */
export async function requestCompletion(
  payload: { mode: CompletionMode; context: string; instruction?: string },
  signal?: AbortSignal,
): Promise<string> {
  const response = await apiFetch(`${API_BASE_URL}/ai/complete`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(payload),
    signal,
  });

  if (!response.ok) {
    throw new Error(`AI 补全请求失败 (HTTP ${response.status})`);
  }

  const data = await response.json();
  if (!data.success) {
    throw new Error(data.message || 'AI 补全失败');
  }
  return data.suggestion || '';
}

/** 清空缓存 */
export async function clearCache(): Promise<{
  success: boolean;
  message: string;
}> {
  const response = await apiFetch(API_ENDPOINTS.CACHE_CLEAR, {
    method: 'POST',
    headers: getAuthHeaders(),
  });
  return handleResponse<{ success: boolean; message: string }>(response);
}

/** 获取限流器状态 */
export async function getRateLimiterStatus(): Promise<RateLimiterStatus> {
  const response = await apiFetch(API_ENDPOINTS.RATE_LIMITER_STATUS, {
    headers: getAuthHeaders(),
  });
  return handleResponse<RateLimiterStatus>(response);
}

/** 获取限流器配置 */
export async function getRateLimiterConfig(): Promise<RateLimiterConfig> {
  const response = await apiFetch(API_ENDPOINTS.RATE_LIMITER_CONFIG, {
    headers: getAuthHeaders(),
  });
  return handleResponse<RateLimiterConfig>(response);
}

/** 更新限流器配置 */
export async function updateRateLimiterConfig(
  config: Partial<RateLimiterConfig>,
): Promise<{ success: boolean; message: string }> {
  const response = await apiFetch(API_ENDPOINTS.RATE_LIMITER_CONFIG, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(config),
  });
  return handleResponse<{ success: boolean; message: string }>(response);
}

// ============================================
// 知识库嵌入模型配置 API（本地 Ollama / 云端双模式）
// ============================================

/** 嵌入生效模式：本地 Ollama 或云端（运行时解析结果，不持久化） */
export type EmbeddingMode = 'ollama' | 'cloud';

/** 云端嵌入供应商（与后端 CloudEmbeddingProviderSchema 对应） */
export type CloudEmbeddingProvider = 'siliconflow' | 'custom';

/** 本地 Ollama 嵌入配置 */
export interface EmbeddingOllamaConfig {
  baseUrl: string;
  model: string;
}

/** 云端预设模型选项（下拉框使用） */
export interface EmbeddingModelOption {
  value: string;
  label: string;
}

/** 云端嵌入供应商预设（后端 /embedding/config 返回的 presets） */
export interface EmbeddingProviderPreset {
  label: string;
  baseUrl: string;
  defaultModel: string;
  description?: string;
  /** 云端批量嵌入的批大小（透传给 OpenAIEmbeddings） */
  batchSize: number;
  /** 预设可选模型列表（custom 为空数组，需手填） */
  models: EmbeddingModelOption[];
}

// ==================== MinerU PDF 解析配置（运行时可配） ====================

export type MineruTokenSource = 'runtime' | 'env' | 'none';

export interface MineruConfigResponse {
  success: boolean;
  /** 生效开关（前端设置优先，未设置时回退服务器 .env 的 MINERU_ENABLED） */
  enabled: boolean;
  /** 生效模型版本（如 pipeline / vlm） */
  modelVersion: string;
  /** Token 来源：前端设置（runtime）/ 服务器 .env（env）/ 均未配置（none） */
  source: MineruTokenSource;
  /** 是否已配置生效 Token（永不回传明文） */
  hasToken: boolean;
}

/**
 * 查询 MinerU 配置状态
 */
export async function getMineruConfig(): Promise<MineruConfigResponse> {
  const response = await apiFetch(API_ENDPOINTS.MINERU_CONFIG, {
    method: 'GET',
    headers: getAuthHeaders(),
  });
  return handleResponse<MineruConfigResponse>(response);
}

/**
 * 更新 MinerU 运行时配置（立即生效，持久化到 runtime-config.json，重启不丢）
 *
 * apiToken 语义：非空 → 保存新 Token；空串 → 清除（回退 .env）；undefined → 保持不变
 */
export async function updateMineruConfig(payload: {
  enabled?: boolean;
  apiToken?: string;
  modelVersion?: string;
}): Promise<MineruConfigResponse> {
  const response = await apiFetch(API_ENDPOINTS.MINERU_CONFIG, {
    method: 'PUT',
    headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return handleResponse<MineruConfigResponse>(response);
}

/** 当前嵌入配置快照（apiKey 只暴露 hasApiKey，后端不返回密文） */
export interface EmbeddingConfigResponse {
  success: boolean;
  config: {
    /** 本地总开关：开=本地优先+自动降级云端，关=只用云端 */
    localEnabled: boolean;
    /** 运行时生效模式（localEnabled=true 但本地不可用时为 cloud） */
    mode: EmbeddingMode;
    /** 本地降级原因（生效模式为 cloud 且 localEnabled=true 时有值） */
    fallbackReason: string | null;
    /** 当前生效的嵌入模型名 */
    activeModel: string;
    activeCollection: string;
    ollama: EmbeddingOllamaConfig;
    cloud: {
      provider: CloudEmbeddingProvider;
      baseUrl: string;
      model: string;
      hasApiKey: boolean;
    };
    /** 供应商预设（仅内置供应商有，custom 需手填） */
    presets: Partial<Record<CloudEmbeddingProvider, EmbeddingProviderPreset>>;
  };
}

/** 保存 / 验证嵌入配置的请求体（支持部分更新） */
export interface SaveEmbeddingConfigPayload {
  /** 本地总开关（持久化字段，替代旧的 mode） */
  localEnabled?: boolean;
  ollama?: { baseUrl?: string; model?: string };
  cloud?: {
    provider?: CloudEmbeddingProvider;
    baseUrl?: string;
    /** 明文 API Key，服务端加密后存储，任何响应中都不会返回 */
    apiKey?: string;
    model?: string;
  };
}

/** 试嵌入验证结果 */
export interface EmbeddingTestResult {
  success: boolean;
  ok: boolean;
  dimensions?: number;
  latencyMs?: number;
  error?: string;
}

/** 模式切换 / 配置保存结果（切换失败时 success=false 且保持原模式） */
export interface EmbeddingSwitchResult {
  success: boolean;
  message?: string;
  error?: string;
  config?: EmbeddingConfigResponse['config'];
}

/** 获取当前嵌入配置（模式 / Ollama / 云端 / 供应商预设） */
export async function getEmbeddingConfig(): Promise<EmbeddingConfigResponse> {
  const response = await apiFetch(API_ENDPOINTS.EMBEDDING_CONFIG, {
    method: 'GET',
    headers: getAuthHeaders(),
  });
  return handleResponse<EmbeddingConfigResponse>(response);
}

/**
 * 试嵌入验证：用给定配置真实生成一次向量，验证地址 / Key / 模型是否可用
 * mode 指定要验证的具体路径（ollama / cloud），不影响总开关语义
 * 不会保存任何配置；未提供的字段回退到后端已保存的配置
 */
export async function testEmbeddingConfig(payload: {
  mode: EmbeddingMode;
  ollama?: SaveEmbeddingConfigPayload['ollama'];
  cloud?: SaveEmbeddingConfigPayload['cloud'];
}): Promise<EmbeddingTestResult> {
  const response = await apiFetch(API_ENDPOINTS.EMBEDDING_TEST, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(payload),
  });
  return handleResponse<EmbeddingTestResult>(response);
}

/**
 * 保存嵌入配置（支持部分更新）
 * 后端先做试嵌入验证（localEnabled=false 只验证云端；=true 先本地，本地不可用再验证云端兜底），
 * 所有可能生效的路径都不可用时拒绝保存
 */
export async function saveEmbeddingConfig(
  payload: SaveEmbeddingConfigPayload,
): Promise<EmbeddingSwitchResult> {
  const response = await apiFetch(API_ENDPOINTS.EMBEDDING_CONFIG, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(payload),
  });
  return handleResponse<EmbeddingSwitchResult>(response);
}

/**
 * 切换本地嵌入总开关（前端开关专用）
 * 开=本地优先+自动降级云端；关=只用云端。后端验证后切换并重新解析生效模式
 */
export async function toggleLocalEmbedding(
  localEnabled: boolean,
): Promise<EmbeddingSwitchResult> {
  const response = await apiFetch(API_ENDPOINTS.EMBEDDING_SWITCH, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify({ localEnabled }),
  });
  return handleResponse<EmbeddingSwitchResult>(response);
}

/**
 * 全量重建失败原因分类（与后端 ReindexFailureReason 对齐）
 *
 * - source-unavailable：源文件丢失或解析为空。永久性失败，重试与排查 ChromaDB
 *   都无效，只能删除该文档后重新上传。
 * - service-error：向量库 / 嵌入服务类临时故障，可通过重试或服务恢复解决。
 */
export type ReindexFailureReason = 'source-unavailable' | 'service-error';

/** 全量重建中单条失败详情（与后端 ReindexFailureItem 对齐） */
export interface ReindexFailureItem {
  opId: number;
  versionId: number;
  documentTitle: string;
  error: string;
  /** 失败原因分类，决定提示文案；后端未返回时按服务类故障处理 */
  reason?: ReindexFailureReason;
}

/**
 * 全量重建进度快照（与后端 ReindexProgress 对齐）
 *
 * done / failed 均为终态计数，failed 仅在重试轮数用尽后才非 0，
 * 故 (done + failed) / total 可直接作为进度条百分比且不超过 100%。
 */
export interface ReindexProgress {
  /** 是否仍在后台执行 */
  running: boolean;
  /** 本次重建的文档版本总数 */
  total: number;
  /** 已成功完成数 */
  done: number;
  /** 最终失败数（轮数用尽后统计） */
  failed: number;
  /** 上一轮失败、本轮仍将重试的数量（仅用于文案） */
  retrying: number;
  /** 当前重试轮次 */
  round: number;
  /** 最大重试轮次 */
  maxRound: number;
  /** 目标集合名 */
  collection: string;
  /** 开始时间戳（ms） */
  startedAt: number;
  /** 结束时间戳（ms），未完成时为 undefined */
  finishedAt?: number;
  /** 最终失败条目详情 */
  errors: ReindexFailureItem[];
}

/**
 * 全量重建当前模式集合的向量索引（可选：把数据库文档同步到当前模式集合）
 *
 * 后端入队后立即在进程内后台异步执行，本请求不阻塞，返回初始进度快照；
 * 随后通过 getRebuildProgress() 轮询进度。
 */
export async function rebuildEmbeddingIndex(): Promise<{
  success: boolean;
  message?: string;
  enqueued?: number;
  progress?: ReindexProgress;
}> {
  const response = await apiFetch(API_ENDPOINTS.EMBEDDING_REBUILD, {
    method: 'POST',
    headers: getAuthHeaders(),
  });
  return handleResponse<{
    success: boolean;
    message?: string;
    enqueued?: number;
    progress?: ReindexProgress;
  }>(response);
}

/**
 * 查询全量重建进度（供前端轮询）
 * 从未触发过重建时 progress 为 null。
 */
export async function getRebuildProgress(): Promise<{
  success: boolean;
  progress: ReindexProgress | null;
}> {
  const response = await apiFetch(API_ENDPOINTS.EMBEDDING_REBUILD_STATUS, {
    method: 'GET',
    headers: getAuthHeaders(),
  });
  return handleResponse<{
    success: boolean;
    progress: ReindexProgress | null;
  }>(response);
}

// ==================== 应用版本更新检测 ====================

/**
 * 获取服务端最新版本信息（静态文件，随安装包一同发布）。
 *
 * - 404 / 网络失败 / JSON 解析失败一律返回 null：更新检测是「锦上添花」能力，
 *   任何异常都不能影响应用正常使用，由调用方按「无法检测」静默处理。
 * - version.json 由 nginx 直接吐出（no-cache 头），不走 NestJS，无认证。
 */
export async function fetchLatestVersion(): Promise<AppVersionInfo | null> {
  try {
    const response = await apiFetch(`${API_BASE_URL}/download/version.json`);
    if (!response.ok) return null;
    const data = (await response.json()) as AppVersionInfo;
    // 基本结构防呆：版本号或下载地址缺失视为无效文件
    if (!data || typeof data.version !== 'string' || !data.downloads) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

// ==================== KG 知识图谱（查询 + 人工提取触发） ====================

/** 聚合图节点（跨文档按 key 合并，与后端 GraphNode 对应） */
export interface KgGraphNode {
  /** 归一化实体键（normEntity 口径） */
  key: string;
  /** 展示名（首现原始表述） */
  label: string;
  /** 实体类型（person/team/product/model 等） */
  type: string;
  /** 别名并集（上限 8 个） */
  aliases: string[];
  /** 出现过的文档 id 列表 */
  docIds: number[];
  /** 跨文档出现次数（>=2 即 hub 节点） */
  docCount: number;
}

/** 聚合图边（无向关系对合并计数） */
export interface KgGraphEdge {
  source: string;
  target: string;
  relation: string;
  count: number;
}

/** GET /api/kg/graph 响应（全局聚合图） */
export interface KgGraphResponse {
  /** KG 在线链路开关（false 时数据仍可查，仅提示不生效） */
  enabled: boolean;
  /** 节点数超限被截断 */
  truncated: boolean;
  nodeCount: number;
  edgeCount: number;
  nodes: KgGraphNode[];
  edges: KgGraphEdge[];
}

/** 单文档子图节点（implicit = 仅出现在三元组端点、无实体行） */
export interface KgDocGraphNode {
  key: string;
  label: string;
  type: string;
  aliases: string[];
  implicit?: boolean;
}

/** GET /api/kg/graph/document/:documentId 响应（单文档子图，不聚合） */
export interface KgDocGraphResponse {
  enabled: boolean;
  documentId: number;
  nodes: KgDocGraphNode[];
  edges: { source: string; target: string; relation: string }[];
}

/** GET /api/kg/stats 响应（面板轻量统计） */
export interface KgStatsResponse {
  enabled: boolean;
  entities: {
    rows: number;
    distinctKeys: number;
    withEmbedding: number;
    documents: number;
  };
  triples: {
    rows: number;
    topRelations: { relation: string; count: number }[];
  };
  ops: {
    pending: number;
    processing: number;
    completed: number;
    failed: number;
  };
  index: {
    ready: boolean;
    builtAt: number | null;
  };
}

/** 拉取全局聚合图谱（limit 为节点数上限，超限按 hub 优先截断） */
export async function getKgGraph(
  limit: number = 300,
): Promise<KgGraphResponse> {
  const response = await apiFetch(`${API_ENDPOINTS.KG_GRAPH}?limit=${limit}`, {
    headers: getAuthHeaders(),
  });
  return handleResponse<KgGraphResponse>(response);
}

/** 拉取单文档子图（不聚合，一实体行一节点、一三元组行一边） */
export async function getKgDocumentGraph(
  documentId: number,
): Promise<KgDocGraphResponse> {
  const response = await apiFetch(
    `${API_ENDPOINTS.KG_GRAPH}/document/${documentId}`,
    { headers: getAuthHeaders() },
  );
  return handleResponse<KgDocGraphResponse>(response);
}

/** 拉取 KG 统计（实体/三元组规模、嵌入覆盖率、top 关系、队列状态、索引快照） */
export async function getKgStats(): Promise<KgStatsResponse> {
  const response = await apiFetch(API_ENDPOINTS.KG_STATS, {
    headers: getAuthHeaders(),
  });
  return handleResponse<KgStatsResponse>(response);
}

/**
 * POST /api/kg/extract/* 受理结果（与后端 KgTriggerResult 对应）
 *
 * 抽取已从 @Interval 自动调度改为人工触发，且请求立即返回（HTTP 202）：
 * 单篇抽取上限 180s，同步等待必然撞上代理超时，进度需轮询 getKgStats() 的 ops 计数。
 */
export interface KgTriggerResponse {
  /** 是否受理本次触发；false 时 reason 可直接展示给用户 */
  accepted: boolean;
  /** 未受理原因 / 补充说明（中文） */
  reason?: string;
  /** 本次入队（含把历史失败项重置为待抽）的操作数 */
  enqueued: number;
  /** 触发后后台是否有抽取任务在跑：true 时前端应开始轮询进度 */
  running: boolean;
}

/** 全量提取：把所有「当前生效版本尚未成功抽取」的文档入队并后台执行 */
export async function triggerKgExtractAll(): Promise<KgTriggerResponse> {
  const response = await apiFetch(API_ENDPOINTS.KG_EXTRACT_ALL, {
    method: 'POST',
    headers: getAuthHeaders(),
  });
  return handleResponse<KgTriggerResponse>(response);
}

/** 单篇提取：按该文档当前生效版本入队一条抽取操作并后台执行 */
export async function triggerKgExtractDocument(
  documentId: number,
): Promise<KgTriggerResponse> {
  const response = await apiFetch(
    `${API_ENDPOINTS.KG_EXTRACT_DOCUMENT}/${documentId}`,
    {
      method: 'POST',
      headers: getAuthHeaders(),
    },
  );
  return handleResponse<KgTriggerResponse>(response);
}

// ==================== 磁盘空间 AI 洞察（桌面端磁盘分析窗口） ====================

/**
 * POST /api/disk/interpret：单块解释
 * 传入文件/目录元数据，返回"这是什么/能否删/风险等级"的结构化说明（后端带缓存）。
 */
export async function interpretDiskItem(
  req: DiskInterpretRequest,
): Promise<DiskInterpretResult> {
  const response = await apiFetch(API_ENDPOINTS.DISK_INTERPRET, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(req),
  });
  return handleResponse<DiskInterpretResult>(response);
}

/**
 * POST /api/disk/report：整体分析报告
 * 传入根层 top 项，返回 markdown 报告 + 结构化清理建议。
 */
export async function analyzeDiskReport(
  req: DiskReportRequest,
): Promise<DiskReportResult> {
  const response = await apiFetch(API_ENDPOINTS.DISK_REPORT, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(req),
  });
  return handleResponse<DiskReportResult>(response);
}

/**
 * POST /api/disk/followup：详情面板追问
 * 带当前节点上下文与面板内对话历史的多轮自由问答。
 */
export async function askDiskFollowup(
  req: DiskFollowupRequest,
): Promise<{ answer: string }> {
  const response = await apiFetch(API_ENDPOINTS.DISK_FOLLOWUP, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(req),
  });
  return handleResponse<{ answer: string }>(response);
}

/**
 * POST /api/disk/chat：目录对话（SSE）
 *
 * 返回原始 Response，由 useDiskChat 逐帧解析：
 * disk_activity / disk_tool_call / disk_final / disk_error。
 * 传 signal 便于切换节点或关闭面板时中断长连接。
 */
export async function startDiskChat(
  req: DiskChatRequest,
  signal?: AbortSignal,
): Promise<Response> {
  return apiFetch(API_ENDPOINTS.DISK_CHAT, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(req),
    signal,
  });
}

/**
 * POST /api/disk/tool-result：回传客户端工具执行结果，唤醒后端挂起的对话。
 * 幂等：等待盒已消费/已超时返回 accepted=false，不重复执行副作用。
 */
export async function submitDiskToolResult(
  req: DiskToolResultPayload,
): Promise<{ accepted: boolean; reason?: string }> {
  const response = await apiFetch(API_ENDPOINTS.DISK_TOOL_RESULT, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(req),
  });
  return handleResponse<{ accepted: boolean; reason?: string }>(response);
}

/**
 * POST /api/disk/delivery-tasks：提交扫描摘要，创建报告交付任务（202）。
 *
 * 后端异步生成报告 + PDF 并发送到飞书/邮箱；客户端只需轮询任务状态，
 * 关闭分析窗口也不影响任务完成。clientTaskId 幂等。
 */
export async function createDiskDeliveryTask(
  digest: DiskDigest,
): Promise<DiskReportTaskView> {
  const response = await apiFetch(API_ENDPOINTS.DISK_DELIVERY_TASKS, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: JSON.stringify(digest),
  });
  return handleResponse<DiskReportTaskView>(response);
}

/** GET /api/disk/delivery-tasks/:id：轮询任务状态 */
export async function getDiskDeliveryTask(
  id: string,
): Promise<DiskReportTaskView> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DISK_DELIVERY_TASKS}/${encodeURIComponent(id)}`,
    { headers: getAuthHeaders() },
  );
  return handleResponse<DiskReportTaskView>(response);
}

/** POST /api/disk/delivery-tasks/:id/retry：手动重试失败/待补充收件人的任务 */
export async function retryDiskDeliveryTask(
  id: string,
): Promise<DiskReportTaskView> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DISK_DELIVERY_TASKS}/${encodeURIComponent(id)}/retry`,
    { method: 'POST', headers: getAuthHeaders() },
  );
  return handleResponse<DiskReportTaskView>(response);
}

/** POST /api/disk/delivery-tasks/:id/recipients：补充收件人后继续发送 */
export async function updateDiskDeliveryRecipients(
  id: string,
  input: DiskRecipientInput,
): Promise<DiskReportTaskView> {
  const response = await apiFetch(
    `${API_ENDPOINTS.DISK_DELIVERY_TASKS}/${encodeURIComponent(id)}/recipients`,
    {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(input),
    },
  );
  return handleResponse<DiskReportTaskView>(response);
}

/**
 * POST /quantum/command：AI 量子指令解析
 *
 * 自然语言指令 + 当前线路快照 → 后端 LLM 结构化输出（zod 校验）→
 * 画布操作序列 + 物理解读文案。isQuantumCommand=false 时调用方应回落普通聊天链路。
 */
export async function callQuantumCommand(
  message: string,
  gates: GateInstance[],
): Promise<QuantumCommandResultDto> {
  const response = await apiFetch(`${API_BASE_URL}/quantum/command`, {
    method: 'POST',
    headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, gates }),
    signal: AbortSignal.timeout(30_000),
  });
  return handleResponse<QuantumCommandResultDto>(response);
}
