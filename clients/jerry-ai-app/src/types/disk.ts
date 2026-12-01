/**
 * 磁盘空间分析模块类型定义
 *
 * 数据链路：Rust disk_scanner 扁平索引 → get_children 懒加载子项 →
 * 前端 Treemap 渲染。frn 约定：卷根目录恒为 5（NTFS 规范）。
 */

/** Rust get_children 返回的单个节点（目录或文件） */
export interface DiskNode {
  /** MFT 记录号 / 树节点 key */
  frn: number;
  /** 文件或目录名 */
  name: string;
  /** 聚合大小（字节）：目录 = 子树全部文件之和 */
  size: number;
  isDir: boolean;
  /** true = 兼容模式下该目录无法读取（权限不足），大小可能偏小 */
  accessError: boolean;
}

/** 扫描阶段 */
export type DiskScanPhase = "idle" | "scanning" | "ready" | "error";

/** 扫描模式（elevated = 深度扫描：提权子进程执行，系统保护目录可统计） */
export type DiskScanMode = "native" | "fs" | "elevated";

/** get_scan_status / 进度事件公共字段 */
export interface DiskScanStatus {
  phase: DiskScanPhase;
  mode: DiskScanMode;
  /** 扫描目标显示名（如 "C:"） */
  volume: string;
  /** 已处理条目数 */
  scanned: number;
  /** 预估总条目数（fs 模式下 = scanned） */
  total: number;
  /** 失败原因（phase=error 时） */
  error: string | null;
}

/** disk-scan-progress 事件 payload */
export interface DiskScanProgressEvent {
  scanned: number;
  total: number;
  /** 扫描降级 / 部分目录不可读的原因（扫描正常时为 null） */
  degraded?: boolean;
  /** 降级原因（degraded 时） */
  message?: string;
}

/** disk-scan-done 事件 payload */
export interface DiskScanDoneEvent {
  mode: DiskScanMode;
  volume: string;
  totalFiles: number;
  totalDirs: number;
  /** 无权限读取的目录数（这些目录的占用无法统计，造成合计小于已用空间） */
  inaccessibleDirs?: number;
  /** 当前进程是否以管理员身份运行 */
  isElevated?: boolean;
  /** 扫描降级原因（正常为 null） */
  degradedReason: string | null;
}

/** disk-scan-error 事件 payload */
export interface DiskScanErrorEvent {
  message: string;
  cancelled: boolean;
}

/** 面包屑层级（下钻路径栈） */
export interface DiskCrumb {
  frn: number;
  name: string;
}

// ==================== AI 解释相关 ====================

/** 单块 AI 解释请求 payload（前端拼装文件元数据） */
export interface DiskInterpretRequest {
  /** 完整路径（如 C:/Users/xxx/AppData） */
  path: string;
  name: string;
  sizeBytes: number;
  isDir: boolean;
  /** 目录时附带直接子项名列表（帮助 AI 判断用途） */
  childNames?: string[];
  /**
   * 目录内容类型（客户端确定性分类结果）。
   * 名称是用户起的，不能当证据；有内容类型时后端以它为准。
   */
  contentType?: DiskContentType;
  /** 内容类型的判定依据（来自目录内容统计，最多 3 条） */
  contentBasis?: string[];
  /** 扫描会话令牌：后端缓存边界，每次扫描不同 */
  scanToken: string;
}

/** 单块 AI 解释结果（zod 结构化输出） */
export interface DiskInterpretResult {
  /** 这是什么（一句话） */
  summary: string;
  /** 详细说明（由谁创建/存放什么内容） */
  purpose: string;
  /** 风险等级：safe=可放心不动 / caution=可清理但需确认 / danger=请勿删除 */
  riskLevel: "safe" | "caution" | "danger";
  /** 处理建议（含清理收益说明） */
  advice: string;
}

/** 整体分析报告请求 payload */
export interface DiskReportRequest {
  /** 扫描目标（如 "C:"） */
  volume: string;
  /** 扫描会话令牌：后端缓存边界，每次扫描不同 */
  scanToken: string;
  /** 根层子项 top 列表（按大小降序，前端截断） */
  topItems: Array<{
    name: string;
    sizeBytes: number;
    isDir: boolean;
    path: string;
    /** 目录内容类型（客户端确定性分类）；文件不传 */
    contentType?: DiskContentType;
    /** 内容类型的判定依据（最多 3 条） */
    contentBasis?: string[];
  }>;
}

/** 整体分析报告结果 */
export interface DiskReportResult {
  /** 报告 markdown 文本 */
  report: string;
  /** 值得清理的项（结构化，供前端高亮） */
  cleanupSuggestions: Array<{
    name: string;
    path: string;
    sizeBytes: number;
    reason: string;
    riskLevel: "safe" | "caution" | "danger";
  }>;
}

/** 追问请求 payload */
export interface DiskFollowupRequest {
  /** 上下文：当前查看的文件元数据 */
  context: DiskInterpretRequest;
  /** 本面板已有的对话历史（追问多轮用） */
  history: Array<{ role: "user" | "assistant"; content: string }>;
  /** 用户追问 */
  question: string;
}

// ==================== 目录对话（客户端工具） ====================

/**
 * 对话上下文：当前查看的节点。
 *
 * frn 是模型调用客户端工具时的唯一定位依据——模型无法构造任意路径，
 * 只能在这个索引里点选节点，从根上限制越权读取。
 */
export interface DiskChatContext {
  /** 卷标识（如 "C:"） */
  volume: string;
  /**
   * 扫描会话令牌：每次扫描都是新值。
   * frn 只在一次扫描内有效，后端缓存必须用它做边界，否则重扫后同号 frn 会命中旧结论。
   */
  scanToken: string;
  /** 当前节点标识 */
  frn: number;
  /** 完整路径（仅用于提示模型所处位置） */
  path: string;
  name: string;
  sizeBytes: number;
  isDir: boolean;
  /** 面包屑名称栈（首项为盘符根） */
  breadcrumb: string[];
}

/** 目录对话请求（SSE 接口入参） */
export interface DiskChatRequest {
  /** 客户端生成的 uuid，回传工具结果时用于校验归属 */
  sessionId: string;
  /** 客户端实例标识（持久化）：frn 只在本机唯一，后端据此隔离缓存 */
  clientId: string;
  context: DiskChatContext;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  question: string;
}

/** AI 识别出的软件/游戏身份 */
export interface DiskIdentity {
  /** 识别出的名称；证据不足或内容类型不是软件/游戏时为 null（禁止编造） */
  title: string | null;
  publisher: string | null;
  platform: "Steam" | "Epic" | "Xbox" | "Standalone" | "Unknown" | null;
  /**
   * 内容类型：优先采用客户端确定性分类结果；模型只能在证据充分时上调
   * （如 software → game），不能把媒体目录说成游戏。
   */
  contentType: DiskContentType;
  confidence: "high" | "medium" | "low";
  /** 判定依据（来自工具返回的事实，非模型臆测） */
  evidence: string[];
}

/** disk_tool_call 事件：需要在客户端（Rust）执行的调用 */
export interface DiskToolCallEvent {
  toolCallId: string;
  name: string;
  args: Record<string, unknown>;
}

/** disk_final 事件载荷 */
export interface DiskFinalEvent {
  answer: string;
  identity: DiskIdentity | null;
  evidence: string[];
}

/** 客户端回传给后端的工具执行结果 */
export interface DiskToolResultPayload {
  sessionId: string;
  toolCallId: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

// ==================== 客户端工具返回值（Rust 命令） ====================

/** disk_list_dir 的单个子项（保留 frn，模型才能继续下钻） */
export interface DiskToolDirEntry {
  frn: number;
  name: string;
  /** 磁盘占用（字节） */
  sizeBytes: number;
  isDir: boolean;
}

/** disk_list_dir 返回值 */
export interface DiskToolDirList {
  entries: DiskToolDirEntry[];
  /** 截断前的完整条目数 */
  total: number;
  truncated: boolean;
}

/** disk_find_signatures 的命中项 */
export interface DiskSignatureHit {
  /** 特征类型：steam_appmanifest / steam_sdk / unity_player / unreal_pak ... */
  kind: string;
  fileName: string;
}

/** disk_find_signatures 返回值 */
export interface DiskSignatureScanResult {
  hits: DiskSignatureHit[];
  /** 推断出的引擎（unity / unreal），无法判断时为 null */
  engine: string | null;
  /** 实际检查过的条目数 */
  scanned: number;
  truncated: boolean;
}

/** disk_read_version 返回值（缺失字段为 null，不做推测） */
export interface DiskFileVersionInfo {
  fileName: string;
  productName: string | null;
  fileDescription: string | null;
  companyName: string | null;
  fileVersion: string | null;
}

/**
 * 内容类型：由客户端确定性分类器基于内容事实（扩展名分布/可执行文件/引擎结构）
 * 得出，不依赖文件夹名。后端后续只允许模型在这个事实之上命名。
 */
export type DiskContentType =
  | "game"
  | "software"
  | "media"
  | "documents"
  | "mixed"
  | "empty";

/** 扩展名统计项 */
export interface DiskProfileExtension {
  ext: string;
  count: number;
  bytes: number;
}

/** 可执行文件条目（带 frn，模型可继续调用 disk_read_version） */
export interface DiskProfileExe {
  frn: number;
  name: string;
  sizeBytes: number;
}

/** 按内容类别的体积汇总（字节） */
export interface DiskProfileCategories {
  video: number;
  audio: number;
  image: number;
  archive: number;
  executable: number;
  library: number;
  code: number;
  document: number;
  config: number;
  other: number;
}

/** disk_profile_dir 返回值：目录内容指纹 + 确定性分类 */
export interface DiskDirProfile {
  frn: number;
  name: string;
  totalBytes: number;
  fileCount: number;
  dirCount: number;
  /** 是否因预算上限采样（结论仍是基于真实内容的统计） */
  sampled: boolean;
  scannedEntries: number;
  contentType: DiskContentType;
  confidence: "high" | "medium" | "low";
  /** 判定依据（可直接展示给用户） */
  basis: string[];
  topExtensions: DiskProfileExtension[];
  categoryBytes: DiskProfileCategories;
  executables: DiskProfileExe[];
  exeCount: number;
  libraryCount: number;
  markers: string[];
  mediaRatio: number;
}

// ==================== 报告交付任务（扫描 → 报告 → 飞书/邮箱） ====================

/** 报告发送通道 */
export type DiskReportChannel = "feishu" | "email";

/** 发送诉求（来自主聊天用户原话的确定性解析） */
export interface DiskDeliveryIntent {
  channels: DiskReportChannel[];
  explicitEmails?: string[];
  explicitFeishuIds?: string[];
}

/**
 * 客户端上报给后端的扫描摘要
 *
 * 后端读不到客户端磁盘，报告只能基于这份真实扫描结果生成；
 * scanToken 同时作为后端报告缓存的边界。
 */
export interface DiskDigest {
  /** 幂等键：同一次扫描重复提交只建一个任务 */
  clientTaskId: string;
  volume: string;
  scanToken: string;
  scannedAt: string;
  scan: {
    mode: string;
    totalFiles: number;
    totalDirs: number;
    inaccessibleDirs?: number;
    isElevated?: boolean;
    degradedReason?: string | null;
  };
  /**
   * 根层子项大小之和：即本次扫描统计到的总占用，
   * 不是磁盘已用空间的近似值（inaccessible 目录统计不到）
   */
  rootTotalBytes: number;
  topItems: Array<{
    name: string;
    path: string;
    sizeBytes: number;
    isDir: boolean;
    contentType?: DiskContentType;
    contentBasis?: string[];
  }>;
  delivery: DiskDeliveryIntent;
}

/** 交付任务状态（与后端状态机一致） */
export type DiskReportTaskStatus =
  | "queued"
  | "pending_recipient"
  | "generating_report"
  | "generating_pdf"
  | "sending"
  | "succeeded"
  | "failed_retryable"
  | "failed_permanent"
  | "cancelled";

/** 补充收件人请求（与后端 updateRecipientsSchema 对应） */
export interface DiskRecipientInput {
  emails?: string[];
  feishuIds?: string[];
}

/** 后端返回的任务视图 */
export interface DiskReportTaskView {
  id: string;
  clientTaskId: string;
  status: DiskReportTaskStatus;
  volume: string;
  channels: DiskReportChannel[];
  attempts: number;
  lastError: string | null;
  documentKey: string | null;
  /** 后端相对路径，前端拼接 baseUrl */
  downloadUrl: string | null;
  sentAt: string | null;
  createdAt: string;
  updatedAt: string;
}
