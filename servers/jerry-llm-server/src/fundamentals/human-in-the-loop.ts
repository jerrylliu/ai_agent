/**
 * Human-in-the-Loop 确认机制
 *
 * 对于敏感操作（删除数据、发送通知、执行代码等），
 * 工具执行前需要用户确认。
 *
 * 工作流程：
 * 1. executeTool 检测到 requiresConfirmation 的工具
 * 2. 通过 SSE 推送 confirmation_request 事件到前端
 * 3. 前端显示确认对话框
 * 4. 用户确认/拒绝后，通过 HTTP 接口回传结果
 * 5. 挂起的工具调用被恢复或取消
 *
 * 扩展：飞书双通道审批（B2）
 *   - 如果配置了 NOTIFY_FEISHU_HITL_USER（接收人 open_id/邮箱），
 *     创建确认请求时会同步发送飞书卡片，用户可在飞书点按钮审批
 *   - 飞书 / Web 任一端审批生效，另一端的请求自动失效
 */

import { logger } from './logger';
import {
  sendCardMessage,
  buildCardJson,
  detectReceiveIdType,
  updateCard,
} from './feishu-notify.service';
import { sendConfirmationResolved } from './sse-writer';
import { publishHITLEvent } from './chat-event-bus';
import { metrics } from './metrics';
import type { Response } from 'express';

// 待确认的工具调用
interface PendingConfirmation {
  id: string;
  toolName: string;
  params: any;
  paramsSummary: string;
  riskLevel: 'low' | 'medium' | 'high';
  message: string;
  resolve: (confirmed: boolean) => void;
  createdAt: Date;
  /** 数据归属用户：HITL 广播按它分发到该用户的所有端（桌面/移动/未登录 default） */
  ownerUserId: string;
  /** 飞书消息 ID（如果同步推送了飞书卡片）。用于审批后更新卡片状态 */
  feishuMessageId?: string;
  /** Web 端 SSE Response，用于飞书侧审批后反向通知 Web 关闭弹窗 */
  sseRes?: Response;
}

// 待确认队列
const pendingConfirmations = new Map<string, PendingConfirmation>();

// 确认请求超时时间（默认10分钟）
// 为什么 10 分钟：移动端弹框后切到其他 App（如飞书审批）是高频场景，
// 5 分钟常在用户返回前就超时自动拒绝，导致"确认了但工具被拒"的困惑
const CONFIRMATION_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 需要人工确认的工具列表及其风险等级和提示信息
 * 对于有多种操作的工具，可通过 actionFilter 指定哪些操作需要确认
 */
const CONFIRMATION_CONFIG: Record<
  string,
  {
    riskLevel: 'low' | 'medium' | 'high';
    message: string;
    paramSummary: (params: any) => string;
    actionFilter?: string[];
  }
> = {
  manage_session: {
    riskLevel: 'medium',
    message: '即将执行会话管理操作',
    paramSummary: (params) =>
      `操作：${params.action}${params.title ? `，标题：${params.title}` : ''}${params.session_id ? `，会话ID：${params.session_id}` : ''}`,
    // 只有破坏性操作需要确认，只读操作（list/search/list_tags）不需要
    actionFilter: [
      'delete',
      'create',
      'rename',
      'pin',
      'unpin',
      'switch',
      'add_tag',
      'remove_tag',
      'set_category',
    ],
  },

  // ---------------- 文档管理域工具：按"增删改一律确认"规则 ----------------
  // 设计文档 ai-operate-all-interfaces-design.md：凡写操作（增/删/改）必须人工确认，
  // 只读工具（list_documents / list_document_versions）不入本表即免确认。
  // 三端（Web/手机/飞书）确认由 executeTool 中央拦截 + HITL 广播自动完成。
  create_document: {
    riskLevel: 'medium',
    message: '即将在知识库中创建新文档',
    paramSummary: (params) =>
      `标题：${(params.title || '').slice(0, 60)}，内容 ${String(params.content || '').length} 字`,
  },
  update_document: {
    riskLevel: 'medium',
    message: '即将更新文档内容（产生新版本，历史保留）',
    paramSummary: (params) =>
      `文档ID：${params.documentId}，新内容 ${String(params.content || '').length} 字`,
  },
  update_document_meta: {
    riskLevel: 'medium',
    message: '即将修改文档元信息（标签/标题/描述，不改动正文）',
    paramSummary: (params) => {
      const parts: string[] = [`文档ID：${params.documentId}`];
      if (params.title !== undefined) parts.push(`标题→${params.title}`);
      if (params.description !== undefined) parts.push('描述');
      if (params.tags !== undefined)
        parts.push(`标签→[${(params.tags as string[]).join('、') || '清空'}]`);
      return parts.join('，');
    },
  },
  delete_document: {
    riskLevel: 'high',
    message: '即将删除文档（含全部版本与向量数据，不可恢复）',
    paramSummary: (params) =>
      `文档ID：${params.documentId}${params.title ? `，标题：${params.title}` : ''}`,
  },
  restore_document_version: {
    riskLevel: 'high',
    message: '即将把文档恢复到历史版本（以旧内容生成新版本，历史保留）',
    paramSummary: (params) =>
      `版本ID：${params.versionId}${params.documentTitle ? `，文档：${params.documentTitle}` : ''}`,
  },

  // ---------------- 知识源/知识库维护工具（第 2 批） ----------------
  // 按"增删改一律确认"规则：add/delete/sync/rebuild 需确认，
  // 只读工具（list_knowledge_sources / get_knowledge_status）不入本表即免确认。
  add_knowledge_source: {
    riskLevel: 'medium',
    message: '即将添加 Web 爬取知识源（会发起网络爬取并把内容写入知识库）',
    paramSummary: (params) =>
      `名称：${(params.name || '').slice(0, 50)}，URL：${String(params.url || '').slice(0, 80)}`,
  },
  delete_knowledge_source: {
    riskLevel: 'high',
    message: '即将删除知识源（其下已爬取的页面与向量数据一并删除，不可恢复）',
    paramSummary: (params) =>
      `知识源ID：${params.sourceId}${params.name ? `，名称：${params.name}` : ''}`,
  },
  sync_knowledge_source: {
    riskLevel: 'medium',
    message: '即将触发知识源同步（爬取新内容入库，长任务）',
    paramSummary: (params) =>
      `知识源ID：${Array.isArray(params.sourceIds) ? params.sourceIds.join('、') : params.sourceIds}`,
  },
  rebuild_knowledge_index: {
    riskLevel: 'high',
    message: '即将全量重建向量索引（所有文档重新嵌入，耗时较长）',
    paramSummary: () => '全量重建知识库向量索引',
  },

  // ---------------- 设置域/收藏工具（第 3 批） ----------------
  // get_system_status / query_evaluation_stats / list_favorite_documents 为只读，免确认。
  switch_model: {
    riskLevel: 'medium',
    message: '即将切换全局对话模型（所有端同步生效）',
    paramSummary: (params) => `目标模型：${params.modelId}`,
  },
  toggle_feature: {
    riskLevel: 'medium',
    message: '即将切换功能开关全局默认（未自定义过该开关的设备自动跟随）',
    paramSummary: (params) =>
      `功能：${params.feature}，目标状态：${params.enabled ? '开启' : '关闭'}`,
  },
  toggle_document_favorite: {
    riskLevel: 'low',
    message: '即将收藏/取消收藏 AI 生成文档',
    paramSummary: (params) =>
      `${params.favorited ? '收藏' : '取消收藏'}：${params.title ? `《${String(params.title).slice(0, 50)}》` : params.key}`,
  },

  // ---------------- 三大外部 API 工具：均需要用户确认 ----------------
  // send_notification 会向第三方/用户发送消息，存在打扰风险，标记为 medium。
  // 两阶段交付升级：确认卡展示"最终组装预览"——用户确认的是真实将发出的
  // 内容（含附件清单与正文预览），而非工具参数摘要。此时 send_notification
  // 的调用已是登记语义，用户确认的就是登记动作本身。
  send_notification: {
    riskLevel: 'medium',
    message: '即将登记交付计划（本轮回复结束后统一发送），请确认',
    paramSummary: (params) => {
      const channel = params.channel || '?';
      const recipients = Array.isArray(params.recipients)
        ? params.recipients.join(', ')
        : '';
      const target =
        params.channel === 'webhook' ? params.webhookUrl : recipients;
      // 附件清单：展示模型引用的每个附件（fc:// 或外链），用户可核对
      // "邮件里到底有什么"——旧摘要只显示收件人和标题，附件缺失无从发现
      const attachments = Array.isArray(params.attachments)
        ? params.attachments
            .map(
              (a: { filename?: string; url?: string }) =>
                a?.filename || String(a?.url || '').slice(0, 40),
            )
            .filter(Boolean)
        : [];
      const attachLine =
        attachments.length > 0
          ? `，附件（${attachments.length}）：${attachments.slice(0, 5).join('、')}${attachments.length > 5 ? ' 等' : ''}`
          : '';
      // 正文预览：截前 120 字，用户可粗核对内容与预期一致
      const contentPreview = String(params.content || '')
        .replace(/\s+/g, ' ')
        .slice(0, 120);
      return (
        `通道：${channel}${target ? `，目标：${String(target).slice(0, 80)}` : ''}` +
        `，标题：${(params.title || '').slice(0, 40)}${attachLine}` +
        (contentPreview ? `，正文预览：${contentPreview}…` : '')
      );
    },
  },
  // query_database 即便是只读 SELECT，也涉及外部业务数据，标记为 low（轻量提示）
  query_database: {
    riskLevel: 'low',
    message: '即将执行数据库查询',
    paramSummary: (params) => {
      const sql = (params.sql || '').replace(/\s+/g, ' ').trim();
      return `${params.purpose ? `用途：${params.purpose}；` : ''}SQL：${sql.slice(0, 120)}`;
    },
  },
  // mcp_proxy 调用外部 MCP Server，可能执行写操作（如创建文件、提交 PR），标记为 high
  mcp_proxy: {
    riskLevel: 'high',
    message: '即将调用 MCP 外部工具，可能产生副作用',
    paramSummary: (params) =>
      `${params.server}.${params.tool}（${JSON.stringify(params.arguments || {}).slice(0, 100)}）`,
  },
};

/**
 * 扁平化 MCP 工具（mcp_<server>_<tool>）的确认策略：与 mcp_proxy 同为 high——
 * 外部 MCP Server 可能执行写操作，扁平化只是换了调用形态，风险等级不变。
 * requiresConfirmation 对静态表未命中但带 mcp_ 前缀的工具走此兜底配置。
 */
const FLAT_MCP_CONFIRMATION = {
  riskLevel: 'high' as const,
  message: '即将调用 MCP 外部工具，可能产生副作用',
  paramSummary: (params: unknown) =>
    `参数：${JSON.stringify(params ?? {}).slice(0, 120)}`,
};

/**
 * 判断工具是否需要人工确认
 * @param toolName 工具名称
 * @param params 工具参数（用于 actionFilter 过滤）
 */
export function requiresConfirmation(toolName: string, params?: any): boolean {
  // 先查静态表：mcp_proxy 等显式配置的工具必须走静态表（保留其 actionFilter 语义）
  const config = CONFIRMATION_CONFIG[toolName];
  if (config) {
    // 如果配置了 actionFilter，只有匹配的操作才需要确认
    if (config.actionFilter && params?.action) {
      return config.actionFilter.includes(params.action);
    }
    return true;
  }
  // 扁平化 MCP 工具（mcp_<server>_<tool>）：动态注册不入静态表，按前缀兜底确认
  if (toolName.startsWith('mcp_')) return true;
  return false;
}

/**
 * 获取工具的确认配置
 */
export function getConfirmationConfig(toolName: string) {
  // 先查静态表：mcp_proxy 命中静态配置，保留其精确 paramSummary（不降级为通用 JSON 摘要）
  const config = CONFIRMATION_CONFIG[toolName];
  if (config) return config;
  // 扁平化 MCP 工具兜底配置（与 requiresConfirmation 的前缀分支配套）
  if (toolName.startsWith('mcp_')) return FLAT_MCP_CONFIRMATION;
  return null;
}

/**
 * 生成确认请求 ID
 */
function generateConfirmationId(): string {
  return `confirm_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
}

/**
 * 请求用户确认
 * 返回 Promise（含确认ID），用户确认后 resolve(true)，拒绝后 resolve(false)
 * 超时后 resolve(false)
 *
 * @param ownerUserId 数据归属用户：决定多端广播（/chat/events）分发给谁，
 *                    未传视为 'default'（未登录场景）
 */
export function requestConfirmation(
  toolName: string,
  params: any,
  ownerUserId = 'default',
): Promise<boolean> & { confirmationId: string } {
  // 统一走 getConfirmationConfig：扁平化 MCP 工具（mcp_<server>_<tool>）不在静态表里，
  // 若只查 CONFIRMATION_CONFIG 会拿到 undefined 而直接放行——与 requiresConfirmation
  // 的 true 判定矛盾，导致"破坏性 MCP 写操作绕过人工确认"。兜底配置必须在这里生效。
  const config = getConfirmationConfig(toolName);

  const id = generateConfirmationId();
  const promise = new Promise<boolean>((resolve) => {
    if (!config) {
      resolve(true);
      return;
    }

    const paramsSummary = config.paramSummary(params);

    const pending: PendingConfirmation = {
      id,
      toolName,
      params,
      paramsSummary,
      riskLevel: config.riskLevel,
      message: config.message,
      resolve,
      createdAt: new Date(),
      ownerUserId,
    };

    pendingConfirmations.set(id, pending);

    logger.info('人工确认：创建确认请求', {
      module: 'HumanInTheLoop',
      confirmationId: id,
      toolName,
      riskLevel: config.riskLevel,
      paramsSummary,
    });

    // 多端广播：把确认请求推给该用户的所有在线端（桌面 + 移动）。
    // 流内的 sendConfirmationRequest 仍由调用方负责（那条流本身就在收），
    // 前端按 confirmation id 幂等去重，双投递不会弹两个框。
    publishHITLEvent({
      kind: 'hitl',
      ownerUserId,
      at: Date.now(),
      payload: {
        type: 'confirmation_request',
        id,
        toolName,
        paramsSummary,
        riskLevel: config.riskLevel,
        message: config.message,
      },
    });

    // 飞书双通道：如果配置了 HITL 接收人，并行推送飞书卡片
    // 失败不影响 Web 端正常审批流程
    void sendFeishuConfirmationCard(
      id,
      toolName,
      config.riskLevel,
      config.message,
      paramsSummary,
    ).then((result) => {
      if (result && pendingConfirmations.has(id)) {
        const entry = pendingConfirmations.get(id)!;
        entry.feishuMessageId = result.messageId;
      }
    });

    // 超时自动拒绝
    setTimeout(() => {
      const entry = pendingConfirmations.get(id);
      if (entry) {
        pendingConfirmations.delete(id);
        entry.resolve(false);
        recordRecentlyResolved(entry.ownerUserId, id, false, 'timeout');
        metrics.hitlResolved.inc({ action: 'timeout', source: 'web' });
        // 超时也要广播：其他端（移动/桌面）弹窗还挂着，收到后关闭
        publishHITLEvent({
          kind: 'hitl',
          ownerUserId: entry.ownerUserId,
          at: Date.now(),
          payload: {
            type: 'confirmation_resolved',
            id,
            confirmed: false,
            source: 'timeout',
          },
        });
        logger.info('人工确认：确认请求超时，自动拒绝', {
          module: 'HumanInTheLoop',
          confirmationId: id,
          toolName,
        });
      }
    }, CONFIRMATION_TIMEOUT_MS);
  });

  // 将 confirmationId 挂载到 Promise 上，方便调用方获取
  (promise as any).confirmationId = id;
  return promise as Promise<boolean> & { confirmationId: string };
}

/**
 * 关联 Web 端 SSE Response 到指定的 confirmation
 *
 * 调用时机：tools/index.ts 在调用 requestConfirmation 后立即调用此函数。
 * 用途：飞书侧或超时被解决时，能通过 SSE 推 confirmation_resolved 通知 Web 关闭弹窗。
 *
 * 之所以不放进 requestConfirmation 的入参，是为了让 HITL 模块对前端响应类型的依赖
 * 仅限于这一个可选注入点，保持单测可控。
 */
export function attachSseResponseToConfirmation(
  confirmationId: string,
  res: Response,
): void {
  const pending = pendingConfirmations.get(confirmationId);
  if (pending) {
    pending.sseRes = res;
  }
}

/**
 * 处理用户确认响应
 * @param confirmationId 确认请求 ID
 * @param confirmed 是否确认
 * @param source 审批来源（web/feishu），决定是否反向更新另一端的卡片状态
 * @returns 是否成功处理
 */
export function handleConfirmationResponse(
  confirmationId: string,
  confirmed: boolean,
  source: 'web' | 'feishu' = 'web',
): boolean {
  const pending = pendingConfirmations.get(confirmationId);
  if (!pending) {
    logger.warn('人工确认：未找到确认请求', {
      module: 'HumanInTheLoop',
      confirmationId,
    });
    return false;
  }

  pendingConfirmations.delete(confirmationId);
  pending.resolve(confirmed);

  // 记录到"最近已解决"表：SSE 重连回放用。生产案例（2026-11-20）：手机弹框 →
  // 切飞书确认 → 手机错过 resolved 广播 → 回 App 旧弹框永远挂着。
  // 只回放 pending 不够——resolved 的确认不在 pending 列表里，前端旧弹框没有
  // 任何事件可关。把最近 resolved 的也补推一遍，前端按 id 关闭弹窗（幂等）。
  recordRecentlyResolved(
    pending.ownerUserId,
    confirmationId,
    confirmed,
    source,
  );

  // Prometheus 指标
  metrics.hitlResolved.inc({
    action: confirmed ? 'confirm' : 'reject',
    source,
  });

  // 多端广播：无论哪个端解决（web/feishu），都让该用户所有在线端关闭对应弹窗
  publishHITLEvent({
    kind: 'hitl',
    ownerUserId: pending.ownerUserId,
    at: Date.now(),
    payload: {
      type: 'confirmation_resolved',
      id: confirmationId,
      confirmed,
      source,
    },
  });

  logger.info('人工确认：用户响应', {
    module: 'HumanInTheLoop',
    confirmationId,
    toolName: pending.toolName,
    confirmed,
    source,
  });

  // 飞书侧审批 → 通过 SSE 反向通知 Web 端关闭那个还在等待的弹窗
  // Web 侧审批不需要推（因为弹窗是用户自己点击关闭的）
  if (source === 'feishu' && pending.sseRes) {
    try {
      sendConfirmationResolved(pending.sseRes, {
        id: confirmationId,
        confirmed,
        source: 'feishu',
      });
    } catch (e: any) {
      logger.warn('SSE 推送 confirmation_resolved 失败', {
        module: 'HumanInTheLoop',
        confirmationId,
        error: e.message,
      });
    }
  }

  // 双通道协同：如果 Web 端先确认，且飞书卡片已发出，则反向更新飞书卡片
  // 避免飞书侧用户看到一张永远停在"待审批"的死卡片
  if (source === 'web' && pending.feishuMessageId) {
    void updateFeishuHITLCard(
      pending.feishuMessageId,
      pending.toolName,
      confirmed,
      'Web 端用户',
    ).catch((e) => {
      logger.warn('双通道：反向更新飞书卡片失败', {
        module: 'HumanInTheLoop',
        confirmationId,
        error: e.message,
      });
    });
  }

  return true;
}

/**
 * 获取确认请求关联的飞书消息 ID（供 feishu-event.controller 在飞书侧确认后更新卡片）
 * 由于 handleConfirmationResponse 调用后会删除 entry，所以需要在调用前先取一次
 */
export function getFeishuMessageIdForConfirmation(
  confirmationId: string,
): string | undefined {
  return pendingConfirmations.get(confirmationId)?.feishuMessageId;
}

/**
 * 获取待确认请求的信息（用于 SSE 推送）
 */
export function getPendingConfirmationInfo(confirmationId: string) {
  const pending = pendingConfirmations.get(confirmationId);
  if (!pending) return null;

  return {
    id: pending.id,
    toolName: pending.toolName,
    paramsSummary: pending.paramsSummary,
    riskLevel: pending.riskLevel,
    message: pending.message,
  };
}

/**
 * 列出某用户所有未过期的待确认请求（用于 /chat/events 新连接回放）
 *
 * 为什么需要回放：SSE 无历史回放能力，移动端切后台时 /chat/events 断开，
 * 断开窗口内广播的 confirmation_request 在重连后无法补收，弹窗就丢了。
 * EventSource 自动重连成功后，把当前仍挂起的确认请求补推一遍即可弥补。
 */
export function listPendingConfirmationsForUser(userId: string): Array<{
  id: string;
  toolName: string;
  paramsSummary: string;
  riskLevel: 'low' | 'medium' | 'high';
  message: string;
}> {
  const now = Date.now();
  const result: Array<{
    id: string;
    toolName: string;
    paramsSummary: string;
    riskLevel: 'low' | 'medium' | 'high';
    message: string;
  }> = [];
  for (const pending of pendingConfirmations.values()) {
    if (pending.ownerUserId !== userId) continue;
    // 过滤已超时但定时器尚未触发清理的条目（理论窗口极小，防御性跳过）
    if (now - pending.createdAt.getTime() >= CONFIRMATION_TIMEOUT_MS) continue;
    result.push({
      id: pending.id,
      toolName: pending.toolName,
      paramsSummary: pending.paramsSummary,
      riskLevel: pending.riskLevel,
      message: pending.message,
    });
  }
  return result;
}

// ==================== 最近已解决确认记录（SSE 重连回放用） ====================

/** 最近已解决确认条目 */
interface RecentlyResolvedEntry {
  /** 确认请求 ID */
  id: string;
  /** 是否确认（false = 拒绝/超时） */
  confirmed: boolean;
  /** 解决来源（web/feishu/timeout） */
  source: string;
  /** 解决时间戳 */
  resolvedAt: number;
}

/** 最近已解决确认：ownerUserId → entries（按解决时间升序） */
const recentlyResolvedConfirmations = new Map<
  string,
  RecentlyResolvedEntry[]
>();

/** 最近已解决记录保留时长：与 CONFIRMATION_TIMEOUT_MS 对齐再放宽一档，
 *  保证"确认后 10 分钟内任意时刻重连"都能收到回放 */
const RECENT_RESOLVED_RETENTION_MS = 15 * 60 * 1000;

/** 单用户最多保留的 resolved 记录数：防异常风暴撑爆内存 */
const MAX_RECENT_RESOLVED_PER_USER = 50;

/**
 * 记录一次确认解决（确认/拒绝/超时）
 * @param ownerUserId 确认请求归属用户
 * @param id 确认请求 ID
 * @param confirmed 是否确认
 * @param source 解决来源
 */
function recordRecentlyResolved(
  ownerUserId: string,
  id: string,
  confirmed: boolean,
  source: string,
): void {
  const list = recentlyResolvedConfirmations.get(ownerUserId) ?? [];
  list.push({ id, confirmed, source, resolvedAt: Date.now() });
  // 容量上限：超出时丢最旧的
  if (list.length > MAX_RECENT_RESOLVED_PER_USER) {
    list.splice(0, list.length - MAX_RECENT_RESOLVED_PER_USER);
  }
  recentlyResolvedConfirmations.set(ownerUserId, list);
}

/**
 * 列出某用户最近的已解决确认（用于 /chat/events 新连接回放关闭旧弹窗）
 *
 * 为什么需要：只回放 pending 不够——飞书/超时解决的确认已从 pending 列表
 * 移除，错过 resolved 广播的端（切后台）重连后旧弹框没有任何事件可关。
 * 把最近 resolved 的补推一遍，前端按 id 幂等关闭。
 *
 * @param userId 用户 ID
 * @param sinceMs 只返回最近 N 毫秒内解决的（调用方传 0 取全部保留期内的）
 */
export function listRecentlyResolvedForUser(
  userId: string,
): Array<{ id: string; confirmed: boolean; source: string }> {
  const now = Date.now();
  const list = recentlyResolvedConfirmations.get(userId);
  if (!list) return [];
  // 惰性清理过期条目
  const fresh = list.filter(
    (e) => now - e.resolvedAt < RECENT_RESOLVED_RETENTION_MS,
  );
  if (fresh.length === 0) {
    recentlyResolvedConfirmations.delete(userId);
    return [];
  }
  recentlyResolvedConfirmations.set(userId, fresh);
  return fresh.map(({ id, confirmed, source }) => ({ id, confirmed, source }));
}

/**
 * 注册自定义工具的确认配置
 */
export function registerConfirmationConfig(
  toolName: string,
  config: {
    riskLevel: 'low' | 'medium' | 'high';
    message: string;
    paramSummary: (params: any) => string;
  },
): void {
  CONFIRMATION_CONFIG[toolName] = config;
  logger.info('人工确认：注册工具确认配置', {
    module: 'HumanInTheLoop',
    toolName,
    riskLevel: config.riskLevel,
  });
}

// ==================== 飞书双通道审批（B2/B3） ====================

/** 飞书 HITL 确认卡片：审批结果值 */
function buildHITLButtons(confirmationId: string) {
  return [
    {
      text: '✅ 确认执行',
      value: { action: 'confirm', confirmation_id: confirmationId },
      type: 'primary' as const,
    },
    {
      text: '❌ 拒绝',
      value: { action: 'reject', confirmation_id: confirmationId },
      type: 'danger' as const,
    },
  ];
}

/**
 * 向飞书发送 HITL 确认卡片
 * 失败时静默降级（仅记录日志），不影响 Web 端审批
 */
async function sendFeishuConfirmationCard(
  confirmationId: string,
  toolName: string,
  riskLevel: string,
  message: string,
  paramsSummary: string,
): Promise<{ messageId: string } | null> {
  const hitlUser = process.env.NOTIFY_FEISHU_HITL_USER;
  if (!hitlUser) {
    // 未配置飞书 HITL 接收人，跳过
    return null;
  }

  try {
    const card = buildCardJson({
      title: `🔐 操作确认：${toolName}`,
      content: `${message}\n\n**${riskLevel === 'high' ? '⚠️ 高' : riskLevel === 'medium' ? '⚡ 中' : 'ℹ️ 低'}风险操作**\n\`${paramsSummary}\``,
      headerColor:
        riskLevel === 'high'
          ? 'red'
          : riskLevel === 'medium'
            ? 'yellow'
            : 'blue',
      buttons: buildHITLButtons(confirmationId),
    });

    const idType = detectReceiveIdType(hitlUser);
    const result = await sendCardMessage(hitlUser, idType, card);
    if (!result.success || !result.messageId) {
      logger.warn('飞书 HITL 卡片发送失败', {
        module: 'HumanInTheLoop',
        confirmationId,
        error: result.error,
      });
      return null;
    }

    logger.info('飞书 HITL 卡片已发送', {
      module: 'HumanInTheLoop',
      confirmationId,
      messageId: result.messageId,
    });

    return { messageId: result.messageId };
  } catch (e: any) {
    logger.warn('飞书 HITL 卡片发送异常', {
      module: 'HumanInTheLoop',
      confirmationId,
      error: e.message,
    });
    return null;
  }
}

/**
 * 构建"已处理"卡片 JSON（无副作用，纯函数）
 *
 * 与 updateFeishuHITLCard 的区别：
 *   - updateFeishuHITLCard：异步调 PATCH /im/v1/messages/{id} 更新（Web 端先点时使用）
 *   - buildHITLResolvedCard：纯函数返回 JSON，用于飞书回调的"同步响应"模式
 *
 * 同步响应模式：飞书回调请求的响应 body 直接带 `card` 字段，飞书后端会用这个 JSON
 * 替换用户手机上看到的卡片，**零延迟**生效。比 PATCH 异步更新快几百毫秒到几秒。
 */
export function buildHITLResolvedCard(
  toolName: string,
  confirmed: boolean,
  operator: string,
): Record<string, unknown> {
  const resultIcon = confirmed ? '✅ 已确认' : '❌ 已拒绝';
  const timestamp = new Date().toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
  });
  return buildCardJson({
    title: `🔐 操作确认：${toolName}（已处理）`,
    content: `${resultIcon}\n\n操作者：${operator}\n时间：${timestamp}`,
    headerColor: confirmed ? 'green' : 'grey',
    // 无 buttons，按钮自然消失
  });
}

/**
 * 更新飞书 HITL 卡片状态（B3 卡片状态机）
 *
 * 双向调用：
 *   - 飞书侧点按钮 → feishu-event.controller 调用
 *   - Web 侧点确认 → handleConfirmationResponse 内部反向调用
 *
 * 更新后卡片移除按钮，标题改为"操作结果"，正文显示谁在何时做了什么决定
 */
export async function updateFeishuHITLCard(
  messageId: string,
  toolName: string,
  confirmed: boolean,
  operator: string,
): Promise<void> {
  const resultIcon = confirmed ? '✅ 已确认' : '❌ 已拒绝';
  const timestamp = new Date().toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
  });
  const card = buildCardJson({
    title: `🔐 操作确认：${toolName}（已处理）`,
    content: `${resultIcon}\n\n操作者：${operator}\n时间：${timestamp}`,
    headerColor: confirmed ? 'green' : 'grey',
    // 无 buttons，按钮自然消失
  });

  const result = await updateCard(messageId, card);
  if (!result.success) {
    logger.warn('飞书 HITL 卡片更新失败', {
      module: 'HumanInTheLoop',
      messageId,
      error: result.error,
    });
  }
}
