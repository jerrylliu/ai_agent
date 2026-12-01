/**
 * 磁盘空间 AI 洞察控制器（桌面端"磁盘空间分析"窗口的数据源）
 * 路由前缀：/api/disk（main.ts 无全局前缀，此处写完整路径）
 *
 * 分层说明：LLM 调用与缓存逻辑在 DiskInsightService，本类只做路由 /
 * 限流 / 守卫 / DTO 校验转发。
 *
 * 安全边界：本模块是纯只读分析——前端把文件元数据（路径/大小/子项名）
 * POST 过来，后端只调 LLM 解释，绝不接触文件系统。风险等级与免责标注
 * 由 service 层 prompt 强制约束。
 */

import {
  Body,
  Controller,
  HttpException,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { ZodValidationPipe } from '../fundamentals/zod-validation.pipe.js';
import { OptionalAuthGuard } from '../auth/optional-auth.guard.js';
import { sendDiskEvent, startHeartbeat, stopHeartbeat } from '../fundamentals/sse-writer.js';
import {
  awaitToolResult,
  cleanupSession,
  submitToolResult,
} from '../fundamentals/remote-tool-bridge.js';
import { logger } from '../fundamentals/logger.js';
import {
  DiskInsightService,
  type DiskInterpretResult,
  type DiskReportResult,
  type DiskToolExecutor,
} from '../services/disk-insight.service.js';

const MODULE = 'DiskInsightController';

/**
 * Service 抛出的纯 Error 会被 Nest 默认转成 {"message":"Internal server error"}，
 * 前端完全看不到失败原因。这里统一映射成 503 + 原始 message（可读、可重试）。
 */
function toHttpException(err: unknown): HttpException {
  if (err instanceof HttpException) return err;
  const message = err instanceof Error ? err.message : 'AI 服务暂时不可用，请稍后重试';
  return new ServiceUnavailableException(message);
}

// ==================== Zod Schema（请求体校验，类型与 service DTO 同源） ====================

/**
 * 内容事实：客户端确定性分类（Rust disk_profile_dir）的结果。
 *
 * Zod 对象默认会剥离未声明字段，所以解释 / 报告 / 追问三条链路都必须显式声明，
 * 否则前端带来的内容类型会被静默丢掉，模型又只能靠文件夹名猜。
 */
const ContentTypeSchema = z
  .enum(['game', 'software', 'media', 'documents', 'mixed', 'empty'])
  .describe('客户端确定性分类得出的内容类型');

const ContentFactsShape = {
  contentType: ContentTypeSchema.optional(),
  contentBasis: z
    .array(z.string().max(200))
    .max(3)
    .optional()
    .describe('内容类型的判定依据（来自目录内容统计，最多 3 条）'),
};

/**
 * 扫描会话令牌：客户端每次扫描重新生成（时间戳+随机后缀）。
 * 后端所有与扫描结果相关的缓存都必须以它为边界——否则重新扫描后，
 * 同一路径/同一 frn 会命中上一次扫描的结论。
 */
const ScanTokenSchema = z
  .string()
  .min(8)
  .max(64)
  .describe('扫描会话令牌，每次扫描重新生成，用于隔离缓存');

const InterpretRequestSchema = z.object({
  path: z.string().min(1).max(1000).describe('完整路径'),
  name: z.string().min(1).max(260).describe('名称'),
  sizeBytes: z.number().nonnegative().describe('占用字节数'),
  isDir: z.boolean().describe('是否目录'),
  childNames: z
    .array(z.string().max(260))
    .max(50)
    .optional()
    .describe('目录的直接子项名（按大小排序）'),
  scanToken: ScanTokenSchema,
  ...ContentFactsShape,
});

const ReportRequestSchema = z.object({
  volume: z.string().min(1).max(10).describe('卷标识，如 C:'),
  scanToken: ScanTokenSchema,
  topItems: z
    .array(
      z.object({
        name: z.string().min(1).max(260),
        sizeBytes: z.number().nonnegative(),
        isDir: z.boolean(),
        path: z.string().min(1).max(1000),
        ...ContentFactsShape,
      }),
    )
    .min(1)
    .max(30)
    .describe('根层按大小降序的 top 项'),
});

const FollowupRequestSchema = z.object({
  context: InterpretRequestSchema,
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().max(4000),
      }),
    )
    .max(12)
    .describe('面板内已有对话历史（最近若干轮）'),
  question: z.string().min(1).max(1000).describe('用户追问'),
});

/** 带客户端工具的目录对话请求 */
const ChatRequestSchema = z.object({
  sessionId: z.string().uuid().describe('客户端生成的会话标识，回传工具结果时用于校验归属'),
  clientId: z
    .string()
    .min(8)
    .max(64)
    .describe('客户端实例标识（首次生成后持久化），用于隔离"同一台机器"的缓存'),
  context: z.object({
    volume: z.string().min(1).max(10).describe('卷标识，如 C:'),
    scanToken: ScanTokenSchema,
    frn: z.number().int().nonnegative().describe('当前节点标识，工具调用必须使用此值'),
    path: z.string().min(1).max(1000).describe('完整路径'),
    name: z.string().min(1).max(260).describe('名称'),
    sizeBytes: z.number().nonnegative().describe('占用字节数'),
    isDir: z.boolean().describe('是否目录'),
    breadcrumb: z
      .array(z.string().max(260))
      .max(32)
      .describe('面包屑路径，帮助模型理解所处位置'),
  }),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().max(4000),
      }),
    )
    .max(12)
    .describe('该节点面板内已有对话（最近若干轮）'),
  question: z.string().min(1).max(1000).describe('用户提问'),
});

/** 客户端回传的工具执行结果 */
const ToolResultSchema = z.object({
  sessionId: z.string().uuid().describe('发起对话时的会话标识'),
  toolCallId: z.string().min(1).max(64).describe('工具调用标识（由后端下发）'),
  ok: z.boolean().describe('客户端是否执行成功'),
  data: z.unknown().optional().describe('成功时的工具返回值'),
  error: z.string().max(500).optional().describe('失败原因（面向模型的可读描述）'),
});

@Controller('api/disk')
// 每个端点都会触发一次 LLM 调用（直接消耗 token），限流严于普通读接口
@Throttle({ default: { ttl: 60000, limit: 12 } })
@UseGuards(OptionalAuthGuard)
export class DiskInsightController {
  constructor(private readonly diskInsightService: DiskInsightService) {}

  /** POST /api/disk/interpret：单块解释（这是什么/能否删/风险等级） */
  @Post('interpret')
  async interpret(
    @Body(new ZodValidationPipe(InterpretRequestSchema, { label: 'DiskInterpret' }))
    body: z.infer<typeof InterpretRequestSchema>,
    @Req() req: Request & { userId?: string },
  ): Promise<DiskInterpretResult> {
    try {
      // 缓存按用户隔离，避免多用户共享后端时复用他人的解释结论
      return await this.diskInsightService.interpretItem(body, req.userId ?? 'default');
    } catch (err) {
      throw toHttpException(err);
    }
  }

  /** POST /api/disk/report：整体分析报告（空间大头归类 + 清理建议清单） */
  @Post('report')
  async report(
    @Body(new ZodValidationPipe(ReportRequestSchema, { label: 'DiskReport' }))
    body: z.infer<typeof ReportRequestSchema>,
    @Req() req: Request & { userId?: string },
  ): Promise<DiskReportResult> {
    try {
      return await this.diskInsightService.generateReport(body, req.userId ?? 'default');
    } catch (err) {
      throw toHttpException(err);
    }
  }

  /** POST /api/disk/followup：详情面板内对话框式追问 */
  @Post('followup')
  async followup(
    @Body(new ZodValidationPipe(FollowupRequestSchema, { label: 'DiskFollowup' }))
    body: z.infer<typeof FollowupRequestSchema>,
  ): Promise<{ answer: string }> {
    try {
      return await this.diskInsightService.followUp(body);
    } catch (err) {
      throw toHttpException(err);
    }
  }

  /**
   * POST /api/disk/chat（SSE）：带客户端工具的目录对话
   *
   * 链路：模型要求调用工具 → 这里推 disk_tool_call → 客户端 Rust 执行 →
   * POST /api/disk/tool-result → 唤醒这里挂起的 Promise → 模型继续推理。
   * 挂起/唤醒/超时/幂等全部由 remote-tool-bridge 负责，本方法只管转成 SSE。
   */
  @Post('chat')
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  async chat(
    @Body(new ZodValidationPipe(ChatRequestSchema, { label: 'DiskChat' }))
    body: z.infer<typeof ChatRequestSchema>,
    @Req() req: Request & { userId?: string },
    @Res() res: Response,
  ): Promise<void> {
    const userId = req.userId ?? 'default';
    const { sessionId } = body;
    // 会话键加用户前缀：sessionId 由客户端生成，若两用户撞了同一个 id，
    // 直接用它做清理键会把别人的挂起调用一起 reject（跨用户干扰）
    const bridgeSessionId = `${userId}:${sessionId}`;

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // 关闭 Nginx 缓冲，保证工具调用指令实时下发
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    // 工具调用可能等待客户端 20s（Rust 扫描 + 回传），中间没有任何字节下发，
    // 代理/防火墙的空闲超时会把连接掐掉。与项目其它 SSE 端点一致，5s 心跳保活。
    const heartbeat = startHeartbeat(res, 5000);

    // 客户端断开后不能再写 SSE，且必须把挂起的工具调用全部 reject，
    // 否则 Promise 永远悬挂、Service 的生成器无法结束
    let closed = false;
    const onClose = (): void => {
      closed = true;
      cleanupSession(bridgeSessionId, '客户端连接已断开');
    };
    res.on('close', onClose);

    const exec: DiskToolExecutor = async (call) =>
      awaitToolResult({
        toolCallId: call.toolCallId,
        sessionId: bridgeSessionId,
        userId,
        toolName: call.name,
        notify: () => {
          if (closed) throw new Error('客户端连接已断开');
          // 进度文案已由 disk_activity 单独推送，这里只下发需要在客户端执行的指令
          sendDiskEvent(res, 'disk_tool_call', {
            toolCallId: call.toolCallId,
            name: call.name,
            args: call.args,
          });
        },
      });

    try {
      for await (const ev of this.diskInsightService.streamChat(
        body,
        exec,
        () => closed,
        // 识别缓存作用域 = 用户 + 客户端实例：frn 只在本机本卷内有意义
        `${userId}:${body.clientId}`,
      )) {
        if (closed) break;
        switch (ev.type) {
          case 'activity':
            sendDiskEvent(res, 'disk_activity', { text: ev.text });
            break;
          case 'final':
            sendDiskEvent(res, 'disk_final', {
              answer: ev.answer,
              identity: ev.identity,
              evidence: ev.identity?.evidence ?? [],
            });
            break;
          case 'error':
            sendDiskEvent(res, 'disk_error', { message: ev.message, code: ev.code });
            break;
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'AI 分析失败，请重试';
      logger.error('目录对话失败', {
        module: MODULE,
        sessionId,
        frn: body.context.frn,
        error: message,
      });
      if (!closed) sendDiskEvent(res, 'disk_error', { message });
    } finally {
      stopHeartbeat(heartbeat);
      cleanupSession(bridgeSessionId, '对话已结束');
      res.off('close', onClose);
      if (!closed && !res.writableEnded) res.end();
    }
  }

  /**
   * POST /api/disk/tool-result：客户端回传工具执行结果，唤醒挂起的对话
   *
   * 幂等：等待盒已消费或已超时 → accepted=false + not_found，
   * 前端重复提交不会重复执行副作用。
   */
  @Post('tool-result')
  @Throttle({ default: { ttl: 60000, limit: 120 } })
  toolResult(
    @Body(new ZodValidationPipe(ToolResultSchema, { label: 'DiskToolResult' }))
    body: z.infer<typeof ToolResultSchema>,
    @Req() req: Request & { userId?: string },
  ): { accepted: boolean; reason?: string } {
    const userId = req.userId ?? 'default';
    const outcome = submitToolResult({
      toolCallId: body.toolCallId,
      // 与 chat 侧保持同一命名规则（用户前缀 + 客户端 sessionId）
      sessionId: `${userId}:${body.sessionId}`,
      userId,
      ok: body.ok,
      data: body.data,
      error: body.error,
    });
    if (!outcome.accepted) {
      logger.warn('工具结果未被接受', {
        module: MODULE,
        sessionId: body.sessionId,
        toolCallId: body.toolCallId,
        reason: outcome.reason,
      });
    }
    return outcome;
  }
}
