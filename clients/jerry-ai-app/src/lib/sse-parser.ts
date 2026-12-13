/**
 * SSE 帧解析器
 *
 * 将服务端发送的 SSE 文本流解析为结构化事件。
 * 用于替代旧方案中用正则匹配文本标记（如 [RAG_METADATA:...]）的脆弱解析。
 *
 * SSE 帧格式：
 *   event: <事件类型>\n
 *   data: <JSON 数据>\n
 *   \n
 *
 * 事件类型：
 *   - metadata:              RAG 元数据
 *   - session_action:        会话操作指令
 *   - tool_status:           工具调用进度
 *   - confirmation_request:  工具调用人工确认请求
 *   - heartbeat:             保活心跳
 *   - content:               AI 回复文本
 *   - citations:             RAG 引用列表（流结束后一次性发送）
 *   - content_reset:         重写热替换（AI 输出自检不通过，丢弃已流出文本后重写）
 *   - review_result:         AI 输出自检结果（通过/重写中/已修正/审核失败）
 */

import type { ToolStatusEvent, SessionAction, ReviewResultEvent } from './api';
import type { CitationItem, DeliveryReceipt } from '@/types/session';
import type { DiskReportChannel } from '@/types/disk';

export interface SSEEvent {
  eventType: string;
  eventData: string;
}

export interface SSEParseResult {
  /** 解析出的事件列表 */
  events: SSEEvent[];
  /** 剩余未完成帧的 buffer */
  remainingBuffer: string;
}

export interface ConfirmationRequestEvent {
  id: string;
  toolName: string;
  paramsSummary: string;
  riskLevel: 'low' | 'medium' | 'high';
  message: string;
}

/**
 * 深度研究计划确认请求事件（方案第⑤项）
 * 后端 planner 拆解计划 → LangGraph interrupt 暂停时推送，
 * 前端弹计划确认对话框，用户选择经 resumeResearch API 回传
 */
export interface ResearchPlanEvent {
  threadId: string;
  question: string;
  steps: Array<{
    question: string;
    source: 'kb' | 'web' | 'both';
  }>;
}

/** 研究图节点进度事件（agent_node：正在拆解/检索/核查/撰写） */
export interface AgentNodeEvent {
  phase: 'start' | 'end';
  node: string;
  label: string;
  detail?: string;
  /** 多轮编排：同一次编排运行的标识（旧研究 Agent 事件无此字段） */
  runId?: string;
  /** 多轮编排：节点类型（step=步骤、reflection=反思、synthesizer=汇总） */
  kind?: 'step' | 'reflection' | 'synthesizer';
  /** 多轮编排：步骤 ID（step 为 s1..sN，反思为 reflection-r{round}，汇总为 synthesizer） */
  stepId?: string;
  /** 多轮编排：所属轮次（从 1 开始） */
  round?: number;
  /** 多轮编排：步骤绑定的 Agent ID */
  agentId?: string;
  /** 节点执行结果：true=成功 / false=失败（仅 end 事件携带，Agent 级熔断后仍会继续后续步骤） */
  ok?: boolean;
}

/** 多轮编排计划（orchestration_plan：一次编排运行开始前推送） */
export interface OrchestrationPlanEvent {
  /** 本次编排运行标识 */
  runId: string;
  /**
   * 计划来源，决定图的形态：
   *   - orchestrator：多轮编排，有"反思"节点、固定"汇总"节点
   *   - task_graph：统一任务图 / 长任务子图，节点即真实流水线，无额外节点
   * 后端旧版本不带此字段，按 orchestrator 处理。
   */
  kind?: 'orchestrator' | 'task_graph';
  /** 最大轮次 */
  maxRounds: number;
  /** 编排步骤（按执行顺序） */
  steps: Array<{
    stepId: string;
    agentId: string;
    agentName: string;
    instruction: string;
  }>;
}

/** 任务图节点类型（决定图上图标：检索/推理/子图/工具/审批/汇总） */
export type TaskNodeKind =
  | 'reason'
  | 'retrieve'
  | 'subgraph'
  | 'tool'
  | 'approve'
  | 'synthesize';

/** 统一任务图计划（task_plan：四个长任务子图与任务图引擎统一推送） */
export interface TaskPlanEvent {
  runId: string;
  /** single=单节点快路径（不画图）；multi=多节点 DAG */
  mode: 'single' | 'multi';
  nodes: Array<{
    nodeId: string;
    kind: TaskNodeKind;
    title: string;
    instruction: string;
    capability: string;
    dependsOn?: string[];
  }>;
  budget: { maxRounds: number; deadlineMs: number };
  source: 'fast_path' | 'supervisor' | 'planner' | 'compiler' | 'degraded';
}

/**
 * task_plan → 旧编排计划
 *
 * 前端只维护一套 DAG 渲染：把统一计划映射成 OrchestrationPlanEvent，
 * 节点进度仍由 agent_node（stepId = nodeId）回填。
 */
export function taskPlanToOrchestrationPlan(
  plan: TaskPlanEvent,
): OrchestrationPlanEvent {
  // 不截断步骤：旧事件 orchestration_plan 最多 4 步，统一计划最多 8 个节点，
  // 文档问答等子图骨架超过 4 步，截断会让后半段节点在开始执行前不显示。
  // 也不过滤 synthesize：任务图的汇总节点是计划里真实存在的节点（挂在依赖之后），
  // 过滤掉会让前端再补一个固定"汇总"节点——子图根本没有该节点，图就会骗人。
  const steps = plan.nodes
    .map((node) => ({
      stepId: node.nodeId,
      agentId: node.capability,
      agentName: node.title,
      instruction: node.instruction,
    }));
  return {
    runId: plan.runId,
    kind: 'task_graph',
    maxRounds: plan.budget?.maxRounds ?? 1,
    steps:
      steps.length > 0
        ? steps
        : [
            {
              stepId: 's1',
              agentId: 'llm.reason',
              agentName: '直接回答',
              instruction: plan.nodes[0]?.instruction ?? '',
            },
          ],
  };
}

/** 编排运行快照（GET /chat/orchestration-plan 返回，刷新后还原真实 DAG） */
export interface OrchestrationSnapshot {
  /** 计划骨架（旧字段：最多 4 步，长计划会丢步骤） */
  plan: OrchestrationPlanEvent;
  /** 完整统一任务图（新字段）：存在时优先据此还原 DAG，避免 4 步截断 */
  taskPlan?: TaskPlanEvent;
  /** 本次运行已发生的节点事件（按到达顺序） */
  events: AgentNodeEvent[];
  /** 运行结果状态：刷新后据此渲染未完成/失败节点 */
  status: 'running' | 'done' | 'failed';
  /** 快照更新时间（毫秒时间戳） */
  updatedAt: number;
}

/** 研究证据增量事件（searcher/merger 产出时实时推送） */
export interface ResearchEvidenceEvent {
  source: 'kb' | 'web';
  title: string;
  snippet: string;
  documentId?: string;
  url?: string;
}

/** Agent 生命周期状态事件（agent_status：分派开始/fallback 回落，审查 P0-1 修正） */
export interface AgentStatusEvent {
  phase: 'dispatch' | 'start' | 'fallback';
  agentId: string;
  agentName: string;
  /** fallback 时的原因码（如 research_agent_failed） */
  reason?: string;
}

/**
 * 工作流执行进度事件（workflow-engine 推送的 4 种事件的 discriminated union）
 * 前端在 AI 正在输入的气泡里渲染流水线步骤进度面板
 */
export type WorkflowEvent =
  | {
      type: 'workflow_start';
      workflowId: string;
      name: string;
      totalSteps: number;
    }
  | {
      type: 'workflow_step_start';
      workflowId: string;
      stepId: string;
      stepIndex: number;
      totalSteps: number;
      description?: string;
      tool?: string;
    }
  | {
      type: 'workflow_step_done';
      workflowId: string;
      stepId: string;
      status: 'success' | 'failed';
      durationMs?: number;
      error?: string;
    }
  | {
      type: 'workflow_complete';
      workflowId: string;
      status: 'completed' | 'failed' | 'partial';
      totalSteps: number;
      successCount: number;
      failedCount: number;
      totalDurationMs: number;
    };

/**
 * generate_document 工具产出的文件卡片事件
 * 前端在 AI 消息下方渲染下载/预览卡片
 */
export interface FileCardEvent {
  key: string;
  filename: string;
  format: string;
  sizeBytes: number;
  /** 相对路径，前端拼接 baseUrl */
  downloadUrl: string;
  previewUrl: string;
  /** 过期时间戳（毫秒） */
  expiresAt: number;
  /** 用户收藏标记 */
  favorited: boolean;
}

/**
 * 磁盘分析入口卡片事件
 *
 * 主聊天识别到"清理磁盘 / 空间不足"的诉求时推送。
 * 卡片只是入口：点击才打开磁盘分析窗口，不会自动扫描，也不会删除文件。
 */
export interface DiskActionCardEvent {
  /** 用户提到的盘符（如 "C:"），未提到时缺省 */
  volume?: string;
  /** 建议理由（模型生成，展示在卡片副标题） */
  reason: string;
  /**
   * 深度扫描诉求（后端确定性解析用户原话，如"深度扫描C盘"）。
   * 窗口打开后高亮引导用户点「深度扫描」按钮（UAC 前保留一次用户手势）。
   */
  deepScan?: boolean;
  /**
   * 扫描完成后是否自动生成报告并发送（后端确定性解析用户原话）
   *
   * 带此字段时：即使"自动打开分析窗口"开关关闭，也要打开窗口并自动扫描；
   * 扫描完成后由分析窗口把真实摘要提交给后端交付任务。
   */
  report?: {
    requested: boolean;
    channels: DiskReportChannel[];
    explicitEmails?: string[];
    explicitFeishuIds?: string[];
  };
}

/**
 * generate_document 生成失败回执事件
 * 延迟落盘失败时后端推送，前端在 AI 消息下方展示失败提示
 * （替代"文件悄悄消失"——模型说生成但用户拿不到任何反馈）
 */
export interface DocumentFailedEvent {
  filename: string;
  format: string;
  /** 失败原因（面向用户的简短描述） */
  reason: string;
}

/**
 * 从 buffer 中解析所有完整的 SSE 帧
 *
 * @param buffer 当前累积的文本 buffer
 * @returns 解析出的事件列表和剩余未完成的 buffer
 */
export function parseSSEFrames(buffer: string): SSEParseResult {
  const events: SSEEvent[] = [];
  let remaining = buffer;

  while (true) {
    const frameEnd = remaining.indexOf('\n\n');
    if (frameEnd === -1) break; // 帧不完整，等待更多数据

    const frame = remaining.substring(0, frameEnd);
    remaining = remaining.substring(frameEnd + 2);

    if (!frame.trim()) continue; // 跳过空帧

    // 解析 SSE 帧：提取 event 和 data 字段
    let eventType = '';
    let eventData = '';
    for (const line of frame.split('\n')) {
      if (line.startsWith('event:')) {
        eventType = line.substring(6).trim();
      } else if (line.startsWith('data:')) {
        eventData = line.substring(5).trim();
      }
    }

    if (!eventType) continue; // 无 event 字段，跳过
    events.push({ eventType, eventData });
  }

  return { events, remainingBuffer: remaining };
}

/**
 * 处理解析出的 SSE 事件，分发到对应的回调
 */
export function handleSSEEvents(
  events: SSEEvent[],
  callbacks: {
    onMetadata?: (metadata: { usedKnowledgeBase: boolean; contextCount: number; [key: string]: any }) => void;
    onSessionAction?: (action: SessionAction) => void;
    onToolStatus?: (event: ToolStatusEvent) => void;
    onConfirmationRequest?: (event: ConfirmationRequestEvent) => void;
    onConfirmationResolved?: (event: { id: string; confirmed: boolean; source: 'web' | 'feishu' }) => void;
    /** 深度研究计划确认请求（方案第⑤项，弹计划确认对话框） */
    onResearchPlan?: (event: ResearchPlanEvent) => void;
    /** 研究图节点进度（前端可展示"正在并行检索…"，不展示则忽略） */
    onAgentNode?: (event: AgentNodeEvent) => void;
    /** Agent 生命周期状态（Supervisor 分派 / Agent fallback 回落） */
    onAgentStatus?: (event: AgentStatusEvent) => void;
    /** 多轮编排计划（orchestration_plan：渲染 DAG 前拿到步骤列表） */
    onOrchestrationPlan?: (event: OrchestrationPlanEvent) => void;
    /** 研究证据增量（前端可实时展示检索命中，不展示则忽略） */
    onResearchEvidence?: (event: ResearchEvidenceEvent) => void;
    onFileCard?: (event: FileCardEvent) => void;
    /** 磁盘分析入口卡片（用户点击才打开窗口） */
    onDiskActionCard?: (event: DiskActionCardEvent) => void;
    /** generate_document 生成失败回执（延迟落盘失败时后端推送） */
    onDocumentFailed?: (event: DocumentFailedEvent) => void;
    /** 交付回执（邮件/飞书真实发送结果，独立于回答正文） */
    onDeliveryReceipt?: (event: DeliveryReceipt) => void;
    onWorkflowEvent?: (event: WorkflowEvent) => void;
    onCitations?: (event: { citations: CitationItem[] }) => void;
    onContent?: (text: string) => void;
    onHeartbeat?: () => void;
    /** 重写热替换（AI 输出自检不通过）：调用方清空已累计的流式文本 */
    onContentReset?: () => void;
    /** 输出自检结果（通过/重写中/已修正/审核失败） */
    onReviewResult?: (event: ReviewResultEvent) => void;
  },
) {
  for (const event of events) {
    switch (event.eventType) {
      case 'metadata': {
        try {
          const metadata = JSON.parse(event.eventData);
          callbacks.onMetadata?.(metadata);
        } catch (e) {
          console.warn('解析 metadata 事件失败:', e);
        }
        break;
      }
      case 'session_action': {
        try {
          const action = JSON.parse(event.eventData);
          callbacks.onSessionAction?.(action);
        } catch (e) {
          console.warn('解析 session_action 事件失败:', e);
        }
        break;
      }
      case 'tool_status': {
        try {
          const toolEvent: ToolStatusEvent = JSON.parse(event.eventData);
          callbacks.onToolStatus?.(toolEvent);
        } catch (e) {
          console.warn('解析 tool_status 事件失败:', e);
        }
        break;
      }
      case 'confirmation_request': {
        try {
          const confirmEvent: ConfirmationRequestEvent = JSON.parse(event.eventData);
          callbacks.onConfirmationRequest?.(confirmEvent);
        } catch (e) {
          console.warn('解析 confirmation_request 事件失败:', e);
        }
        break;
      }
      case 'confirmation_resolved': {
        try {
          const resolvedEvent = JSON.parse(event.eventData);
          callbacks.onConfirmationResolved?.(resolvedEvent);
        } catch (e) {
          console.warn('解析 confirmation_resolved 事件失败:', e);
        }
        break;
      }
      case 'research_plan': {
        try {
          const planEvent: ResearchPlanEvent = JSON.parse(event.eventData);
          callbacks.onResearchPlan?.(planEvent);
        } catch (e) {
          console.warn('解析 research_plan 事件失败:', e);
        }
        break;
      }
      case 'agent_node': {
        try {
          const nodeEvent: AgentNodeEvent = JSON.parse(event.eventData);
          callbacks.onAgentNode?.(nodeEvent);
        } catch (e) {
          console.warn('解析 agent_node 事件失败:', e);
        }
        break;
      }
      case 'agent_status': {
        try {
          const statusEvent: AgentStatusEvent = JSON.parse(event.eventData);
          callbacks.onAgentStatus?.(statusEvent);
        } catch (e) {
          console.warn('解析 agent_status 事件失败:', e);
        }
        break;
      }
      case 'orchestration_plan': {
        try {
          const planEvent: OrchestrationPlanEvent = JSON.parse(event.eventData);
          callbacks.onOrchestrationPlan?.(planEvent);
        } catch (e) {
          console.warn('解析 orchestration_plan 事件失败:', e);
        }
        break;
      }
      case 'task_plan': {
        try {
          const taskPlan: TaskPlanEvent = JSON.parse(event.eventData);
          // 单节点计划不画图（简单问答保持纯净），多节点映射为现有 DAG 数据
          if (taskPlan.mode === 'multi') {
            callbacks.onOrchestrationPlan?.(
              taskPlanToOrchestrationPlan(taskPlan),
            );
          }
        } catch (e) {
          console.warn('解析 task_plan 事件失败:', e);
        }
        break;
      }
      case 'research_evidence': {
        try {
          const evidenceEvent: ResearchEvidenceEvent = JSON.parse(event.eventData);
          callbacks.onResearchEvidence?.(evidenceEvent);
        } catch (e) {
          console.warn('解析 research_evidence 事件失败:', e);
        }
        break;
      }
      case 'file_card': {
        try {
          const fileEvent: FileCardEvent = JSON.parse(event.eventData);
          callbacks.onFileCard?.(fileEvent);
        } catch (e) {
          console.warn('解析 file_card 事件失败:', e);
        }
        break;
      }
      case 'disk_action_card': {
        try {
          const cardEvent: DiskActionCardEvent = JSON.parse(event.eventData);
          callbacks.onDiskActionCard?.(cardEvent);
        } catch (e) {
          console.warn('解析 disk_action_card 事件失败:', e);
        }
        break;
      }
      case 'document_failed': {
        try {
          const failedEvent: DocumentFailedEvent = JSON.parse(event.eventData);
          callbacks.onDocumentFailed?.(failedEvent);
        } catch (e) {
          console.warn('解析 document_failed 事件失败:', e);
        }
        break;
      }
      case 'delivery_receipt': {
        try {
          const receipt = JSON.parse(event.eventData) as DeliveryReceipt;
          callbacks.onDeliveryReceipt?.(receipt);
        } catch (e) {
          console.warn('解析 delivery_receipt 事件失败:', e);
        }
        break;
      }
      // 工作流进度事件：workflow_start / workflow_step_start / workflow_step_done / workflow_complete
      case 'workflow_start':
      case 'workflow_step_start':
      case 'workflow_step_done':
      case 'workflow_complete': {
        try {
          const workflowEvent = JSON.parse(event.eventData) as Omit<
            Extract<WorkflowEvent, { type: typeof event.eventType }>,
            'type'
          >;
          callbacks.onWorkflowEvent?.({ ...workflowEvent, type: event.eventType } as WorkflowEvent);
        } catch (e) {
          console.warn(`解析 ${event.eventType} 事件失败:`, e);
        }
        break;
      }
      case 'citations': {
        try {
          const citationsEvent = JSON.parse(event.eventData) as { citations: CitationItem[] };
          callbacks.onCitations?.(citationsEvent);
        } catch (e) {
          console.warn('解析 citations 事件失败:', e);
        }
        break;
      }
      case 'heartbeat': {
        callbacks.onHeartbeat?.();
        break;
      }
      case 'content': {
        try {
          const text = JSON.parse(event.eventData);
          callbacks.onContent?.(text);
        } catch {
          // JSON 解析失败时直接使用原始 data
          callbacks.onContent?.(event.eventData);
        }
        break;
      }
      case 'content_reset': {
        // 无 data 载荷（data: {}），直接通知调用方清空旧文本
        callbacks.onContentReset?.();
        break;
      }
      case 'review_result': {
        try {
          const reviewEvent = JSON.parse(event.eventData) as ReviewResultEvent;
          callbacks.onReviewResult?.(reviewEvent);
        } catch (e) {
          console.warn('解析 review_result 事件失败:', e);
        }
        break;
      }
      default: {
        // 审查修正（P2-8）：未知事件类型 dev 环境 warn——前后端契约漂移可察觉，
        // 不再完全静默丢弃（heartbeat 等无 UI 语义的事件保留静默）
        if (import.meta.env.DEV) {
          console.warn('[sse-parser] 未处理的事件类型:', event.eventType);
        }
        break;
      }
    }
  }
}
