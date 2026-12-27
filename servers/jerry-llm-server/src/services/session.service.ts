import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThan, Repository } from 'typeorm';
import { ChatHistory } from '../entities/chat-history.entity';
import { Session } from '../entities/session.entity';
import { SessionSummary } from '../entities/session-summary.entity';
import { LlmUsage } from '../entities/llm-usage.entity';
import { MessageFeedback } from '../entities/message-feedback.entity';
import { AutoEvaluation } from '../entities/auto-evaluation.entity';
import { GeneratedDocument } from '../entities/generated-document.entity';
import { logger } from '../fundamentals/logger';
import {
  normalizeFileCardKeys,
  parseStoredFileCardKeys,
  serializeFileCardRefs,
} from '../fundamentals/file-card-refs.js';
import { buildDocumentAccessUrls } from '../fundamentals/document-access-token.js';
import {
  publishChatHistoryEvent,
  publishSessionDeletedEvent,
} from '../fundamentals/chat-event-bus';
import {
  containsRawToolCallFormat,
  suppressRawToolCallBlocks,
} from '../fundamentals/dsml-tool-call';
import { SummaryService } from './summary.service';
import { MemoryService } from './memory.service';

/**
 * 安全反序列化聊天记录的 JSON 列（documentCards / workflowCards / citations / documentFailures / diskActions）
 *
 * 为什么需要：这些列由客户端 POST /chat/history 写入，手工改库、旧版本格式、
 * 异常序列化都可能产生非法 JSON 或非数组值。裸 JSON.parse 一旦抛错，
 * 整个会话的历史加载会 500，用户看不到任何消息；降级为忽略该字段
 * 只损失附加卡片/引用，消息本体仍完整可读。
 *
 * @param value 数据库中的 JSON 字符串（可空）
 * @returns 解析成功且为数组时返回数组，否则返回 undefined
 */
export function safeParseJsonArray(
  value: string | null | undefined,
): unknown[] | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch (error: any) {
    logger.warn('聊天记录 JSON 列反序列化失败，已忽略该字段', {
      module: 'SessionService',
      rawLength: value.length,
      error: error?.message || String(error),
    });
    return undefined;
  }
}

/** 历史消息读边界的统一映射：JSON 列安全反序列化 + 附件占位。
 *
 * 为什么收敛成一个函数：getSessionHistory 有"有文档 / 无文档"两个返回分支，
 * 字段映射若在分支里各写一份，新增字段（如 diskActions）极易只改一处，
 * 表现为"刷新后该字段消失"。统一从这里产出，从结构上杜绝同类漏字段。
 */
function toHistoryMessage(m: ChatHistory) {
  return {
    ...m,
    attachments: [] as any[],
    documentCards: safeParseJsonArray(m.documentCards),
    workflowCards: safeParseJsonArray(m.workflowCards),
    citations: safeParseJsonArray(m.citations),
    documentFailures: safeParseJsonArray(m.documentFailures),
    diskActions: safeParseJsonArray(m.diskActions),
  };
}

@Injectable()
export class SessionService {
  constructor(
    @InjectRepository(ChatHistory)
    private chatHistoryRepository: Repository<ChatHistory>,
    @InjectRepository(Session)
    private sessionRepository: Repository<Session>,
    @InjectRepository(SessionSummary)
    private sessionSummaryRepository: Repository<SessionSummary>,
    @InjectRepository(LlmUsage)
    private llmUsageRepository: Repository<LlmUsage>,
    @InjectRepository(MessageFeedback)
    private messageFeedbackRepository: Repository<MessageFeedback>,
    @InjectRepository(AutoEvaluation)
    private autoEvaluationRepository: Repository<AutoEvaluation>,
    @InjectRepository(GeneratedDocument)
    private generatedDocumentRepository: Repository<GeneratedDocument>,
    private readonly summaryService: SummaryService,
    private readonly memoryService: MemoryService,
  ) {}

  // 保存对话记录
  /**
   * 会话归属校验（IDOR 防护）。
   *
   * 语义：
   *   - userId 缺省：内部可信调用（飞书入站、定时任务、Agent 工具），跳过校验；
   *   - 会话不存在：返回 null，调用方按"新会话"继续创建；
   *   - 会话存在但归属不符：抛 403，绝不允许读写他人会话。
   *
   * 历史数据的 userId 可能为空（早期未登录阶段），统一归入 default 命名空间。
   */
  private async assertSessionOwnership(
    sessionId: string,
    userId?: string,
  ): Promise<Session | null> {
    if (!userId) return null;
    const session = await this.sessionRepository.findOne({
      where: { sessionId },
    });
    if (!session) return null;
    const owner = session.userId || 'default';
    if (String(owner) !== String(userId)) {
      logger.warn('会话归属校验失败，已拒绝访问', {
        module: 'SessionService',
        sessionId,
        userId,
      });
      throw new ForbiddenException('无权访问该会话');
    }
    return session;
  }

  /**
   * 公开入口预检：SSE 等长流程在写响应头之前先确认会话归属，
   * 避免越权请求占用流式连接。
   */
  async ensureSessionAccess(sessionId: string, userId?: string): Promise<void> {
    await this.assertSessionOwnership(sessionId, userId);
  }

  /**
   * 保存一条聊天记录。
   *
   * @param messageKey 幂等键（可选，放在最后避免打乱既有位置参数）。
   *   同一会话下同一逻辑消息在重试 / 多副本下复用同一值，由
   *   (sessionId, messageKey) 唯一索引兜底，重复提交只富化不插入。
   *   不传时保持旧的"查最后一条"去重逻辑，兼容旧客户端。
   */
  async saveChatHistory(
    sessionId: string,
    role: string,
    content: string,
    userId: string = 'default',
    documentCards?: unknown[],
    source: 'web' | 'feishu' = 'web',
    workflowCards?: unknown[],
    citations?: unknown[],
    documentFailures?: unknown[],
    diskActions?: unknown[],
    messageKey?: string,
    /**
     * 本轮生成的文件卡片（可选，放在最后避免打乱既有位置参数）。
     * 传入数组（含空数组）时解析为文档 key 列表写入 chat_history.fileCards，
     * 用于历史加载时把文档精确归属到这条 assistant 消息；不传保持 NULL 兼容旧行为。
     */
    fileCards?: unknown[],
  ) {
    logger.debug('保存聊天记录', {
      module: 'SessionService',
      sessionId,
      role,
      contentLength: content.length,
    });

    // ==================== 写边界 sanitize（出口契约兜底） ====================
    // 为什么需要：即使上游某条路径（非流式 / 回退 / 未来新增路径）漏掉抑制，
    // 原始 DSML 控制标签也不得入库——污染行一旦入库，所有读取历史的端
    // （Web / 手机端 / 飞书）都会持续渲染泄漏文本。
    // 放在幂等比对之前：保证同一条回复的"污染版 / 干净版"被判为重复，
    // 避免因 sanitize 时机差异插入两条几乎相同的消息。
    if (role === 'assistant' && containsRawToolCallFormat(content)) {
      const suppressed = suppressRawToolCallBlocks(content);
      logger.warn('聊天记录写边界：抑制文本协议工具调用块', {
        module: 'SessionService',
        sessionId,
        capturedLength: suppressed.captured.length,
      });
      content = suppressed.safeText;
    }

    // ==================== 幂等保护 ====================
    // 为什么需要：助手回复已改为服务端在 SSE 流结束后自动落库（ChatController 回调），
    // 但旧版客户端 / 工作流卡片富化保存仍会 POST /chat/history 提交同一条内容，
    // 前端保存重试也可能造成重复提交。
    //
    // 两条通道：
    //   ① 携带 messageKey（新客户端）：以 (sessionId, messageKey) 唯一索引为准，
    //      写入走 INSERT ... ON DUPLICATE KEY UPDATE（无变更自赋值），数据库原子去重；
    //      重复提交读回既有行后只补富化字段、不插入。
    //   ② 未携带 messageKey（旧客户端）：保持原有"与会话最后一条同角色同内容视为重复"，
    //      兼容不传 key 的历史客户端，行为与改造前一致。
    const enrichPayload = {
      sessionId,
      role,
      source,
      userId,
      workflowCards,
      citations,
      documentFailures,
      diskActions,
      fileCards,
    };

    // 会话归属校验（IDOR 防护）：必须在写入任何消息之前完成，
    // 避免消息已写进他人会话之后才发现越权（数据已被污染）。
    // 会话不存在时返回 null，继续走下方"新会话"创建逻辑。
    const session = await this.assertSessionOwnership(sessionId, userId);

    // 旧通道（无幂等键）：保持"与会话最后一条同角色同内容视为重复"的兼容语义。
    // 新客户端统一携带 messageKey，由下方数据库唯一索引原子去重，不再走此查询。
    if (!messageKey) {
      const lastMessage = await this.chatHistoryRepository.findOne({
        where: { sessionId },
        order: { id: 'DESC' },
      });
      if (
        lastMessage &&
        lastMessage.role === role &&
        lastMessage.content === content
      ) {
        return this.enrichExistingChatHistory(lastMessage, enrichPayload);
      }
    }

    const chatHistory = this.chatHistoryRepository.create({
      userId,
      sessionId,
      role,
      content,
      // documentCards 以 JSON 字符串形式持久化，仅 user 消息携带
      documentCards:
        documentCards && documentCards.length > 0
          ? JSON.stringify(documentCards)
          : null,
      // workflowCards 以 JSON 字符串形式持久化，仅 assistant 消息携带（工作流执行摘要）
      workflowCards:
        workflowCards && workflowCards.length > 0
          ? JSON.stringify(workflowCards)
          : null,
      // citations 以 JSON 字符串形式持久化，仅 assistant 消息携带（可验证生成的引用来源）
      citations:
        citations && citations.length > 0 ? JSON.stringify(citations) : null,
      // documentFailures 以 JSON 字符串形式持久化，仅 assistant 消息携带（文档生成失败回执）
      documentFailures:
        documentFailures && documentFailures.length > 0
          ? JSON.stringify(documentFailures)
          : null,
      // diskActions 以 JSON 字符串形式持久化，仅 assistant 消息携带（磁盘分析入口卡片）
      diskActions:
        diskActions && diskActions.length > 0
          ? JSON.stringify(diskActions)
          : null,
      // fileCards 以 { key } 引用列表持久化，仅 assistant 消息携带；
      // undefined 保持 NULL（旧链路/飞书兼容），数组（含空数组）表示显式归属
      fileCards:
        role === 'assistant' && fileCards !== undefined
          ? serializeFileCardRefs(fileCards)
          : null,
      // 幂等键：仅新客户端会传；未传时保持 NULL，不参与唯一索引去重
      messageKey: messageKey ?? null,
    });
    let savedHistory: ChatHistory;
    if (messageKey) {
      // 幂等写入交给数据库唯一索引（(sessionId, messageKey)）：
      // INSERT ... ON DUPLICATE KEY UPDATE 只做无变更的自赋值，重复提交既不插入也不抛错。
      // 相比"先查后插 + catch ER_DUP_ENTRY 再重查"，既没有 check-then-act 竞态，
      // 也不会把正常的"重复提交"分支塞进异常处理里。
      const insertResult = await this.chatHistoryRepository
        .createQueryBuilder()
        .insert()
        .into(ChatHistory)
        .values(chatHistory)
        .orUpdate(['messageKey'])
        .execute();

      // 唯一索引保证此刻必有一行：新插入或既有行，统一读回真实落库记录。
      const persisted = await this.chatHistoryRepository.findOneOrFail({
        where: { sessionId, messageKey },
      });

      // MySQL：新插入 affectedRows=1，命中唯一键且自赋值无变更时为 0
      const inserted = Number(insertResult.raw?.affectedRows) === 1;
      if (!inserted) {
        logger.debug('聊天记录幂等键命中（唯一索引去重），走富化分支', {
          module: 'SessionService',
          sessionId,
          role,
          messageKey,
        });
        return this.enrichExistingChatHistory(persisted, enrichPayload);
      }
      savedHistory = persisted;
    } else {
      savedHistory = await this.chatHistoryRepository.save(chatHistory);
    }

    // 会话已在归属校验阶段读取：不存在则创建，存在则仅刷新 updatedAt
    if (!session) {
      // 创建新会话
      const newSession = this.sessionRepository.create({
        sessionId,
        title: content.substring(0, 50),
        userId,
      });
      await this.sessionRepository.save(newSession);
    } else {
      // 更新会话的 updatedAt
      await this.sessionRepository.update(
        { sessionId },
        { updatedAt: new Date() },
      );
    }

    // 异步检查并更新摘要和记忆（不阻塞主流程）
    if (role === 'assistant') {
      this.summaryService
        .checkAndUpdateSummary(sessionId, userId)
        .catch(() => {});
      this.memoryService
        .checkAndExtractMemories(sessionId, userId)
        .catch(() => {});
    }

    // 发布实时事件：通知该用户的 Web 端有新消息落库（替代轮询为主路径）
    publishChatHistoryEvent({
      ownerUserId: userId,
      sessionId,
      role,
      source,
      at: Date.now(),
    });

    return savedHistory;
  }

  /**
   * 对已存在的同一条逻辑消息做富化（只补缺失字段，不插入）。
   *
   * 为什么单遍检查再单次 save：一次回复可能同时携带多类富化（工作流卡片 /
   * 引用 / 失败回执 / 磁盘卡片），逐字段 save 既低效，且请求间并发时旧快照
   * 会覆盖先写者刚补的字段。单遍单存让同一请求内的所有富化原子生效。
   *
   * @param existing 已命中的聊天记录（幂等键命中或并发唯一键冲突后重新查出）
   * @param payload 本次请求携带的富化字段与广播所需上下文
   * @returns 富化后的记录（与 existing 为同一对象引用）
   */
  private async enrichExistingChatHistory(
    existing: ChatHistory,
    payload: {
      sessionId: string;
      role: string;
      source: 'web' | 'feishu';
      userId: string;
      workflowCards?: unknown[];
      citations?: unknown[];
      documentFailures?: unknown[];
      diskActions?: unknown[];
      fileCards?: unknown[];
    },
  ): Promise<ChatHistory> {
    let enriched = false;
    if (
      payload.workflowCards &&
      payload.workflowCards.length > 0 &&
      !existing.workflowCards
    ) {
      existing.workflowCards = JSON.stringify(payload.workflowCards);
      enriched = true;
    }
    if (
      payload.citations &&
      payload.citations.length > 0 &&
      !existing.citations
    ) {
      existing.citations = JSON.stringify(payload.citations);
      enriched = true;
    }
    if (
      payload.documentFailures &&
      payload.documentFailures.length > 0 &&
      !existing.documentFailures
    ) {
      existing.documentFailures = JSON.stringify(payload.documentFailures);
      enriched = true;
    }
    if (
      payload.diskActions &&
      payload.diskActions.length > 0 &&
      !existing.diskActions
    ) {
      existing.diskActions = JSON.stringify(payload.diskActions);
      enriched = true;
    }
    if (payload.fileCards !== undefined) {
      const incomingKeys = normalizeFileCardKeys(payload.fileCards);
      const existingKeys = parseStoredFileCardKeys(existing.fileCards) ?? [];
      // 已有非空归属时不被空请求覆盖；首次写入（含 "[]"）或补齐缺失卡片时更新
      if (
        existing.fileCards == null ||
        (incomingKeys.length > 0 && existingKeys.length === 0)
      ) {
        existing.fileCards = JSON.stringify(
          incomingKeys.map((key) => ({ key })),
        );
        enriched = true;
      }
    }
    if (enriched) {
      await this.chatHistoryRepository.save(existing);
      // 富化字段落库后同样广播一次：服务端自动落库触发的那次刷新发生在富化之前，
      // 不广播的话工作流卡片/引用要等下一次轮询才会出现（表现为闪一下消失）
      publishChatHistoryEvent({
        ownerUserId: existing.userId || payload.userId,
        sessionId: payload.sessionId,
        role: payload.role,
        source: payload.source,
        at: Date.now(),
      });
    }
    return existing;
  }

  // 获取会话历史
  async getSessionHistory(sessionId: string, userId?: string) {
    // 公开入口必须带 userId（Controller 统一传入）；内部调用省略即信任
    await this.assertSessionOwnership(sessionId, userId);
    const messages = await this.chatHistoryRepository.find({
      where: { sessionId },
      order: { createdAt: 'ASC' },
    });

    // 读边界 sanitize（免迁移修复历史污染行）：已入库的 assistant 消息可能含
    // 原始 DSML 控制标签（出口契约兜底上线前产生），读取时统一抑制。
    // 仅修改返回的内存对象，不回写数据库。
    for (const m of messages) {
      if (m.role === 'assistant' && containsRawToolCallFormat(m.content)) {
        m.content = suppressRawToolCallBlocks(m.content).safeText;
      }
    }

    // 关联 generated_document：新数据按 chat_history.fileCards 显式归属，
    // 存量数据（fileCards 为 NULL）才按时间兜底，保证重启/刷新后文件卡片不丢失且不串轮次
    const now = new Date();
    const docs = await this.generatedDocumentRepository.find({
      where: { sessionId, expiresAt: MoreThan(now) },
      order: { createdAt: 'ASC' },
    });

    // 两个分支共用同一份映射，避免新增字段只改一处导致"刷新后字段消失"
    const enriched = messages.map(toHistoryMessage);
    if (docs.length === 0) return enriched;

    const buildAttachment = (doc: (typeof docs)[number]) => ({
      key: doc.key,
      filename: doc.filename,
      format: doc.format,
      sizeBytes: Number(doc.sizeBytes),
      ...buildDocumentAccessUrls(doc.key, doc.userId),
      expiresAt: doc.expiresAt.getTime(),
      favorited: doc.favorited,
    });

    const docByKey = new Map(docs.map((doc) => [doc.key, doc]));
    const claimedKeys = new Set<string>();

    // 1) 显式归属：assistant 消息落库时已记录本轮生成的文档 key（"[]" 表示确认无文档）
    for (let idx = 0; idx < messages.length; idx++) {
      const m = messages[idx];
      if (m.role !== 'assistant') continue;
      const keys = parseStoredFileCardKeys(m.fileCards);
      if (keys === undefined) continue;
      for (const key of keys) {
        const doc = docByKey.get(key);
        if (!doc) continue;
        enriched[idx].attachments.push(buildAttachment(doc));
        claimedKeys.add(key);
      }
    }

    // 2) 存量兼容：旧行的 fileCards 为 NULL，没有归属信息。
    // 文档落盘后紧接着保存的那条 assistant 才是本轮回复，因此取 docTime 之后最早的
    // 旧 assistant；若之后没有，则归给 docTime 之前最近一条。
    // 旧实现取"docTime + 60 秒内最后一条"，下一轮回复落在窗口内时会把上一轮文档吸走。
    const legacyDocs = docs.filter((doc) => !claimedKeys.has(doc.key));
    if (legacyDocs.length === 0) return enriched;
    const legacyAssistants = messages
      .map((m, idx) => ({
        idx,
        role: m.role,
        createdAt: new Date(m.createdAt).getTime(),
        rawFileCards: m.fileCards,
      }))
      .filter((x) => x.role === 'assistant' && x.rawFileCards == null);

    for (const doc of legacyDocs) {
      const docTime = new Date(doc.createdAt).getTime();
      let target = -1;
      for (const a of legacyAssistants) {
        target = a.idx;
        if (a.createdAt >= docTime) break;
      }
      if (target !== -1) {
        enriched[target].attachments.push(buildAttachment(doc));
      }
    }

    return enriched;
  }

  // 获取所有会话
  async getSessions(userId: string = 'default') {
    return this.sessionRepository.find({
      where: { userId },
      order: {
        isPinned: 'DESC',
        updatedAt: 'DESC',
      },
    });
  }

  // 创建新会话
  async createSession(
    sessionId: string,
    title: string,
    userId: string = 'default',
  ) {
    const session = this.sessionRepository.create({
      sessionId,
      title,
      userId,
    });
    return this.sessionRepository.save(session);
  }

  // 获取指定会话
  async getSessionBySessionId(sessionId: string, userId?: string) {
    const session = await this.assertSessionOwnership(sessionId, userId);
    // 传入 userId 时归属校验已读出会话，直接复用；内部调用仍按原逻辑查询
    if (userId) return session;
    return this.sessionRepository.findOne({
      where: { sessionId },
    });
  }

  // 更新会话标题
  async updateSessionTitle(sessionId: string, title: string, userId?: string) {
    const where: any = { sessionId };
    if (userId) {
      where.userId = userId;
    }
    return this.sessionRepository.update(where, { title });
  }

  // 删除会话
  async deleteSession(sessionId: string, userId?: string) {
    // 先校验归属：下方子表只按 sessionId 删除，
    // 若不先确认归属，越权请求会先清空他人消息、再因 where 不匹配留下空会话。
    await this.assertSessionOwnership(sessionId, userId);
    const where: any = { sessionId };
    if (userId) {
      where.userId = userId;
    }
    // 先删除相关的摘要
    await this.sessionSummaryRepository.delete({ sessionId });
    // 删除相关的用量记录
    await this.llmUsageRepository.delete({ sessionId });
    // 删除相关的反馈
    await this.messageFeedbackRepository.delete({ sessionId });
    // 删除相关的自动评估
    await this.autoEvaluationRepository.delete({ sessionId });
    // 再删除相关的聊天记录
    await this.chatHistoryRepository.delete({ sessionId });
    // 最后删除会话
    const result = await this.sessionRepository.delete(where);

    // 发布实时删除事件：正在查看该会话的 Web 端立即感知（飞书 /clear、Web 删除均经过此处）
    publishSessionDeletedEvent({
      ownerUserId: userId || 'default',
      sessionId,
      source: 'web',
    });

    return result;
  }

  // 切换会话置顶状态
  async toggleSessionPin(sessionId: string, userId?: string) {
    const where: any = { sessionId };
    if (userId) {
      where.userId = userId;
    }
    const session = await this.sessionRepository.findOne({ where });
    if (session) {
      session.isPinned = !session.isPinned;
      return this.sessionRepository.save(session);
    }
    return null;
  }

  // 更新会话标签
  async updateSessionTags(sessionId: string, tags: string[], userId?: string) {
    const where: any = { sessionId };
    if (userId) {
      where.userId = userId;
    }
    await this.sessionRepository.update(where, { tags });
    return this.sessionRepository.findOne({ where });
  }

  // 更新会话分类
  async updateSessionCategory(
    sessionId: string,
    category: string,
    userId?: string,
  ) {
    const where: any = { sessionId };
    if (userId) {
      where.userId = userId;
    }
    await this.sessionRepository.update(where, { category });
    return this.sessionRepository.findOne({ where });
  }

  // 按标签查询会话
  async getSessionsByTag(tag: string, userId: string = 'default') {
    const sessions = await this.sessionRepository.find({
      where: { userId },
      order: { isPinned: 'DESC', updatedAt: 'DESC' },
    });
    return sessions.filter((s) => s.tags && s.tags.includes(tag));
  }

  // 按分类查询会话
  async getSessionsByCategory(category: string, userId: string = 'default') {
    return this.sessionRepository.find({
      where: { userId, category },
      order: { isPinned: 'DESC', updatedAt: 'DESC' },
    });
  }

  // 获取所有标签
  async getAllTags(userId: string = 'default'): Promise<string[]> {
    const sessions = await this.sessionRepository.find({ where: { userId } });
    const tagSet = new Set<string>();
    for (const s of sessions) {
      if (s.tags) {
        for (const t of s.tags) {
          tagSet.add(t);
        }
      }
    }
    return [...tagSet];
  }

  // 更新消息
  async updateMessage(id: string, content: string, userId?: string) {
    const messageId = parseInt(id, 10);
    // 消息按 id 定位，需反查所属会话再校验归属（公开入口必须带 userId）
    if (userId) {
      const message = await this.chatHistoryRepository.findOne({
        where: { id: messageId },
      });
      if (message) await this.assertSessionOwnership(message.sessionId, userId);
    }
    return this.chatHistoryRepository.update({ id: messageId }, { content });
  }

  /**
   * 删除消息（用户消息会连同紧随其后的助手回复一起删除）
   *
   * 为什么级联下沉到服务端：
   * 前端删除用户消息时也会删掉对应的 AI 回复，但刚生成的助手消息在客户端持有的是
   * 本地时间戳临时 ID（服务端自增 ID 要等会话刷新后才可用）。刷新前发出的关联删除
   * 会打到不存在的 ID（影响 0 行），刷新后 AI 回复"复活"。
   * 服务端按同会话 id 顺序找到紧随其后的那条消息，若为 assistant 则一并删除，
   * 并放在同一事务里保证原子性，彻底消除客户端临时 ID 的时序问题。
   */
  async deleteMessage(id: string, userId?: string) {
    const messageId = parseInt(id, 10);
    // 非法 ID（如空串/脏值）直接返回空影响，避免 NaN 进入 SQL
    if (!Number.isInteger(messageId) || messageId <= 0) {
      return { affected: 0, raw: [] };
    }

    const message = await this.chatHistoryRepository.findOne({
      where: { id: messageId },
    });

    // 消息存在才校验归属（IDOR 防护）；不存在时保持幂等，重复删除不报错
    if (message && userId) {
      await this.assertSessionOwnership(message.sessionId, userId);
    }
    if (!message) {
      return this.chatHistoryRepository.delete({ id: messageId });
    }

    // 仅用户消息级联：查找同会话中紧随其后的那条消息
    let cascadeAssistantId: number | null = null;
    if (message.role === 'user') {
      const nextMessage = await this.chatHistoryRepository.findOne({
        where: {
          sessionId: message.sessionId,
          id: MoreThan(messageId),
        },
        order: { id: 'ASC' },
      });
      // 只有紧邻的下一条是助手回复才级联，避免误删后续用户消息
      if (nextMessage && nextMessage.role === 'assistant') {
        cascadeAssistantId = nextMessage.id;
      }
    }

    if (cascadeAssistantId === null) {
      return this.chatHistoryRepository.delete({ id: messageId });
    }

    // 两条删除放在同一事务，避免只删一半造成残缺对话
    const assistantId = cascadeAssistantId;
    return this.chatHistoryRepository.manager.transaction(async (manager) => {
      await manager.delete(ChatHistory, { id: assistantId });
      return manager.delete(ChatHistory, { id: messageId });
    });
  }

  // 获取所有聊天记录（用于调试）
  async getAllChatHistory() {
    return this.chatHistoryRepository.find({
      order: { createdAt: 'DESC' },
    });
  }

  // 复制会话
  async duplicateSession(
    sessionId: string,
    userId: string = 'default',
  ): Promise<Session> {
    const originalSession = await this.sessionRepository.findOne({
      where: { sessionId },
    });
    if (!originalSession) {
      throw new NotFoundException('会话不存在');
    }
    // 复制会读取并搬运原会话全部消息，必须确认归属
    if (String(originalSession.userId || 'default') !== String(userId)) {
      throw new ForbiddenException('无权复制该会话');
    }

    const newSessionId = `${sessionId}_copy_${Date.now()}`;
    const newTitle = `${originalSession.title} (副本)`;

    const newSession = this.sessionRepository.create({
      sessionId: newSessionId,
      title: newTitle,
      userId,
    });
    await this.sessionRepository.save(newSession);

    const originalMessages = await this.chatHistoryRepository.find({
      where: { sessionId },
      order: { createdAt: 'ASC' },
    });

    for (const msg of originalMessages) {
      const newMsg = this.chatHistoryRepository.create({
        userId,
        sessionId: newSessionId,
        role: msg.role,
        content: msg.content,
      });
      await this.chatHistoryRepository.save(newMsg);
    }

    return newSession;
  }

  // 导出会话
  async exportSession(
    sessionId: string,
    format: string = 'json',
    userId?: string,
  ): Promise<any> {
    // 导出包含完整聊天内容，公开入口必须先校验归属
    await this.assertSessionOwnership(sessionId, userId);
    try {
      const session = await this.sessionRepository.findOne({
        where: { sessionId },
      });
      if (!session) {
        logger.warn('导出会话失败: 会话不存在', {
          module: 'SessionService',
          sessionId,
        });
        throw new NotFoundException('会话不存在');
      }

      const messages = await this.chatHistoryRepository.find({
        where: { sessionId },
        order: { createdAt: 'ASC' },
      });

      logger.info('导出会话', {
        module: 'SessionService',
        sessionId,
        format,
        messageCount: messages.length,
      });

      if (format === 'markdown') {
        let md = `# ${session.title}\n\n`;
        md += `> 导出时间: ${new Date().toLocaleString('zh-CN')}\n\n`;
        md += `---\n\n`;
        for (const msg of messages) {
          const role = msg.role === 'user' ? '👤 用户' : '🤖 AI';
          const time = new Date(msg.createdAt).toLocaleString('zh-CN');
          md += `### ${role}  *${time}*\n\n`;
          md += `${msg.content}\n\n`;
          md += `---\n\n`;
        }
        return { content: md, filename: `${session.title}.md` };
      }

      if (format === 'text') {
        let text = `${session.title}\n`;
        text += `导出时间: ${new Date().toLocaleString('zh-CN')}\n`;
        text += `${'='.repeat(50)}\n\n`;
        for (const msg of messages) {
          const role = msg.role === 'user' ? '用户' : 'AI';
          const time = new Date(msg.createdAt).toLocaleString('zh-CN');
          text += `[${role}] (${time}):\n${msg.content}\n\n${'-'.repeat(40)}\n\n`;
        }
        return { content: text, filename: `${session.title}.txt` };
      }

      // 默认 JSON 格式
      return {
        session: {
          sessionId: session.sessionId,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        },
        messages: messages.map((msg) => ({
          role: msg.role,
          content: msg.content,
          createdAt: msg.createdAt,
        })),
        exportedAt: new Date().toISOString(),
        filename: `${session.title}.json`,
      };
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      logger.error('导出会话异常', {
        module: 'SessionService',
        sessionId,
        format,
        error: String(error),
      });
      throw error;
    }
  }
}
