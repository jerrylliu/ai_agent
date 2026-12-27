/**
 * fundamentals/usage-data.ts
 *
 * 【支撑层】用量数据契约（UsageData）。
 *
 * 流式输出完成后由 onUsageComplete 回调上抛，供 Service 写入 DB：
 *   - Controller 服务端自动落库（chat_history 的 citations / diskActions 字段）
 *   - benchmark 评测 runner 采集 answer / retrievedDocumentIds / retrievedContexts
 *
 * 契约要点：
 *   - retrievedDocumentIds / retrievedContexts：FC 模式跨全部工具轮次聚合、
 *     RAG 注入模式取 retrievalResults——评测聚合口径依赖这两个字段，不可破坏
 *   - citations / diskActions 必须走落库链路：落库行若缺失，前端会话全量重拉
 *     会用无引用/无卡片的数据库行覆盖内存（角标/卡片闪一下消失）
 *
 * 关联：services/usage.service.ts、app.service.ts、scripts/bench/run-erb-eval.ts。
 */

import type {
  DiskActionCardPayload,
  DocumentFailurePayload,
  FileCardPayload,
} from './sse-writer.js';
import type { WorkflowProgressCard } from './workflow/workflow-engine.js';

// ==================== Token 用量记录 ====================

export interface UsageData {
  userId: string;
  sessionId?: string;
  modelId: string;
  /**
   * 处理本次请求的 Agent 归属（P0-4 成本台账按 Agent 分账用）。
   * FC 路径取 routing.agent.role；长任务子图取各自固定 id；RAG 路径为 general。
   * 缺省时台账回落 general，兼容未接入归因的旧路径。
   */
  agentId?: string;
  /** Agent 展示名（冗余存台账，便于直接展示） */
  agentName?: string;
  inputTokens: number;
  outputTokens: number;
  historyCount: number;
  usedKnowledgeBase: boolean;
  imageCount: number;
  responseTimeMs: number;
  userMessage: string;
  assistantMessage?: string;
  /**
   * 本题检索命中的知识库文档 ID 集合（已去重，benchmark 评测用）
   * FC 模式 = 跨全部工具轮次聚合的 search_knowledge_base 命中；
   * RAG 注入模式 = retrievalResults 中带 documentId 的条目
   */
  retrievedDocumentIds?: string[];
  /** 本题检索命中并参与生成的知识库上下文文本（benchmark 评测用，与上面一一对应但独立去重） */
  retrievedContexts?: string[];
  /**
   * 本轮回答的引用列表（可验证生成）。
   * 随 onUsageComplete 上抛 → Controller 服务端自动落库时一并写入 chat_history.citations。
   * 为什么必须在落库链路上：落库行若无引用，生成结束后 chat_history 广播触发的
   * 前端全量重拉会用无引用的行覆盖内存里刚挂上的引用（角标首渲消失，手动刷新才出现）。
   */
  citations?: Array<{
    ref: number;
    documentId: string;
    title: string;
    snippet: string;
  }>;
  /**
   * 本轮回答需要落库的磁盘分析入口卡片。
   * 由 suggest_disk_cleanup 在请求级收集器登记，随 onUsageComplete 上抛 →
   * Controller 服务端落库时一并写入 chat_history.diskActions。
   * 为什么必须在落库链路上：落库行若无卡片，自动落库广播触发的会话刷新
   * 会用无卡片的数据库行覆盖前端内存，表现为卡片闪一下消失。
   */
  diskActions?: DiskActionCardPayload[];
  /**
   * 本轮回答需要落库的工作流完成卡片。
   * 由 execute_workflow 在请求级收集器登记，随 onUsageComplete 上抛 →
   * Controller 服务端落库时一并写入 chat_history.workflowCards。
   * 必须走服务端落库链路：服务端是 assistant 消息的唯一写入方，前端不再补写。
   */
  workflowCards?: WorkflowProgressCard[];
  /**
   * 本轮回答的文档生成失败回执。
   * 延迟落在失败时由工具链路收集，随 onUsageComplete 上抛 →
   * Controller 服务端落库时一并写入 chat_history.documentFailures。
   * 必须走服务端落库链路：服务端是 assistant 消息的唯一写入方，前端不再补写。
   */
  documentFailures?: DocumentFailurePayload[];
  /**
   * 本轮生成的文档文件卡片。
   * 随 onUsageComplete 上抛 → Controller 落库时写入 chat_history.fileCards，
   * 让文件卡片按"本轮产物"精确归属到这条 assistant 消息，不再依赖时间窗口猜测。
   * 显式空数组代表"本轮确认没有生成文档"，与旧数据（NULL，未知归属）区分。
   */
  fileCards?: FileCardPayload[];
}
