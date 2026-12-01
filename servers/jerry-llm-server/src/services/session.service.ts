import { Injectable, NotFoundException } from '@nestjs/common';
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
    // 规则：与会话最后一条消息同角色且内容完全一致时视为重复：
    //   - 若新保存携带 workflowCards 且已有记录缺失 → 视为客户端富化，仅补充卡片字段
    //   - 否则直接返回已有记录，不再插入
    const lastMessage = await this.chatHistoryRepository.findOne({
      where: { sessionId },
      order: { id: 'DESC' },
    });
    if (
      lastMessage &&
      lastMessage.role === role &&
      lastMessage.content === content
    ) {
      // 富化补充：单遍检查全部富化字段，有任一缺失才 save 一次。
      // 为什么不逐字段单独 save：一次回复可能同时携带多类富化（工作流卡片/
      // 引用/失败回执），多次整行 save 既低效，且请求间并发时旧快照会覆盖
      // 先写者刚补的字段。单遍单存让同一请求内的所有富化原子生效。
      let enriched = false;
      if (
        workflowCards &&
        workflowCards.length > 0 &&
        !lastMessage.workflowCards
      ) {
        lastMessage.workflowCards = JSON.stringify(workflowCards);
        enriched = true;
      }
      if (citations && citations.length > 0 && !lastMessage.citations) {
        lastMessage.citations = JSON.stringify(citations);
        enriched = true;
      }
      if (
        documentFailures &&
        documentFailures.length > 0 &&
        !lastMessage.documentFailures
      ) {
        lastMessage.documentFailures = JSON.stringify(documentFailures);
        enriched = true;
      }
      if (diskActions && diskActions.length > 0 && !lastMessage.diskActions) {
        lastMessage.diskActions = JSON.stringify(diskActions);
        enriched = true;
      }
      if (enriched) {
        await this.chatHistoryRepository.save(lastMessage);
        // 富化字段落库后同样广播一次：服务端自动落库触发的那次刷新发生在富化之前，
        // 不广播的话工作流卡片/引用要等下一次轮询才会出现（表现为闪一下消失）
        publishChatHistoryEvent({
          ownerUserId: lastMessage.userId || userId,
          sessionId,
          role,
          source,
          at: Date.now(),
        });
      }
      return lastMessage;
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
    });
    const savedHistory = await this.chatHistoryRepository.save(chatHistory);

    // 检查是否需要更新会话标题
    const session = await this.sessionRepository.findOne({
      where: { sessionId },
    });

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

  // 获取会话历史
  async getSessionHistory(sessionId: string) {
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

    // 关联 generated_document：把当前会话下未过期的文档按时间顺序贴回最近的 assistant 消息
    // 这样重启或重新加载历史后，文件卡片不会丢失
    const now = new Date();
    const docs = await this.generatedDocumentRepository.find({
      where: { sessionId, expiresAt: MoreThan(now) },
      order: { createdAt: 'ASC' },
    });

    // 两个分支共用同一份映射，避免新增字段只改一处导致"刷新后字段消失"
    const enriched = messages.map(toHistoryMessage);
    if (docs.length === 0) return enriched;
    const assistantIdxList = enriched
      .map((m, idx) => ({
        idx,
        role: m.role,
        createdAt: new Date(m.createdAt as any),
      }))
      .filter((x) => x.role === 'assistant');

    for (const doc of docs) {
      const docTime = new Date(doc.createdAt as any).getTime();
      // 找到 createdAt 不晚于 docTime 的最后一条 assistant；找不到则贴到第一条 assistant
      let target = -1;
      for (const a of assistantIdxList) {
        if (a.createdAt.getTime() <= docTime + 60 * 1000) {
          // 容忍 1 分钟时钟漂移：assistant 消息保存稍晚于文档生成
          target = a.idx;
        } else {
          break;
        }
      }
      if (target === -1 && assistantIdxList.length > 0)
        target = assistantIdxList[0].idx;
      if (target !== -1) {
        enriched[target].attachments.push({
          key: doc.key,
          filename: doc.filename,
          format: doc.format,
          sizeBytes: Number(doc.sizeBytes),
          downloadUrl: `/chat/documents/download/${doc.key}`,
          previewUrl: `/chat/documents/preview/${doc.key}`,
          expiresAt: doc.expiresAt.getTime(),
          favorited: doc.favorited,
        });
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
  async getSessionBySessionId(sessionId: string) {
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
  async updateMessage(id: string, content: string) {
    return this.chatHistoryRepository.update({ id: parseInt(id) }, { content });
  }

  // 删除消息
  async deleteMessage(id: string) {
    return this.chatHistoryRepository.delete({ id: parseInt(id) });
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
  ): Promise<any> {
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
