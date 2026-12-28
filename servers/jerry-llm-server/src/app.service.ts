import { Injectable } from '@nestjs/common';
import type { Response } from 'express';
import { promptTemplate as promptInvoke } from './fundamentals/prompt';
import type { TurnActionKind } from './fundamentals/turn/turn-contract.js';
import { ragWithLLM } from './fundamentals/rag-service';
import { logger } from './fundamentals/logger';
import { SummaryService } from './services/summary.service';
import { MemoryService } from './services/memory.service';
import { UsageService } from './services/usage.service';
import { AgentUsageLedgerService } from './services/agent-usage-ledger.service';
import { EvaluationService } from './services/evaluation.service';
import type { UsageData } from './fundamentals/usage-data';
import type { ChatDocumentBlock } from './fundamentals/document-context';

@Injectable()
export class AppService {
  constructor(
    private readonly summaryService: SummaryService,
    private readonly memoryService: MemoryService,
    private readonly usageService: UsageService,
    private readonly evaluationService: EvaluationService,
    private readonly agentUsageLedgerService: AgentUsageLedgerService,
  ) {}

  getHello(): string {
    return 'Hello World!';
  }

  async prompt(
    message?: string,
    images?: string[],
    history?: Array<{ role: string; content: string; images?: string[] }>,
    res?: Response,
    sessionId?: string,
    isCancelled?: () => boolean,
    userId: string = 'default',
    memoryEnabled?: boolean,
    summaryEnabled?: boolean,
    injectMemory?: boolean,
    abortController?: AbortController,
    imageModel?: string,
    /** 流式结束后的助手完整回复回调（供 Controller 做服务端自动落库，数据完整性不依赖客户端网络） */
    onAssistantReply?: (
      reply: string,
      citations?: unknown[],
      diskActions?: unknown[],
      /** 工作流完成卡片：服务端是 assistant 消息唯一写入方，随回复一起落库 */
      workflowCards?: unknown[],
      /** 文档生成失败回执：同上，由服务端落库 */
      documentFailures?: unknown[],
      /** 本轮生成的文件卡片：落库后用于精确归属 assistant 消息 */
      fileCards?: unknown[],
    ) => void,
    /** 客户端是否开启"自动打开磁盘分析窗口"：透传到工具上下文，仅影响回复措辞 */
    autoOpenDisk?: boolean,
    /**
     * 聊天直传文档块（指令-数据分离）：prompt 组装时拼回上下文，
     * 意图检测/路由/注入检测等判定类逻辑只看 message 话语
     */
    documentBlocks?: ChatDocumentBlock[],
    /** 客户端显式回合动作（UI 按钮）；缺省由服务端按文本 + 作业状态解析 */
    turnAction?: { kind: TurnActionKind; targetJobId?: string },
  ) {
    // 获取会话摘要（如果摘要功能已启用）
    let sessionSummary: string | undefined;
    if (sessionId && summaryEnabled !== false) {
      const summary = await this.summaryService.getSessionSummary(sessionId);
      if (summary && summary.summaryContent) {
        sessionSummary = summary.summaryContent;
      }
    }

    // 获取用户记忆（如果记忆功能已启用且允许注入）
    // 检索 query = 当前消息 + 最近 1~2 轮：用户说"继续"这类短消息时纯当前句
    // 语义几乎为零，拼上近期轮次才能保证召回（方案 §5.2）；纯图片消息
    // message 为空 → getMemoriesForInjection 内部跳过向量层走 ①+③
    let memoryTexts: string[] = [];
    let structuredIdentity: string | null = null;
    if (memoryEnabled !== false && injectMemory !== false) {
      const recentTurns = (history ?? [])
        .slice(-2)
        .map((h) => h.content)
        .filter((c): c is string => typeof c === 'string' && c.length > 0);
      // 截断防御：超长 query 会拖慢 embedding 调用（3 秒超时内可能完不成），
      // 检索只要"话题意图"，2000 字符远超足够
      const retrievalQuery = [...recentTurns, message ?? '']
        .join('\n')
        .slice(0, 2000);
      const { memoryTexts: texts } =
        await this.memoryService.getMemoriesForInjection(
          userId,
          retrievalQuery,
        );
      memoryTexts = texts;

      // 结构化身份区块（记忆结构化方案·第一期）：按 kind 精确查表，
      // 确定性注入——回答"我的邮箱"与 send_notification 收件人共用同一真相，
      // 不经过三级瀑布的概率链路。查询失败静默（不阻断聊天主链路）
      try {
        const [email, phone, feishuId] = await Promise.all([
          this.memoryService.getStructuredValue(userId, 'my_email'),
          this.memoryService.getStructuredValue(userId, 'my_phone'),
          this.memoryService.getStructuredValue(userId, 'my_feishu_id'),
        ]);
        const lines: string[] = [];
        if (email) lines.push(`- 邮箱：${email}`);
        if (phone) lines.push(`- 手机：${phone}`);
        if (feishuId) lines.push(`- 飞书 ID：${feishuId}`);
        if (lines.length > 0) {
          structuredIdentity = lines.join('\n');
        }
      } catch (e: any) {
        logger.warn('结构化身份查询失败，跳过身份区块注入', {
          module: 'AppService',
          error: e?.message || String(e),
        });
      }
    }

    await promptInvoke(
      message,
      images,
      history,
      res,
      sessionSummary,
      memoryTexts,
      isCancelled,
      abortController,
      userId,
      sessionId,
      (usage: UsageData) => {
        this.usageService.saveLlmUsage(usage).catch((err) => {
          logger.error('保存 LLM 用量失败', {
            module: 'AppService',
            error: String(err),
          });
        });
        // P0-4 成本台账：按 Agent 归因 token 与估算成本（fire-and-forget，失败不阻断）
        this.agentUsageLedgerService
          .record({
            userId: usage.userId,
            sessionId: usage.sessionId,
            agentId: usage.agentId,
            agentName: usage.agentName,
            modelId: usage.modelId,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            responseTimeMs: usage.responseTimeMs,
          })
          .catch((err) => {
            logger.error('记录 Agent 成本台账失败', {
              module: 'AppService',
              error: String(err),
            });
          });
        // 自动评估：异步执行，不阻塞主流程
        if (usage.assistantMessage) {
          this.evaluationService
            .autoEvaluate({
              userId: usage.userId,
              sessionId: usage.sessionId || '',
              userMessage: usage.userMessage,
              assistantMessage: usage.assistantMessage,
              modelId: usage.modelId,
              usedKnowledgeBase: usage.usedKnowledgeBase,
              responseTimeMs: usage.responseTimeMs,
              // 检索上下文：在线 judge faithfulness 判分的依据来源（4 条完成路径均上报）
              retrievedContexts: usage.retrievedContexts,
            })
            .catch((err) => {
              logger.error('自动评估失败', {
                module: 'AppService',
                error: String(err),
              });
            });
        }
        // 服务端自动落库：流结束时把完整助手回复上抛给 Controller 保存
        // （onUsageComplete 在全部 4 条完成路径都会触发：FC 正常/强制回答、RAG 流式、非流式）
        if (
          onAssistantReply &&
          usage.sessionId &&
          usage.assistantMessage?.trim()
        ) {
          // citations：3 条流式完成路径从 prompt.ts 解析点贯通而来，
          // 使服务端落库行从源头携带引用，避免前端富化保存不广播导致首渲丢失
          // diskActions 同理：卡片由 suggest_disk_cleanup 登记在请求级收集器中，
          // 落库行从源头携带，会话刷新重建消息时卡片不会消失
          // workflowCards / documentFailures：服务端是 assistant 消息唯一写入方，
          // 前端不再补写，必须随本次落库一起携带
          onAssistantReply(
            usage.assistantMessage,
            usage.citations,
            usage.diskActions,
            usage.workflowCards,
            usage.documentFailures,
            // 显式传数组（含空数组）：落库为 [] 表示"本轮确认无文档"，
            // 与存量行的 NULL（未知归属，走时间兜底）区分，避免后续消息误吸附文档
            usage.fileCards ?? [],
          );
        }
      },
      imageModel,
      autoOpenDisk,
      documentBlocks,
      turnAction,
      // 短回执（澄清追问 / 取消回执 / 无重试目标提示）不属于 FC/RAG 完成路径，
      // 不会触发 onUsageComplete；这里单独回调，保证刷新后助手侧提示仍在
      (reply: string) => {
        if (onAssistantReply && sessionId && reply.trim()) {
          // 短回执不经过工具循环，显式传空数组声明本轮无文档
          onAssistantReply(
            reply,
            undefined,
            undefined,
            undefined,
            undefined,
            [],
          );
        }
      },
      structuredIdentity,
    );
  }

  rag(message?: string) {
    return ragWithLLM(message || '');
  }
}
