/**
 * SSE 流式输出工具函数
 *
 * 将元数据和正文通过标准 SSE event/data 帧分离传输，
 * 避免旧方案中用文本标记（如 [RAG_METADATA:...]）混在正文里导致的解析脆弱问题。
 *
 * SSE 帧格式：
 *   event: <事件类型>\n
 *   data: <JSON 数据>\n
 *   \n
 *
 * 事件类型：
 *   - metadata:       RAG 元数据（usedKnowledgeBase, contextCount 等）
 *   - session_action: 会话操作指令
 *   - tool_status:    工具调用进度
 *   - heartbeat:      保活心跳
 *   - content:        AI 回复文本（JSON.stringify 编码）
 *   - citations:      RAG 引用列表（流式回答结束后、res.end() 前一次性发送）
 */

import type { Response } from 'express';
import { z } from 'zod';
import { CitationsEventSchema } from './citations.js';
import { logger } from './logger.js';
import { TaskPlanSchema } from './task-graph/schema.js';
import type { TaskPlan } from './task-graph/schema.js';

// 工具名称到中文标签的映射
const TOOL_LABELS: Record<string, string> = {
  thinking: '思考中',
  search_knowledge_base: '搜索知识库',
  search_web: '搜索网页',
  get_weather: '查询天气',
  calculate: '计算',
  manage_session: '管理会话',
  create_plan: '创建计划',
  update_plan_step: '更新计划',
  get_plan: '查看计划',
  crawl_webpage: '抓取网页',
  create_document: '创建文档',
  update_document: '更新文档',
  summarize_document: '生成摘要',
  compare_documents: '对比文档',
  generate_chart: '生成图表',
  generate_image: '生成图片',
  create_mindmap: '生成思维导图',
  execute_workflow: '执行工作流',
  send_notification: '发送通知',
  query_database: '查询数据库',
  mcp_proxy: '调用MCP工具',
};

/**
 * 向客户端发送工具调用进度事件
 */
export function sendToolStatus(
  res: Response | undefined,
  toolName: string,
  status: 'calling' | 'executing' | 'done',
  extra?: Record<string, any>,
) {
  if (!res || res.writableEnded) return;
  const label = TOOL_LABELS[toolName] || toolName;
  const data = JSON.stringify({ toolName, label, status, ...extra });
  res.write(`event: tool_status\ndata: ${data}\n\n`);
}

/**
 * 定期发送 SSE 心跳，防止长时间无数据导致连接断开
 */
export function startHeartbeat(
  res: Response | undefined,
  intervalMs: number = 5000,
): NodeJS.Timeout | null {
  if (!res) return null;
  return setInterval(() => {
    if (!res.writableEnded) {
      res.write(`event: heartbeat\ndata: {}\n\n`);
    }
  }, intervalMs);
}

export function stopHeartbeat(timer: NodeJS.Timeout | null) {
  if (timer) clearInterval(timer);
}

/**
 * 发送 metadata 事件
 */
export function sendMetadata(
  res: Response | undefined,
  metadata: Record<string, any>,
) {
  if (!res || res.writableEnded) return;
  res.write(`event: metadata\ndata: ${JSON.stringify(metadata)}\n\n`);
}

/**
 * 发送 agent_status 事件（Supervisor 编排可见性，方案第④项）
 *
 * 前端不认识此事件时按未知事件忽略，不影响现有 6 种事件契约（扩展而非破坏）。
 * 载荷经 zod safeParse 校验，失败只记日志并跳过写入（同 sendCitations 的
 * fail-open 契约：绝不让校验失败阻断 SSE 关闭）。
 */
export const AgentStatusEventSchema = z.object({
  /** 编排阶段：dispatch=Supervisor 分派决策 / start=专家开始执行 / fallback=回落兜底 */
  phase: z.enum(['dispatch', 'start', 'fallback']),
  /** Agent id（general/search/analysis/creative/document 或 direct） */
  agentId: z.string(),
  /** Agent 中文名（用于前端直接展示） */
  agentName: z.string(),
  /** Supervisor 给该 Agent 的任务说明（dispatch 时有值） */
  instruction: z.string().optional(),
  /** 回落原因（fallback 时有值） */
  reason: z.string().optional(),
});

export type AgentStatusEvent = z.infer<typeof AgentStatusEventSchema>;

export function sendAgentStatus(
  res: Response | undefined,
  event: AgentStatusEvent,
) {
  if (!res || res.writableEnded) return;
  const parsed = AgentStatusEventSchema.safeParse(event);
  if (!parsed.success) {
    logger.warn('agent_status 事件载荷校验失败，跳过写入', {
      module: 'SseWriter',
      error: parsed.error.message,
    });
    return;
  }
  res.write(`event: agent_status\ndata: ${JSON.stringify(parsed.data)}\n\n`);
}

/**
 * 发送 research_plan 事件（深度研究 Agent 的计划确认请求，方案第⑤项）
 *
 * planner 节点产出研究计划后、LangGraph interrupt 暂停等用户确认时发送。
 * 前端弹计划确认对话框（开始研究 / 取消），确认结果经
 * POST /chat/research/resume 回传（threadId 关联挂起的图执行）。
 * 前端不认识此事件时按未知事件忽略（fail-open，同 agent_status）。
 */
export const ResearchPlanEventSchema = z.object({
  /** 研究执行的关联 id（前端确认时回传，用于定位挂起的图线程） */
  threadId: z.string(),
  /** 用户原始研究问题 */
  question: z.string(),
  /** 研究计划步骤（≤6 条，由 planner LLM 产出） */
  steps: z
    .array(
      z.object({
        /** 子问题（计划条目） */
        question: z.string(),
        /** 检索来源：kb=知识库 / web=联网搜索 / both=两路都查 */
        source: z.enum(['kb', 'web', 'both']),
      }),
    )
    .max(6),
});

export type ResearchPlanEvent = z.infer<typeof ResearchPlanEventSchema>;

export function sendResearchPlan(
  res: Response | undefined,
  event: ResearchPlanEvent,
) {
  if (!res || res.writableEnded) return;
  const parsed = ResearchPlanEventSchema.safeParse(event);
  if (!parsed.success) {
    logger.warn('research_plan 事件载荷校验失败，跳过写入', {
      module: 'SseWriter',
      error: parsed.error.message,
    });
    return;
  }
  res.write(`event: research_plan\ndata: ${JSON.stringify(parsed.data)}\n\n`);
}

/**
 * 发送 agent_node 事件（研究图节点级进度可见性，方案第⑤项）
 *
 * phase: start=节点开始执行 / end=节点执行完成。
 * 前端可展示"正在拆解计划 / 正在并行检索 / 正在核查事实…"等进度，
 * 不认识时按未知事件忽略。
 */
export const AgentNodeEventSchema = z.object({
  phase: z.enum(['start', 'end']),
  /** 节点名（planner/searcher/merger/fact_checker/writer，编排为 s1/reflection/synthesizer） */
  node: z.string(),
  /** 中文标签（前端直接展示） */
  label: z.string(),
  /** 附加信息（end 时可带产出摘要，如证据条数） */
  detail: z.string().optional(),
  /** 多轮编排 runId（研究图不填，向后兼容） */
  runId: z.string().optional(),
  /** 节点类别：step=执行步骤 / reflection=反思评估 / synthesizer=汇总 */
  kind: z.enum(['step', 'reflection', 'synthesizer']).optional(),
  /** 节点 id：step 为 s1/s2…；reflection 为 reflection；synthesizer 为 synthesizer。轮次见 round 字段 */
  stepId: z.string().optional(),
  /** 当前轮次（从 1 开始） */
  round: z.number().optional(),
  /** 该节点的 Agent id（step 时有值） */
  agentId: z.string().optional(),
  /**
   * 节点执行结果：true=成功 / false=失败（仅 end 事件携带）。
   * 编排的 Agent 级熔断会让单步失败后继续跑其余步骤，
   * 前端据此把失败节点标红，而不是误判为完成。
   */
  ok: z.boolean().optional(),
});

export type AgentNodeEvent = z.infer<typeof AgentNodeEventSchema>;

export function sendAgentNode(
  res: Response | undefined,
  event: AgentNodeEvent,
) {
  if (!res || res.writableEnded) return;
  // 子图（研究/文档问答/评测运维/知识库运维）历史事件只带 node，
  // 这里统一补齐 kind/stepId，前端 DAG 才能把进度挂到计划节点上。
  // 编排器自身事件已显式带 kind/stepId，不受影响。
  const normalized: AgentNodeEvent = {
    ...event,
    kind: event.kind ?? 'step',
    stepId: event.stepId ?? event.node,
  };
  const parsed = AgentNodeEventSchema.safeParse(normalized);
  if (!parsed.success) {
    logger.warn('agent_node 事件载荷校验失败，跳过写入', {
      module: 'SseWriter',
      error: parsed.error.message,
    });
    return;
  }
  res.write(`event: agent_node\ndata: ${JSON.stringify(parsed.data)}\n\n`);
}

/**
 * 发送 orchestration_plan 事件（多轮编排计划可见性）
 *
 * runner 在 planOrchestration 判定步骤 ≥ 2、进入图之前发送，前端据此渲染
 * 整条编排流水线（s1..sN）的初始骨架，后续 agent_node 事件按 stepId 回填进度。
 * 前端不认识此事件时按未知事件忽略（fail-open，同 agent_node）。
 */
export const OrchestrationPlanEventSchema = z.object({
  /** 本次编排的 runId */
  runId: z.string(),
  /**
   * 计划来源，决定前端图的形态：
   *   - orchestrator：多轮编排，图上有"反思"节点
   *   - task_graph：统一任务图 / 长任务子图，节点按实际流水线渲染，无反思节点
   * 缺省按 orchestrator 处理（兼容旧客户端与旧快照）。
   */
  kind: z.enum(['orchestrator', 'task_graph']).optional(),
  /** 最大轮次（含首轮） */
  maxRounds: z.number().int().min(1).max(5),
  /** 计划步骤（1~4 条） */
  steps: z
    .array(
      z.object({
        /** 步骤 id（s1/s2…） */
        stepId: z.string(),
        /** Agent id（general/research） */
        agentId: z.string(),
        /** Agent 中文名（前端直接展示） */
        agentName: z.string(),
        /** 该步骤的子任务说明 */
        instruction: z.string(),
      }),
    )
    .min(1)
    .max(4),
});

export type OrchestrationPlanEvent = z.infer<
  typeof OrchestrationPlanEventSchema
>;

export function sendOrchestrationPlan(
  res: Response | undefined,
  event: OrchestrationPlanEvent,
): void {
  if (!res || res.writableEnded) return;
  const parsed = OrchestrationPlanEventSchema.safeParse(event);
  if (!parsed.success) {
    logger.warn('orchestration_plan 事件载荷校验失败，跳过写入', {
      module: 'SseWriter',
      error: parsed.error.message,
    });
    return;
  }
  res.write(
    `event: orchestration_plan\ndata: ${JSON.stringify(parsed.data)}\n\n`,
  );
}

/**
 * 发送 task_plan 事件（统一任务图计划）
 *
 * 与 orchestration_plan 的区别：task_plan 是统一契约，四个长任务子图与
 * 任务图执行引擎都会发送；节点带 kind（reason/retrieve/subgraph/tool/approve/
 * synthesize），前端按 kind 渲染不同图标。兼容期内与旧事件双发。
 */
export const TaskPlanEventSchema = TaskPlanSchema;
export type TaskPlanEvent = TaskPlan;

export function sendTaskPlan(res: Response | undefined, plan: TaskPlan): void {
  if (!res || res.writableEnded) return;
  const parsed = TaskPlanEventSchema.safeParse(plan);
  if (!parsed.success) {
    logger.warn('task_plan 事件载荷校验失败，跳过写入', {
      module: 'SseWriter',
      error: parsed.error.message,
    });
    return;
  }
  res.write(`event: task_plan\ndata: ${JSON.stringify(parsed.data)}\n\n`);
}

/**
 * 发送 research_evidence 事件（研究证据增量可见性，方案第⑤项）
 *
 * searcher/merger 节点每产出/归并一批证据时发送，前端可实时展示检索命中。
 * snippet 截断到 120 字符，防止 SSE 帧过大。
 */
export const ResearchEvidenceEventSchema = z.object({
  /** 证据来源：kb=知识库文档 / web=联网网页 */
  source: z.enum(['kb', 'web']),
  /** 标题（文档标题或网页 title） */
  title: z.string(),
  /** 片段摘要（出站前已截断到 120 字符） */
  snippet: z.string().max(120),
  /** 知识库文档 id（kb 来源时存在） */
  documentId: z.string().optional(),
  /** 网页 URL（web 来源时存在） */
  url: z.string().optional(),
});

export type ResearchEvidenceEvent = z.infer<typeof ResearchEvidenceEventSchema>;

export function sendResearchEvidence(
  res: Response | undefined,
  event: ResearchEvidenceEvent,
) {
  if (!res || res.writableEnded) return;
  const parsed = ResearchEvidenceEventSchema.safeParse(event);
  if (!parsed.success) {
    logger.warn('research_evidence 事件载荷校验失败，跳过写入', {
      module: 'SseWriter',
      error: parsed.error.message,
    });
    return;
  }
  res.write(
    `event: research_evidence\ndata: ${JSON.stringify(parsed.data)}\n\n`,
  );
}

/**
 * 发送 citations 事件（RAG 引用列表）
 *
 * 流式回答结束后、res.end() 前一次性发送；出口处 zod safeParse 校验载荷，
 * 防止结构异常事件流入前端。
 *
 * 校验失败时**只记日志并跳过写入，绝不抛错**：调用点的 res.end() 在本函数之后，
 * 抛错会阻断 SSE 关闭，导致前端流挂死 + 本轮回答不落库（丢整条消息，代价远大于丢引用）。
 */
export function sendCitations(
  res: Response | undefined,
  citations: Array<{
    ref: number;
    documentId: string;
    title: string;
    snippet: string;
    /** 来源 chunk 全文（可选：RAG/FC 新消息携带，历史数据无） */
    content?: string;
  }>,
) {
  if (!res || res.writableEnded) return;
  const parsed = CitationsEventSchema.safeParse({ citations });
  if (!parsed.success) {
    logger.error(
      'citations 事件载荷校验失败，已跳过推送（不影响本轮回答与流关闭）',
      {
        module: 'SseWriter',
        count: citations.length,
        issues: parsed.error.issues.map(
          (i) => `${i.path.join('.')}: ${i.message}`,
        ),
      },
    );
    return;
  }
  res.write(`event: citations\ndata: ${JSON.stringify(parsed.data)}\n\n`);
}

/**
 * 发送 session_action 事件
 */
export function sendSessionAction(
  res: Response | undefined,
  action: Record<string, any>,
) {
  if (!res || res.writableEnded) return;
  res.write(`event: session_action\ndata: ${JSON.stringify(action)}\n\n`);
}

/**
 * 发送 disk_action_card 事件（磁盘分析入口卡片）
 *
 * 主聊天识别到"清理磁盘/空间不足"的诉求时推送，前端渲染成一张带按钮的卡片。
 * 卡片只是入口：真正打开窗口、扫描、清理都由用户点击后主动发起，
 * 服务端因此不需要（也不允许）在这里触发任何磁盘操作。
 */
/**
 * 磁盘分析入口卡片的数据结构
 *
 * 与前端 DiskActionCardEvent 保持一致：既是 SSE 事件负载，
 * 也是随助手消息持久化到 chat_history 的内容（刷新会话后可回看）。
 */
export interface DiskActionCardPayload {
  /** 用户提到的盘符（如 "C:"），未提到则不传 */
  volume?: string;
  /** 一句话说明为什么建议打开（来自模型，用于卡片副标题） */
  reason: string;
  /**
   * 深度扫描诉求（来自用户原话的确定性解析，如"深度扫描C盘"）。
   *
   * 客户端收到后：窗口打开后高亮引导用户点「深度扫描」按钮（UAC 前保留
   * 一次用户手势，Windows 不允许程序自发表起提权弹窗）。
   */
  deepScan?: boolean;
  /**
   * 扫描完成后是否要自动生成报告并发送（来自用户原话的确定性解析）
   *
   * 客户端拿到后：即使用户关闭了"自动打开分析窗口"，也要为报告任务打开并扫描；
   * 扫描完成后把摘要提交给后端交付任务。
   */
  report?: {
    requested: boolean;
    channels: Array<'feishu' | 'email'>;
    explicitEmails?: string[];
    explicitFeishuIds?: string[];
  };
}

/** 磁盘卡片出站校验：与前端 DiskActionCardEvent 契约同源，出口 parse 防结构异常事件 */
const DiskActionCardPayloadSchema = z
  .object({
    volume: z.string().max(8).optional(),
    reason: z.string(),
    deepScan: z.boolean().optional(),
    report: z
      .object({
        requested: z.boolean(),
        channels: z.array(z.enum(['feishu', 'email'])).min(1),
        explicitEmails: z.array(z.string()).optional(),
        explicitFeishuIds: z.array(z.string()).optional(),
      })
      .optional(),
  })
  .strict();

export function sendDiskActionCard(
  res: Response | undefined,
  data: DiskActionCardPayload,
) {
  if (!res || res.writableEnded) return;
  // 出站 parse：payload 由工具层构造，结构异常（如上游塞了脏字段）在此拦截，
  // 不让前端拿到无法识别的事件；失败记录日志并发降级卡片（仅 reason）
  const parsed = DiskActionCardPayloadSchema.safeParse(data);
  const payload = parsed.success
    ? (parsed.data as DiskActionCardPayload)
    : ({
        reason: data.reason || '建议打开磁盘分析窗口',
      } as DiskActionCardPayload);
  if (!parsed.success) {
    logger.warn('disk_action_card payload 结构异常，已降级发送', {
      module: 'SSEWriter',
      issues: parsed.error.issues.map(
        (i) => `${i.path.join('.')}: ${i.message}`,
      ),
    });
  }
  res.write(`event: disk_action_card\ndata: ${JSON.stringify(payload)}\n\n`);
}

/**
 * 发送 content 事件（AI 回复文本）
 * 文本通过 JSON.stringify 编码，确保多行文本和特殊字符安全传输
 */
export function sendContent(res: Response | undefined, text: string) {
  if (!res || res.writableEnded) return;
  res.write(`event: content\ndata: ${JSON.stringify(text)}\n\n`);
}

/**
 * 发送 confirmation_request 事件（人工确认请求）
 * 当工具需要用户确认时，通过此事件推送确认对话框信息到前端
 */
export function sendConfirmationRequest(
  res: Response | undefined,
  data: {
    id: string;
    toolName: string;
    paramsSummary: string;
    riskLevel: 'low' | 'medium' | 'high';
    message: string;
  },
) {
  if (!res || res.writableEnded) return;
  res.write(`event: confirmation_request\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * 发送 confirmation_resolved 事件（人工确认已被解决）
 *
 * 使用场景：飞书端先点了确认/拒绝按钮 → 服务端需要通知 Web 端关闭那个还在等待的弹窗。
 * 前端 onConfirmationResolved 回调里清掉对应 id 的弹窗即可。
 *
 * source 字段用于前端可选地展示来源（"已通过飞书审批"）
 */
export function sendConfirmationResolved(
  res: Response | undefined,
  data: {
    id: string;
    confirmed: boolean;
    source: 'web' | 'feishu';
  },
) {
  if (!res || res.writableEnded) return;
  res.write(`event: confirmation_resolved\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * 文件卡片载荷（file_card SSE 事件 + 助手消息归属落库共用）
 */
export interface FileCardPayload {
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
 * 发送 file_card 事件（generate_document 生成的文件卡片）
 * 前端在 AI 消息下方渲染下载/预览卡片，与 chart/mindmap 同级
 */
export function sendFileCard(res: Response | undefined, data: FileCardPayload) {
  if (!res || res.writableEnded) return;
  res.write(`event: file_card\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * 文档生成失败回执的数据结构
 *
 * 既是 document_failed SSE 事件负载，也是随助手消息持久化的字段
 * （服务端现在是 assistant 消息唯一写入方，失败回执同样由服务端落库）。
 */
export interface DocumentFailurePayload {
  filename: string;
  format: string;
  /** 失败原因（面向用户的简短描述） */
  reason: string;
}

/**
 * 发送 document_failed 事件（generate_document 生成失败回执）
 *
 * 背景：延迟落盘路径（模型只给 title+format，正文走回复正文通道）在
 * 流式结束后才真正生成文件——失败时模型已回复完毕，无法再通过工具结果
 * 告知用户。此事件让前端在 AI 消息下方展示失败提示，替代"文件悄悄消失"。
 */
export function sendDocumentFailed(
  res: Response | undefined,
  data: DocumentFailurePayload,
) {
  if (!res || res.writableEnded) return;
  res.write(`event: document_failed\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * 交付回执（delivery_receipt）
 *
 * 背景：过去"已发送/已登记"是拼进助手回答正文的，输出自检重写正文时
 * 会把这段冲掉，用户明明收到了邮件却看不到任何说明。
 * 现在交付状态作为独立 SSE 事件下发，前端渲染成回执卡片，
 * 状态不再依赖 LLM 文本。
 */
export interface DeliveryReceiptPayload {
  dedupeKey: string;
  success: boolean;
  channel: string;
  delivered: number;
  errors?: string[];
  /** 拒发时的缺失附件清单（与 delivery-executor 的 DeliveryReceipt 对齐） */
  missingAttachments?: Array<{ filename: string; url: string }>;
  refIds?: string[];
  idempotentHit?: boolean;
  sentAt: number;
}

export function sendDeliveryReceipt(
  res: Response | undefined,
  data: DeliveryReceiptPayload,
) {
  if (!res || res.writableEnded) return;
  res.write(`event: delivery_receipt\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * 发送工作流相关事件
 * 事件类型：workflow_start / workflow_step_start / workflow_step_done / workflow_complete
 * 与 tool_status / content 事件并行推送，前端可独立渲染流水线进度面板
 */
export function sendWorkflowEvent(
  res: Response | undefined,
  eventType:
    | 'workflow_start'
    | 'workflow_step_start'
    | 'workflow_step_done'
    | 'workflow_complete',
  data: Record<string, any>,
) {
  if (!res || res.writableEnded) return;
  res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * 发送磁盘分析对话事件
 *
 * 事件类型：disk_tool_call / disk_activity / disk_final / disk_error
 * 与主聊天流分离：客户端收到 disk_tool_call 后执行本地工具（Rust），
 * 再把结果 POST 回 /api/disk/tool-result 唤醒后端。
 */
export function sendDiskEvent(
  res: Response | undefined,
  eventType: 'disk_tool_call' | 'disk_activity' | 'disk_final' | 'disk_error',
  data: unknown,
): void {
  if (!res || res.writableEnded) return;
  res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * 发送 content_reset 事件（清空当前 AI 消息正文）
 *
 * 使用场景：AI 输出自检不通过触发重写时，先清空前端已渲染的草稿正文，
 * 再流式推送修正后的回答（前端据此热替换，避免新旧内容拼接）。
 */
export function sendContentReset(res: Response | undefined) {
  if (!res || res.writableEnded) return;
  res.write(`event: content_reset\ndata: {}\n\n`);
}

/** review_result 事件载荷：AI 输出自检结果 */
export interface ReviewResultPayload {
  /** passed=自检通过；revising=不通过正在重写；revised=重写完成；review_error=审核器故障 */
  status: 'passed' | 'revising' | 'revised' | 'review_error';
  /** 不通过的原因（审核 reason，仅 revising 时携带） */
  reason?: string;
  /** 重写后的二次审核结果（仅 revised 时携带；false=二次仍不通过但内容照发） */
  reviewPassed?: boolean;
}

/**
 * 发送 review_result 事件（AI 输出自检结果）
 *
 * 前端据此把 AI 消息从"草稿态"转为最终态：
 * passed → ✓ 徽章；revised+reviewPassed → "已自动修正"徽章；
 * revised+!reviewPassed → "自检未通过，仅供参考"警示徽章；review_error → 视为放行。
 */
export function sendReviewResult(
  res: Response | undefined,
  payload: ReviewResultPayload,
) {
  if (!res || res.writableEnded) return;
  res.write(`event: review_result\ndata: ${JSON.stringify(payload)}\n\n`);
}

/**
 * 解析 SSE 帧文本，提取 event 和 data 字段
 * 用于客户端测试
 */
export function parseSSEFrame(
  frame: string,
): { eventType: string; eventData: string }[] {
  const results: { eventType: string; eventData: string }[] = [];
  const frames = frame.split('\n\n').filter((f) => f.trim());

  for (const f of frames) {
    let eventType = '';
    let eventData = '';
    for (const line of f.split('\n')) {
      if (line.startsWith('event:')) {
        eventType = line.substring(6).trim();
      } else if (line.startsWith('data:')) {
        eventData = line.substring(5).trim();
      }
    }
    if (eventType) {
      results.push({ eventType, eventData });
    }
  }

  return results;
}
