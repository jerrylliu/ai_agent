/** 磁盘分析入口卡片事件（与 lib/sse-parser 的 disk_action_card 事件同源） */
import type { DiskActionCardEvent } from '@/lib/sse-parser';

export interface Session {
  id: number;
  sessionId: string;
  title: string;
  userId: string;
  isPinned: boolean;
  createdAt: string;
  updatedAt: string;
}


export interface MessageAttachment {
  /** 文件 key（用于拼接下载/预览 URL，与后端 fc://document/{key} 对应） */
  key: string;
  filename: string;
  format: string;
  sizeBytes: number;
  /** 后端相对路径，前端拼接 baseUrl 使用 */
  downloadUrl: string;
  previewUrl: string;
  /** 过期时间戳（毫秒） */
  expiresAt: number;
  /** 用户收藏标记。收藏的文档不参与自动清理 */
  favorited?: boolean;
}

/**
 * 文档生成失败记录：generate_document 延迟落盘失败时后端经
 * document_failed SSE 事件推送，随消息持久化以便回看
 */
export interface DocumentFailure {
  filename: string;
  format: string;
  /** 失败原因（面向用户的简短描述） */
  reason: string;
}

/**
 * 工作流进度卡片：由后端 workflow_* SSE 事件流实时归并而成
 * 生成过程中在输入气泡展示实时进度（useChat.workflowStatus），
 * 完成后随助手消息持久化（Message.workflowCards），可回看
 */
export interface WorkflowProgress {
  workflowId: string;
  name: string;
  totalSteps: number;
  steps: Array<{
    stepId: string;
    stepIndex: number;
    description?: string;
    tool?: string;
    status: "running" | "success" | "failed" | "skipped";
    durationMs?: number;
    error?: string;
  }>;
  status: "running" | "completed" | "failed" | "partial";
  totalDurationMs?: number;
}

/**
 * 交付回执（delivery_receipt SSE 事件）
 *
 * 独立于回答正文：输出自检重写正文时，回执卡片仍然保留，
 * 用户不会出现"邮件已发但回答里只字未提"的感知断层。
 */
export interface DeliveryReceipt {
  dedupeKey: string;
  success: boolean;
  channel: string;
  delivered: number;
  errors?: string[];
  /** 拒发时的缺失附件清单（后端 delivery-executor 未解析成功的引用） */
  missingAttachments?: Array<{ filename: string; url: string }>;
  refIds?: string[];
  idempotentHit?: boolean;
  sentAt: number;
}

export interface Message {
  id: string;
  content: string;
  images?: string[];
  role: 'user' | 'assistant';
  timestamp: Date;
  fromKnowledgeBase?: boolean;
  contextCount?: number;
  /** AI 消息携带的文件附件（generate_document 等工具产物） */
  attachments?: MessageAttachment[];
  /** AI 消息生成失败的文档（document_failed SSE 事件归集） */
  documentFailures?: DocumentFailure[];
  /**
   * AI 消息携带的磁盘分析入口卡片（disk_action_card SSE 事件归集）
   * 随助手消息持久化（刷新会话/轮询重建消息后仍可回看）；
   * 点击才打开磁盘分析窗口，不会自动扫描或删除文件
   */
  diskActions?: DiskActionCardEvent[];
  /**
   * 用户消息携带的文档卡片（聊天里上传文档时附加）
   * UI 渲染时把它们展示成卡片，不在 message.content 里堆全文
   */
  documentCards?: MessageDocumentCard[];
  /** AI 消息携带的工作流进度卡片（execute_workflow 执行摘要，完成后可回看） */
  workflowCards?: WorkflowProgress[];
  /** AI 消息携带的交付回执（delivery_receipt SSE 事件归集，不依赖回答正文） */
  deliveryReceipts?: DeliveryReceipt[];
  /** AI 消息携带的引用来源（可验证生成：答案中（【文档 X】）标注的解析结果） */
  citations?: CitationItem[];
  /**
   * 消息状态（仅前端内存态，不随历史持久化）：
   *   error=本轮请求异常结束，气泡上提供「重试」入口；aborted=用户主动停止
   */
  status?: 'loading' | 'error' | 'aborted';
  /**
   * AI 输出自检状态（方案 C：草稿态显示）：
   *   draft=流式草稿（半透明+"校验中"）；passed=自检通过（✓ 徽章）；
   *   revised=自检不通过已自动重写；warning=重写后仍未通过（仅供参考）。
   * 流结束仍是 draft 说明审核流程未执行（开关关闭等），由 useChat 清除
   */
  reviewStatus?: 'draft' | 'passed' | 'revised' | 'warning';
  /**
   * @deprecated 请使用 documentCards
   * 历史字段：单一文档的 contentJson，保留兼容
   */
  documentContentJson?: unknown;
  /** @deprecated 请使用 documentCards */
  documentFileName?: string;
}

/**
 * 已验证原文片段坐标（服务端 citation-align 产出，句子级引用定位的契约）：
 * quote 是服务端从 chunk 原文切片产出的子串（不是模型复述），start/end 是它
 * 在 CitationItem.content 中的字符偏移；occurrence 与正文中该引用第几次出现
 * 的角标序号对应，点击角标时把对应 span 作为坐标传给编辑器。
 */
export interface CitationSpan {
  /** 该引用在回答中第几次出现（1 起，跳过代码围栏，与角标序号同源） */
  occurrence: number;
  /** 已验证原文片段（content 的子串） */
  quote: string;
  /** quote 在 content 中的起始字符偏移（闭） */
  start: number;
  /** quote 在 content 中的结束字符偏移（开） */
  end: number;
  /**
   * content 所在编辑器块的稳定 ID（plan 5.3 blockId 持久化，可选）：
   * 主路径（quote 反查成功）时服务端写入。编辑器定位优先按此找块
   * （编辑不漂移），缺失（旧消息/兜底路径/存量文档）走内容搜索兜底。
   */
  nodeId?: string;
}

/**
 * 单条引用来源（可验证生成）
 * 服务端从 AI 回答中的（【文档 X】）标注解析得出，随 SSE citations 事件推送，
 * 并随消息持久化，历史加载后"参考来源"卡片可恢复
 */
export interface CitationItem {
  /** 与上下文中的【文档 N】编号一致（1 起），正文角标显示用 */
  ref: number;
  /** 来源文档唯一 id */
  documentId: string;
  /** 来源文档展示标题 */
  title: string;
  /** 来源内容片段预览（约 120 字符） */
  snippet: string;
  /**
   * 来源 chunk 全文（未截断）。可选：新消息由服务端 citations 事件携带
   * （角标悬停全文预览 + 编辑器 chunk 级完整范围高亮依赖此字段）；
   * 历史消息（字段引入前落库）与研究 Agent 来源无此字段，退化为 snippet。
   */
  content?: string;
  /** chunk 在文档中的序号（引用坐标，透传自向量库 chunk_index） */
  chunkIndex?: number;
  /** 来源 chunk 所属文档版本标识（坐标与版本绑定） */
  versionId?: string;
  /**
   * 各次角标出现的已验证原文片段。可选：新消息由服务端产出；
   * 旧消息起没有该字段，前端按 occurrence 查不到时用客户端句子提示兜底。
   */
  spans?: CitationSpan[];
  /**
   * 该引用是否可跳转定位（引用契约 v3 降级契约）。服务端显式判定：
   * false = 引用校验失败（模型改写/引错号），点击不跳编辑器（仅悬停看来源卡片）
   * ——宁可不定位，不给错定位。
   * 可选：旧消息（字段引入前落库）无此值，按"有 spans/hint 则可跳转"处理。
   */
  locatable?: boolean;
  /**
   * 同一 ref 内逐个角标校验失败、无法精确定位的出现序号（1 起）。
   * 引用协议 v3 逐次校验时，某个 occurrence 的摘录未通过原文校验只降级该
   * 角标（琥珀色、点击不跳转），其余已校验角标继续按各自 span 定位。
   * 缺省表示该引用所有角标均可定位（旧消息无此字段）。
   */
  unlocatableOccurrences?: number[];
  /**
   * 引用类型（plan 4.5 图片引用定位）：'image' = 图片引用——编辑器按
   * imageIndex 节点属性定位图片节点（anchorSectionText 文本降级）；
   * 缺省为文本文档引用（span 坐标定位）。两类共用 locatable 降级语义。
   */
  kind?: 'doc' | 'image';
  /** 图片在文档内的序号（编辑器 image 节点 imageIndex 属性查找主键，0 基） */
  imageIndex?: number;
  /** 图片上方最近的标题/段落文本（节点查找失败的文本降级锚点，≤100 字） */
  anchorSectionText?: string;
}

/**
 * 消息中附加的文档卡片
 * 用户上传文档发送后，文档以卡片形式展示在用户气泡里
 */
export interface MessageDocumentCard {
  /** 唯一 ID */
  id: string;
  /** 文件名 */
  fileName: string;
  /** 文件大小（字节） */
  sizeBytes: number;
  /** 提取后的字符数（截断后） */
  charCount: number;
  /** 是否被截断 */
  truncated: boolean;
  /** 文档原始总字符数（截断前） */
  totalChars?: number;
  /** 发送时生效的解析上限（0=不限制）；历史旧消息无此字段，显示兜底文案 */
  limit?: number;
  /** 文件下载 URL */
  fileUrl: string;
  /** Tiptap JSONContent，用于"在编辑器中打开" */
  contentJson: unknown;
  /** 后端文档记录 ID（有值时编辑器走版本管理逻辑） */
  documentId?: number;
  /** 来源格式标记：'xlsx' 时编辑器把 sheet 文本转为网格表格 */
  sourceFormat?: string;
}

export interface HistoryItem {
  id: string;
  query: string;
  timestamp: Date;
}
