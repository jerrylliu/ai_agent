import { Module, OnModuleInit } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { QuantumCommandController } from './quantum/quantum-command.controller.js';
import { QuantumCommandService } from './quantum/quantum-command.service.js';
import { ChatController } from './controllers/chat.controller.js';
import { MemoryController } from './controllers/memory.controller.js';
import { KnowledgeController } from './controllers/knowledge.controller.js';
import { ModelController } from './controllers/model.controller.js';
import { EmbeddingController } from './controllers/embedding.controller.js';
import { UploadController } from './controllers/upload.controller.js';
import { DocumentController } from './controllers/document.controller.js';
import { TableRuleController } from './controllers/table-rule.controller.js';
import { SemanticFillController } from './controllers/semantic-fill.controller.js';
import { KnowledgeSourceController } from './controllers/knowledge-source.controller.js';
import { SettingsController } from './controllers/settings.controller.js';
import { RedisDashboardController } from './controllers/redis-dashboard.controller.js';
import { SpeechController } from './controllers/speech.controller.js';
import { AiWritingController } from './controllers/ai-writing.controller.js';
import { FeishuEventController } from './controllers/feishu-event.controller.js';
import { MetricsController } from './controllers/metrics.controller.js';
import { AgentUsageController } from './controllers/agent-usage.controller.js';
import { KgGraphController } from './controllers/kg-graph.controller.js';
import { KgGraphService } from './services/kg-graph.service.js';
import { DiskInsightController } from './controllers/disk-insight.controller.js';
import { DiskDeliveryController } from './controllers/disk-delivery.controller.js';
import { DiskInsightService } from './services/disk-insight.service.js';
import { SpeechService } from './services/speech.service.js';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { ChatHistory } from './entities/chat-history.entity.js';
import { Session } from './entities/session.entity.js';
import { User } from './entities/user.entity.js';
import { SessionSummary } from './entities/session-summary.entity.js';
import { UserMemory } from './entities/user-memory.entity.js';
import { Document } from './entities/document.entity.js';
import { DocumentVersion } from './entities/document-version.entity.js';
import { DocumentAuditLog } from './entities/document-audit-log.entity.js';
import { PendingVectorOp } from './entities/pending-vector-op.entity.js';
import { KnowledgeSource } from './entities/knowledge-source.entity.js';
import { KnowledgeSourceSyncLog } from './entities/knowledge-source-sync-log.entity.js';
import { KnowledgeSourcePage } from './entities/knowledge-source-page.entity.js';
import { LlmUsage } from './entities/llm-usage.entity.js';
import { AgentUsageLedger } from './entities/agent-usage-ledger.entity.js';
import { MessageFeedback } from './entities/message-feedback.entity.js';
import { AutoEvaluation } from './entities/auto-evaluation.entity.js';
import { SearchFeedback } from './entities/search-feedback.entity.js';
import { ToolUsage } from './entities/tool-usage.entity.js';
import { GeneratedDocument } from './entities/generated-document.entity.js';
import { DiskReportTask } from './entities/disk-report-task.entity.js';
import { SessionTurnJob } from './entities/session-turn-job.entity.js';
import { initSessionJobRepository } from './fundamentals/turn/session-job-store.js';
import { FeishuChatSession } from './entities/feishu-chat-session.entity.js';
import { ImageDescription } from './entities/image-description.entity.js';
import { KgEntity } from './entities/kg-entity.entity.js';
import { KgTriple } from './entities/kg-triple.entity.js';
import { KgExtractOp } from './entities/kg-extract-op.entity.js';
import { TableRule } from './entities/table-rule.entity.js';
import { TableRuleService } from './services/table-rule.service.js';
import { DocumentService } from './services/document.service.js';
import { DocumentScanService } from './services/document-scan.service.js';
import { TableOpsService } from './services/table-ops.service.js';
import { SemanticFillService } from './services/semantic-fill.service.js';
import { DocumentSchedulerService } from './services/document-scheduler.service.js';
import { ImageRetrySchedulerService } from './services/image-retry-scheduler.service.js';
import { DeliveryCompensationSchedulerService } from './services/delivery-compensation.scheduler.js';
import { KnowledgeSourceService } from './services/knowledge-source.service.js';
import { KnowledgeSourceSchedulerService } from './services/knowledge-source-scheduler.service.js';
import { SessionService } from './services/session.service.js';
import { SummaryService } from './services/summary.service.js';
import { MemoryService } from './services/memory.service.js';
import { DiskReportDeliveryService } from './services/disk-report-delivery.service.js';
import { DiskReportDeliverySchedulerService } from './services/disk-report-delivery.scheduler.js';
import { UsageService } from './services/usage.service.js';
import { AgentUsageLedgerService } from './services/agent-usage-ledger.service.js';
import { EvaluationService } from './services/evaluation.service.js';
import { ToolUsageService } from './services/tool-usage.service.js';
import { GeneratedDocumentService } from './services/generated-document.service.js';
import { GeneratedDocumentSchedulerService } from './services/generated-document-scheduler.service.js';
import { KgExtractService } from './services/kg-extract.service.js';
import { HealthService } from './services/health.service.js';
import { AuthModule } from './auth/auth.module.js';
import { WinstonLoggerModule } from './fundamentals/logger.js';
import {
  initManageSession,
  setToolUsageCallback,
  initMcpProxy,
} from './fundamentals/tools/index.js';
import { initDocumentTools } from './fundamentals/tools/document-ops.js';
import { initKnowledgeSourceTools } from './fundamentals/tools/knowledge-source-ops.js';
import { initEvaluationOps } from './fundamentals/tools/evaluation-ops.js';
import { setDocQaDataSource } from './fundamentals/doc-qa/index.js';
import { setKbOpsDataSource, setKbOpsFixerServices } from './fundamentals/kb-ops/index.js';
import { initFavoriteOps } from './fundamentals/tools/favorite-ops.js';
import { initGenerateDocumentTool } from './fundamentals/tools/generate-document.js';
import { initSendNotificationStructuredResolver } from './fundamentals/tools/send-notification.js';
import { config } from './fundamentals/config.js';
import { logger } from './fundamentals/logger.js';
import { startFeishuWsClient } from './fundamentals/feishu-ws-client.js';
import {
  setFeishuPromptInvoker,
  setFeishuAssistantPersister,
  setFeishuSessionCleaner,
  setFeishuDocumentFetcher,
} from './fundamentals/feishu-event-processor.js';
import { initFeishuChatSessionRepository } from './fundamentals/feishu/feishu-chat-session.js';
@Module({
  imports: [
    WinstonLoggerModule,
    ScheduleModule.forRoot(),
    TypeOrmModule.forRoot({
      type: 'mysql',
      host: config.db.host,
      port: config.db.port,
      username: config.db.username,
      password: config.db.password,
      database: config.db.database,
      entities: [
        ChatHistory,
        Session,
        User,
        SessionSummary,
        UserMemory,
        Document,
        DocumentVersion,
        DocumentAuditLog,
        PendingVectorOp,
        KnowledgeSource,
        KnowledgeSourceSyncLog,
        KnowledgeSourcePage,
        LlmUsage,
        AgentUsageLedger,
        MessageFeedback,
        AutoEvaluation,
        SearchFeedback,
        ToolUsage,
        GeneratedDocument,
        FeishuChatSession,
        ImageDescription,
        KgEntity,
        KgTriple,
        KgExtractOp,
        // 表格规则器（功能 5"表格的 ESLint"）
        TableRule,
        // 磁盘报告交付任务（扫描摘要上报 → 报告/PDF/发送）
        DiskReportTask,
        // 会话回合作业（重试/继续/取消 等动作的持久化载体）
        SessionTurnJob,
      ],
      // 不在 NestJS 启动时加载 migrations：
      // 1. NestJS 运行在 ESM 模式，TypeORM 同步 require 加载 ESM 迁移文件会崩
      //    （报错：Unexpected module status 0 / MigrationInterface 命名导出缺失）
      // 2. 迁移统一通过 `pnpm migration:run` CLI 走 dist/typeorm-data-source.js 执行
      // 因此这里 migrations 留空，且 migrationsRun 强制为 false
      migrations: [],
      synchronize: config.db.synchronize,
      migrationsRun: false,
    }),
    TypeOrmModule.forFeature([
      ChatHistory,
      Session,
      SessionSummary,
      UserMemory,
      Document,
      DocumentVersion,
      DocumentAuditLog,
      PendingVectorOp,
      KnowledgeSource,
      KnowledgeSourceSyncLog,
      KnowledgeSourcePage,
      LlmUsage,
      AgentUsageLedger,
      MessageFeedback,
      AutoEvaluation,
      SearchFeedback,
      ToolUsage,
      GeneratedDocument,
      FeishuChatSession,
      ImageDescription,
      KgEntity,
      KgTriple,
      KgExtractOp,
      TableRule,
      DiskReportTask,
      SessionTurnJob,
      // 交付任务解析"账号注册邮箱"兜底收件人需要 User 仓库
      //（注意：必须加在 forFeature 里注册 Repository，entities 数组只是建表清单）
      User,
    ]),
    AuthModule,
  ],
  controllers: [
    AppController,
    ChatController,
    MemoryController,
    KnowledgeController,
    ModelController,
    EmbeddingController,
    UploadController,
    DocumentController,
    KnowledgeSourceController,
    SettingsController,
    RedisDashboardController,
    SpeechController,
    AiWritingController,
    FeishuEventController,
    MetricsController,
    // 成本台账：按 Agent 分账查询（P0-4）
    AgentUsageController,
    // KG 图谱只读查询（档位3 可视化面板数据源，直查库不依赖 KG 开关）
    KgGraphController,
    // 表格规则器（功能 5：规则 CRUD + 检查/修复 + AI 提议）
    TableRuleController,
    // 语义填充分批任务（功能 4：start/status/cancel）
    SemanticFillController,
    // 磁盘空间 AI 洞察（桌面端磁盘分析窗口：单块解释/整体报告/追问）
    DiskInsightController,
    // 磁盘报告交付任务（扫描摘要上报 → 报告/PDF/发送，状态轮询）
    DiskDeliveryController,
    // 量子线路 AI 指令（自然语言 → 结构化画布操作 + 解读）
    QuantumCommandController,
  ],
  providers: [
    AppService,
    SessionService,
    SummaryService,
    MemoryService,
    UsageService,
    AgentUsageLedgerService,
    EvaluationService,
    DocumentService,
    // 磁盘空间 AI 洞察（LLM 解释与缓存）
    DiskInsightService,
    // 磁盘报告交付任务（扫描摘要 → 报告/PDF/飞书+邮件发送，含失败重试）
    DiskReportDeliveryService,
    DiskReportDeliverySchedulerService,
    // AI 表格指令服务（M2 指令下推：LLM 解析意图 + 代码精确执行）
    TableOpsService,
    // 表格规则器服务（功能 5：规则 CRUD + 检查/修复编排 + AI 提议）
    TableRuleService,
    // 语义填充服务（功能 4：路径决策 + 映射/分批执行 + 任务调度）
    SemanticFillService,
    // 文档安全扫描服务（入库前注入扫描门禁 + 人工复核）
    DocumentScanService,
    DocumentSchedulerService,
    ImageRetrySchedulerService,
    // 两阶段交付：挂起交付计划补偿扫描（进程崩溃后的孤儿计划每 5 分钟补偿一次）
    DeliveryCompensationSchedulerService,
    KnowledgeSourceService,
    KnowledgeSourceSchedulerService,
    ToolUsageService,
    GeneratedDocumentService,
    GeneratedDocumentSchedulerService,
    // KG 离线抽取管道（KG_ENABLED=false 时调度直接 return，零开销）
    KgExtractService,
    // KG 图谱查询（从 KgGraphController 迁入，分层门禁：Controller 不触碰 Repository）
    KgGraphService,
    SpeechService,
    HealthService,
    // 量子线路 AI 指令（LLM 结构化输出解析，独立轻量端点不进 Supervisor）
    QuantumCommandService,
  ],
})
export class AppModule implements OnModuleInit {
  constructor(
    private readonly sessionService: SessionService,
    private readonly toolUsageService: ToolUsageService,
    private readonly documentService: DocumentService,
    private readonly knowledgeSourceService: KnowledgeSourceService,
    private readonly evaluationService: EvaluationService,
    private readonly generatedDocumentService: GeneratedDocumentService,
    private readonly memoryService: MemoryService,
    private readonly appService: AppService,
    private readonly dataSource: DataSource,
    @InjectRepository(FeishuChatSession)
    private readonly feishuChatSessionRepository: Repository<FeishuChatSession>,
    @InjectRepository(SessionTurnJob)
    private readonly sessionTurnJobRepository: Repository<SessionTurnJob>,
  ) {}

  onModuleInit() {
    initFeishuChatSessionRepository(this.feishuChatSessionRepository);
    // 注入会话作业仓库：TurnAction（重试/继续/取消）的执行层是函数式的 prompt.ts
    initSessionJobRepository(this.sessionTurnJobRepository);

    // 注入 Nest 管理的 DataSource 到质检 Agent（复用连接池，避免双池）
    setDocQaDataSource(this.dataSource);
    // 注入 DataSource 与修复服务到知识库运维 Agent（第⑧项，同上复用连接池）
    setKbOpsDataSource(this.dataSource);
    setKbOpsFixerServices({
      syncSource: (sourceId: number) => this.knowledgeSourceService.syncSource(sourceId),
      resetSyncStatus: (sourceId: number) => this.knowledgeSourceService.resetSyncStatus(sourceId),
      enqueueFullReindex: () => this.documentService.enqueueFullReindex(),
    });

    initManageSession(this.sessionService);
    // 注入结构化身份查询器：send_notification 收件人缺失/占位符时按 userId+kind
    // 精确查 user_memory（如 my_email），根治"发到我的邮箱"反问用户（2026-12-27 线上）
    initSendNotificationStructuredResolver((userId, kind) =>
      this.memoryService.getStructuredValue(userId, kind),
    );
    // 注入工具调用指标持久化回调
    setToolUsageCallback((data) => this.toolUsageService.saveToolUsage(data));
    // 注入 DocumentService 到文档操作工具
    initDocumentTools(this.documentService);
    // 注入知识源/评估/收藏服务到对应工具（第 2/3 批）
    initKnowledgeSourceTools({
      knowledgeSourceService: this.knowledgeSourceService,
      documentService: this.documentService,
    });
    initEvaluationOps(this.evaluationService);
    initFavoriteOps(this.generatedDocumentService);
    // 注入 GeneratedDocumentService 到 generate_document 工具
    initGenerateDocumentTool({
      save: async (params) => {
        const e = await this.generatedDocumentService.save(params);
        return { key: e.key, expiresAt: e.expiresAt };
      },
      read: async (key, userId) => {
        const r = await this.generatedDocumentService.read(key, userId);
        if (!r) return null;
        return {
          entity: { mimeType: r.entity.mimeType, filename: r.entity.filename },
          buffer: r.buffer,
        };
      },
    });
    // 异步初始化 MCP 客户端（启动 MCP Server 子进程并拉取 tools 列表）
    // 不 await：避免 MCP Server 启动慢拖慢主服务启动；失败也不影响其他工具
    initMcpProxy().catch(() => {
      // 错误已在 initMcpProxy 内部记录日志，这里无需重复处理
    });

    // 启动飞书事件长连接（当 NOTIFY_FEISHU_EVENT_MODE=ws 且 AppId/Secret 已配置时）
    // 长连接模式避免依赖公网回调地址，适合开发期间没有固定域名的场景
    if (config.notify.feishuEventMode === 'ws') {
      startFeishuWsClient({
        appId: config.notify.feishuAppId,
        appSecret: config.notify.feishuAppSecret,
        domain: config.notify.feishuDomain,
      });
    }

    // D1/D2 接线：把 AppService.prompt 注入到飞书消息处理器，
    // 让飞书消息可以走 Web 端同一个 Agent 主链路（避免重复实现）。
    //
    // 注入器内部做三件事（漏洞 1 + 2 修复）：
    //   1. 调用前：加载该 sessionId 的历史消息，喂给 Agent（让多轮对话工作）
    //   2. 调用前：把当前用户消息存进 chat_history（保持与 Web 端数据结构一致）
    //   3. 流式结束后：由 setFeishuAssistantPersister 把 assistant 内容存进 chat_history
    setFeishuPromptInvoker(async ({ message, sessionId, res, isCancelled, messageId }) => {
      // 飞书入站聊天默认归到 default 用户，这样未登录 Web 端能直接看到；
      // 如果要在登录态账号里看，请配置 NOTIFY_FEISHU_CHAT_USER_ID=users 表里的 id。
      const chatOwnerUserId = config.notify.feishuChatUserId || 'default';

      // 1) 加载历史（数据库里没有就是空数组，多轮对话第一句开始累积）
      let history:
        | Array<{ role: string; content: string; images?: string[] }>
        | undefined;
      try {
        const records = await this.sessionService.getSessionHistory(sessionId);
        history = records.map((m: { role: string; content: string }) => ({
          role: m.role,
          content: m.content,
        }));
      } catch {
        // 第一次会话 sessionId 在 DB 里不存在 → 返回空，正常
        history = [];
      }

      // 2) 落 user 消息（必须 await：否则用户马上查数据库时可能看不到，失败也会被吞）
      await this.sessionService.saveChatHistory(
        sessionId,
        'user',
        message ?? '',
        chatOwnerUserId,
        undefined,
        'feishu',
        undefined,
        undefined,
        undefined,
        undefined,
        // 飞书事件重投时用同一 messageId 幂等去重；无 messageId 时保持旧行为
        messageId ? `${messageId}:user` : undefined,
      );
      logger.info('飞书聊天：user 消息已落库', {
        module: 'AppModule',
        sessionId,
        userId: chatOwnerUserId,
        contentLength: (message ?? '').length,
      });

      // 3) 调主 Agent
      await this.appService.prompt(
        message,
        undefined, // images
        history,
        res,
        sessionId,
        isCancelled,
        chatOwnerUserId,
      );
    });

    // 注入 assistant 历史持久化器（流式结束后由 processIncomingMessage 调）
    setFeishuAssistantPersister(async ({ sessionId, content, messageKey }) => {
      const chatOwnerUserId = config.notify.feishuChatUserId || 'default';
      await this.sessionService.saveChatHistory(
        sessionId,
        'assistant',
        content,
        chatOwnerUserId,
        undefined,
        'feishu',
        undefined,
        undefined,
        undefined,
        undefined,
        messageKey,
      );
      logger.info('飞书聊天：assistant 消息已落库', {
        module: 'AppModule',
        sessionId,
        userId: chatOwnerUserId,
        contentLength: content.length,
      });
    });

    setFeishuSessionCleaner(async ({ sessionId, userId }) => {
      await this.sessionService.deleteSession(sessionId, userId);
      logger.info('飞书聊天：会话已清空', {
        module: 'AppModule',
        sessionId,
        userId,
      });
    });

    // 注入会话文档查询器：飞书入站回复时把本次新生成的文档同步成飞书原生文件
    setFeishuDocumentFetcher(async ({ sessionId, afterMs }) => {
      const entities = await this.generatedDocumentService.listRecentBySession(
        sessionId,
        afterMs,
      );
      const loaded = await Promise.all(
        entities.map(async (d) => {
          const read = await this.generatedDocumentService.read(d.key, null);
          return read
            ? { key: d.key, filename: d.filename, buffer: read.buffer }
            : null;
        }),
      );
      return loaded.filter(
        (d): d is { key: string; filename: string; buffer: Buffer } =>
          d !== null,
      );
    });
  }
}
