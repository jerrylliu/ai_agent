/**
 * 文档版本管理控制器
 * 路由前缀：/documents
 * 所有日志使用 Winston logger
 */

import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Patch,
  Body,
  Param,
  Query,
  Res,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  ParseIntPipe,
  HttpException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { DocumentService } from '../services/document.service';
import { DocumentScanService } from '../services/document-scan.service';
import { DocumentSchedulerService } from '../services/document-scheduler.service';
import { TableOpsService } from '../services/table-ops.service';
import { ConfirmRequestSchema } from '../fundamentals/table-ops/clarify';
import {
  VersionStatus,
  DocumentVersion,
} from '../entities/document-version.entity';
import { OptionalAuthGuard } from '../auth/optional-auth.guard';
import { logger } from '../fundamentals/logger';
import { z } from 'zod';
import { ZodValidationPipe } from '../fundamentals/zod-validation.pipe';
import { encrypt } from '../fundamentals/crypto';
import {
  getMineruConfigStatus,
  updateRuntimeConfig,
  RuntimeConfigValidationError,
} from '../fundamentals/runtime-config';

function serializeVersion(v: DocumentVersion) {
  return { ...v, fileSize: Number(v.fileSize) };
}

function serializeVersions(versions: DocumentVersion[]) {
  return versions.map(serializeVersion);
}

// ==================== 限流策略（读写分离） ====================
// 背景：全局 ThrottlerGuard 默认 10 次/分钟（auth.module.ts），文档管理页的
// 查询/轮询接口（版本状态轮询、切换文档时的联动查询）正常操作即可打爆配额，
// 触发 ThrottlerException: Too Many Requests。
// 策略：类级放宽到 60 次/分钟（与 chat / knowledge-source 控制器对齐）；
// 写操作统一收紧回 10 次/分钟，防刷强度与原全局默认一致。

/** 写操作限流：10 次/分钟（上传/发布/删除/复核/定时任务手动触发等重操作防刷） */
const WRITE_THROTTLE = { default: { ttl: 60000, limit: 10 } };

// ==================== AI 表格指令（M2 指令下推） ====================

/** 表格指令入参 schema：指令 + 当前 sheet 结构化文本（编辑器序列化产物） */
const RunTableOpsSchema = z.object({
  instruction: z.string().min(1).max(2000),
  sheetText: z.string().min(1).max(3_000_000),
  // 已保存文档传入后，执行结果先过该文档的表格规则（功能 5 规则门禁）；未保存文档省略
  documentId: z.number().int().positive().optional(),
});
type RunTableOpsDto = z.infer<typeof RunTableOpsSchema>;

/**
 * clarify 确认入参 schema（两阶段交互第二阶段）：在 clarify 协议的
 * ConfirmRequestSchema（执行基底 + 反问载荷回传 + 用户选定策略）基础上
 * 扩展原始指令与规则门禁用的 documentId
 */
const ConfirmTableOpsSchema = ConfirmRequestSchema.extend({
  // 原始指令（AI 映射策略转语义填充时作映射提示）
  instruction: z.string().max(2000).optional(),
  documentId: z.number().int().positive().optional(),
});
type ConfirmTableOpsDto = z.infer<typeof ConfirmTableOpsSchema>;

// ==================== MinerU 解析配置（运行时可配） ====================

/**
 * MinerU 配置更新入参
 *
 * apiToken 传明文（服务端加密后存储）：
 * - 非空 → 保存为运行时 Token
 * - 空串 → 清除运行时 Token（回退 .env）
 * - 不传（undefined）→ 保持现有 Token 不变
 */
const UpdateMineruConfigSchema = z.object({
  enabled: z.boolean().optional(),
  apiToken: z.string().max(500).optional(),
  modelVersion: z.string().max(50).optional(),
});
type UpdateMineruConfigDto = z.infer<typeof UpdateMineruConfigSchema>;

@Controller('documents')
// 类级读限流：60 次/分钟，覆盖列表查询 + 版本状态轮询场景
@Throttle({ default: { ttl: 60000, limit: 60 } })
@UseGuards(OptionalAuthGuard)
export class DocumentController {
  constructor(
    private readonly documentService: DocumentService,
    private readonly schedulerService: DocumentSchedulerService,
    private readonly documentScanService: DocumentScanService,
    private readonly tableOpsService: TableOpsService,
  ) {}

  // ==================== AI 表格指令（M2 指令下推） ====================

  /**
   * POST /documents/table-ops
   * AI 表格指令（SSE 流式响应）：自然语言 → ReAct 工具循环（LLM 逐轮决策操作，
   * 执行器精确执行，结果实时推送）→ 最终 result 事件携带新文本+报告。
   *
   * SSE 事件流：
   *   event: progress  data: {seq, phase:'thought'|'action'|'observation', text}  —— 逐轮实时进度
   *   event: result    data: TableOpsRunResult（与旧 REST 响应体形状一致，另含 summary）
   *   data: [DONE]     —— 流结束标记
   *
   * 无副作用：不写库，前端确认应用后由用户保存走既有版本链。
   * 前端兼容：非 text/event-stream 响应（旧后端/网关降级）按 JSON 解析（api.ts 兜底）。
   */
  @Post('table-ops')
  @Throttle(WRITE_THROTTLE)
  async runTableOps(
    @Body(new ZodValidationPipe(RunTableOpsSchema, { label: 'RunTableOps' }))
    body: RunTableOpsDto,
    @Res() res: Response,
  ): Promise<void> {
    logger.info('收到 AI 表格指令请求', {
      module: 'DocumentController',
      instructionLength: body.instruction.length,
      sheetTextLength: body.sheetText.length,
    });
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    // 禁用 Nginx 等反向代理的响应缓冲，保证进度事件实时到达
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const send = (event: string, data: unknown): void => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    try {
      const result = await this.tableOpsService.run(
        body.instruction,
        body.sheetText,
        body.documentId,
        (progressEvent) => send('progress', progressEvent),
      );
      send('result', result);
    } catch (err) {
      // SSE 已开始，不能改状态码——错误作为 result 事件下发（前端按失败展示）
      logger.error('AI 表格指令 SSE 执行异常', {
        module: 'DocumentController',
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
      send('result', {
        ok: false,
        message: err instanceof Error ? err.message : '表格指令执行失败',
      });
    } finally {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }

  /**
   * POST /documents/table-ops/confirm
   * clarify 确认（两阶段交互第二阶段）：用户在确认卡选定策略后回传 →
   * 编译为确定性 ops（无 LLM）→ 执行器精确执行 → 规则门禁。
   *
   * SSE 事件流与 table-ops 一致（progress + result + [DONE]）；clarify 反问
   * 通过 result 事件的 clarify 字段下发（ok=true 但未修改数据），无独立事件类型。
   *
   * TOCTOU 防护：sheetTextHash 必须与反问时一致，表格被编辑过则拒绝。
   */
  @Post('table-ops/confirm')
  @Throttle(WRITE_THROTTLE)
  async confirmTableOps(
    @Body(
      new ZodValidationPipe(ConfirmTableOpsSchema, {
        label: 'ConfirmTableOps',
      }),
    )
    body: ConfirmTableOpsDto,
    @Res() res: Response,
  ): Promise<void> {
    logger.info('收到 clarify 确认请求', {
      module: 'DocumentController',
      clarifyKind: body.clarify.kind,
      strategyTypes: body.strategies.map((s) => s.type).join(','),
      sheetTextLength: body.sheetText.length,
    });
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const send = (event: string, data: unknown): void => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    try {
      const result = await this.tableOpsService.confirm({
        sheetText: body.sheetText,
        sheetTextHash: body.sheetTextHash,
        liveSheetText: body.liveSheetText,
        clarify: body.clarify,
        strategies: body.strategies,
        instruction: body.instruction,
        documentId: body.documentId,
        onProgress: (progressEvent) => send('progress', progressEvent),
      });
      send('result', result);
    } catch (err) {
      logger.error('clarify 确认 SSE 执行异常', {
        module: 'DocumentController',
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
      send('result', {
        ok: false,
        message: err instanceof Error ? err.message : '确认执行失败',
      });
    } finally {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }

  /**
   * POST /documents/upload
   * 上传文档（新建文档或新增版本）
   */
  @Post('upload')
  @Throttle(WRITE_THROTTLE)
  @UseInterceptors(FileInterceptor('file'))
  async uploadDocument(
    @UploadedFile() file: any,
    @Body('documentId') documentIdStr?: string,
    @Body('title') title?: string,
    @Body('description') description?: string,
    @Body('tags') tagsStr?: string,
    @Body() body?: any,
  ) {
    try {
      if (!file) {
        throw new HttpException('请选择要上传的文件', 400);
      }

      const operator = body?.userId || 'anonymous';
      const documentId = documentIdStr
        ? parseInt(documentIdStr, 10)
        : undefined;
      const tags = tagsStr ? JSON.parse(tagsStr) : undefined;

      const originalname = Buffer.from(file.originalname, 'latin1').toString(
        'utf8',
      );

      const result = await this.documentService.uploadDocument(
        {
          buffer: file.buffer,
          originalname,
          size: file.size,
          mimetype: file.mimetype,
        },
        { documentId, title, description, tags, operator },
      );

      return {
        success: true,
        message: `文档上传成功，版本 v${result.version.versionNumber} 正在解析中`,
        document: result.document,
        version: serializeVersion(result.version),
      };
    } catch (error: any) {
      logger.error('文档上传失败', {
        module: 'DocumentController',
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * POST /documents/save-draft
   * 编辑器草稿保存：按文件名匹配创建文档或新增版本
   *
   * 用于聊天输入框上传的文件（上传时仅解析不入库，保存时才走版本管理）。
   * Body: { fileName: string, contentJson: object, contentText: string }
   */
  @Post('save-draft')
  @Throttle(WRITE_THROTTLE)
  async saveDraft(
    @Body()
    body: {
      fileName: string;
      contentJson: unknown;
      contentText: string;
    },
  ) {
    try {
      if (!body.fileName) {
        throw new HttpException('文件名不能为空', 400);
      }
      if (body.contentJson === undefined || body.contentJson === null) {
        throw new HttpException('contentJson 不能为空', 400);
      }

      const result = await this.documentService.saveByFilename(
        body.fileName,
        body.contentJson,
        body.contentText ?? '',
      );

      return {
        success: true,
        message: result.isNew ? '文档创建成功' : '已新增版本',
        document: result.document,
        version: result.version ? serializeVersion(result.version) : null,
        isNew: result.isNew,
      };
    } catch (error: any) {
      logger.error('草稿保存失败', {
        module: 'DocumentController',
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * GET /documents
   * 列出所有文档
   */
  @Get()
  async listDocuments() {
    try {
      const documents = await this.documentService.listDocuments();
      return { success: true, documents };
    } catch (error: any) {
      logger.error('获取文档列表失败', {
        module: 'DocumentController',
        error: error.message,
      });
      throw new HttpException(error.message, 500);
    }
  }

  /**
   * GET /documents/by-title?title=xxx
   * 按标题查找文档（用于编辑器草稿模式按文件名匹配已有文档）
   */
  @Get('by-title')
  async findByTitle(@Query('title') title: string) {
    try {
      if (!title) {
        throw new HttpException('title 不能为空', 400);
      }
      const document = await this.documentService.findByTitle(title);
      return { success: true, document };
    } catch (error: any) {
      logger.error('按标题查找文档失败', {
        module: 'DocumentController',
        title,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * POST /documents/batch-archive
   * 批量归档
   */
  @Post('batch-archive')
  @Throttle(WRITE_THROTTLE)
  async batchArchive(
    @Body('versionIds') versionIds: number[],
    @Body('operator') operator?: string,
  ) {
    try {
      const count = await this.documentService.batchArchive(
        versionIds,
        operator || 'anonymous',
      );
      return { success: true, message: `已归档 ${count} 个版本` };
    } catch (error: any) {
      logger.error('批量归档失败', {
        module: 'DocumentController',
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * POST /documents/batch-delete
   * 批量删除
   */
  @Post('batch-delete')
  @Throttle(WRITE_THROTTLE)
  async batchDelete(
    @Body('versionIds') versionIds: number[],
    @Body('operator') operator?: string,
  ) {
    try {
      const count = await this.documentService.batchDelete(
        versionIds,
        operator || 'anonymous',
      );
      return { success: true, message: `已删除 ${count} 个版本` };
    } catch (error: any) {
      logger.error('批量删除失败', {
        module: 'DocumentController',
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  // ==================== 定时任务手动触发 ====================

  /**
   * POST /documents/scheduler/scan-archived
   * 扫描超过 90 天的 archived 版本
   */
  @Post('scheduler/scan-archived')
  @Throttle(WRITE_THROTTLE)
  async scanArchivedVersions() {
    try {
      const oldVersions = await this.schedulerService.scanArchivedVersions();
      return {
        success: true,
        count: oldVersions.length,
        versions: oldVersions,
      };
    } catch (error: any) {
      logger.error('扫描 archived 版本失败', {
        module: 'DocumentController',
        error: error.message,
      });
      throw new HttpException(error.message, 500);
    }
  }

  /**
   * POST /documents/scheduler/verify-vectors
   * 校验向量一致性
   */
  @Post('scheduler/verify-vectors')
  @Throttle(WRITE_THROTTLE)
  async verifyVectorConsistency() {
    try {
      const result = await this.schedulerService.verifyVectorConsistency();
      return { success: true, ...result };
    } catch (error: any) {
      logger.error('向量一致性校验失败', {
        module: 'DocumentController',
        error: error.message,
      });
      throw new HttpException(error.message, 500);
    }
  }

  /**
   * POST /documents/scheduler/clean-orphans
   * 清理孤岛向量
   */
  @Post('scheduler/clean-orphans')
  @Throttle(WRITE_THROTTLE)
  async cleanOrphans() {
    try {
      const count = await this.schedulerService.cleanOrphans();
      return { success: true, message: `已清理 ${count} 个孤岛向量` };
    } catch (error: any) {
      logger.error('清理孤岛向量失败', {
        module: 'DocumentController',
        error: error.message,
      });
      throw new HttpException(error.message, 500);
    }
  }

  /**
   * POST /documents/scheduler/retry-failed-ops
   * 重试失败的向量操作
   */
  @Post('scheduler/retry-failed-ops')
  @Throttle(WRITE_THROTTLE)
  async retryFailedOps() {
    try {
      const result = await this.schedulerService.retryFailedOps();
      return {
        success: true,
        message: `已重试 ${result.retried}/${result.total} 个向量操作`,
        ...result,
      };
    } catch (error: any) {
      logger.error('重试向量操作失败', {
        module: 'DocumentController',
        error: error.message,
      });
      throw new HttpException(error.message, 500);
    }
  }

  /**
   * POST /documents/scheduler/clean-audit-logs
   * 清理过期审计日志
   */
  @Post('scheduler/clean-audit-logs')
  @Throttle(WRITE_THROTTLE)
  async cleanAuditLogs() {
    try {
      const count = await this.schedulerService.cleanOldAuditLogs();
      return { success: true, message: `已清理 ${count} 条过期审计日志` };
    } catch (error: any) {
      logger.error('清理审计日志失败', {
        module: 'DocumentController',
        error: error.message,
      });
      throw new HttpException(error.message, 500);
    }
  }

  /**
   * POST /documents/scheduler/fix-draft-vectors
   * 修复 draft 状态的向量（将 versionStatus=draft 更新为 active）
   */
  @Post('scheduler/fix-draft-vectors')
  @Throttle(WRITE_THROTTLE)
  async fixDraftVectors() {
    try {
      const result = await this.schedulerService.fixDraftVectors();
      return {
        success: true,
        message: `已修复 ${result.fixedChromaCount} 个 ChromaDB 向量和 ${result.fixedBM25Count} 个 BM25 文档`,
        ...result,
      };
    } catch (error: any) {
      logger.error('修复 draft 向量失败', {
        module: 'DocumentController',
        error: error.message,
      });
      throw new HttpException(error.message, 500);
    }
  }

  @Get('pending-ops')
  async getPendingOps() {
    try {
      const ops = await this.documentService.getPendingVectorOps();
      return { success: true, ops };
    } catch (error: any) {
      logger.error('获取重试队列失败', {
        module: 'DocumentController',
        error: error.message,
      });
      throw new HttpException(error.message, 500);
    }
  }

  /**
   * GET /documents/mineru-config
   * 查询 MinerU PDF 解析的运行时配置状态
   *
   * Token 永不回传明文，只回传是否已配置（hasToken）与来源（前端设置 / 服务器 .env）
   */
  @Get('mineru-config')
  getMineruConfig() {
    return { success: true, ...getMineruConfigStatus() };
  }

  /**
   * PUT /documents/mineru-config
   * 更新 MinerU 运行时配置：立即生效 + 持久化到 runtime-config.json（重启不丢）
   *
   * 字段语义见 UpdateMineruConfigSchema 注释；全部字段可选，未传字段保持不变
   */
  @Put('mineru-config')
  @Throttle(WRITE_THROTTLE)
  updateMineruConfig(
    @Body(
      new ZodValidationPipe(UpdateMineruConfigSchema, {
        label: 'UpdateMineruConfig',
      }),
    )
    body: UpdateMineruConfigDto,
  ) {
    try {
      const patch: {
        enabled?: boolean;
        apiTokenEncrypted?: string;
        modelVersion?: string;
      } = {};
      if (body.enabled !== undefined) patch.enabled = body.enabled;
      if (body.modelVersion !== undefined) {
        patch.modelVersion = body.modelVersion.trim();
      }
      if (body.apiToken !== undefined) {
        const trimmed = body.apiToken.trim();
        patch.apiTokenEncrypted = trimmed ? encrypt(trimmed) : '';
      }
      if (Object.keys(patch).length > 0) {
        updateRuntimeConfig({ mineru: patch });
      }
      logger.info('MinerU 运行时配置已更新', {
        module: 'DocumentController',
        enabledChanged: body.enabled !== undefined,
        modelVersionChanged: body.modelVersion !== undefined,
        tokenChanged: body.apiToken !== undefined,
      });
      return { success: true, ...getMineruConfigStatus() };
    } catch (error: any) {
      logger.error('保存 MinerU 配置失败', {
        module: 'DocumentController',
        error: error.message,
      });
      // 配置写入校验失败属用户输入问题转 400，其余按服务端错误处理
      const status = error instanceof RuntimeConfigValidationError ? 400 : 500;
      throw new HttpException(error.message, status);
    }
  }

  /**
   * POST /documents/pending-ops/:id/retry
   * 手动重试单条待处理向量操作
   *
   * reason=source-unavailable 表示源文件已丢失，重试无效，需重新上传文档。
   */
  @Post('pending-ops/:id/retry')
  @Throttle(WRITE_THROTTLE)
  async retrySingleOp(@Param('id', ParseIntPipe) id: number) {
    try {
      const result = await this.documentService.retrySingleVectorOp(id);
      return {
        success: result.success,
        error: result.error,
        reason: result.reason,
      };
    } catch (error: any) {
      logger.error('单条重试失败', {
        module: 'DocumentController',
        opId: id,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  @Delete('pending-ops/:id')
  @Throttle(WRITE_THROTTLE)
  async deletePendingOp(@Param('id', ParseIntPipe) id: number) {
    try {
      await this.documentService.deletePendingVectorOp(id);
      return { success: true, message: '已清除重试队列记录' };
    } catch (error: any) {
      logger.error('清除重试队列记录失败', {
        module: 'DocumentController',
        opId: id,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  // ==================== 注入扫描人工复核 ====================

  /**
   * GET /documents/scan/pending-reviews
   * 查询待人工复核的版本列表（扫描判定为可疑）
   *
   * 注意：字面量路由必须声明在 :id 参数路由之前，避免被参数路由吞掉
   */
  @Get('scan/pending-reviews')
  async getPendingScanReviews() {
    try {
      const items = await this.documentScanService.listPendingReviews();
      return {
        success: true,
        items: items.map((item) => ({
          version: serializeVersion(item.version),
          documentTitle: item.documentTitle,
        })),
      };
    } catch (error: any) {
      logger.error('获取待复核列表失败', {
        module: 'DocumentController',
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * POST /documents/scan/approve-all
   * 批量复核通过（全部确认）：串行放行复核队列中全部待复核版本
   *
   * 单条失败不中断其余条目，返回成功与失败明细（失败项保留在复核队列）。
   * 必须声明在 scan/:versionId/... 参数路由之前，避免被参数路由吞掉。
   */
  @Post('scan/approve-all')
  @Throttle(WRITE_THROTTLE)
  async approveAllScanReviews(@Body('operator') operator?: string) {
    try {
      const result = await this.documentScanService.approveAllPending(
        operator || 'anonymous',
      );
      return { success: true, ...result };
    } catch (error: any) {
      logger.error('批量复核通过失败', {
        module: 'DocumentController',
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * POST /documents/scan/:versionId/approve
   * 复核通过：校验内容未被篡改后发布该版本到知识库
   */
  @Post('scan/:versionId/approve')
  @Throttle(WRITE_THROTTLE)
  async approveScanReview(
    @Param('versionId', ParseIntPipe) versionId: number,
    @Body('operator') operator?: string,
  ) {
    try {
      const version = await this.documentScanService.approveVersion(
        versionId,
        operator || 'anonymous',
      );
      return { success: true, version: serializeVersion(version) };
    } catch (error: any) {
      logger.error('复核通过失败', {
        module: 'DocumentController',
        versionId,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * POST /documents/scan/:versionId/reject
   * 复核拒绝：该版本不允许发布
   */
  @Post('scan/:versionId/reject')
  @Throttle(WRITE_THROTTLE)
  async rejectScanReview(
    @Param('versionId', ParseIntPipe) versionId: number,
    @Body('operator') operator?: string,
    @Body('reason') reason?: string,
  ) {
    try {
      const version = await this.documentScanService.rejectVersion(
        versionId,
        operator || 'anonymous',
        reason,
      );
      return { success: true, version: serializeVersion(version) };
    } catch (error: any) {
      logger.error('复核拒绝失败', {
        module: 'DocumentController',
        versionId,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * POST /documents/:id/versions/:versionId/publish
   * 发布版本到知识库（先经过注入扫描门禁，再向量化 + 激活）
   *
   * 用户在编辑器中编辑文档后，手动触发将编辑后的内容入向量库。
   * - 扫描通过：向量化入库（DRAFT → 激活；ACTIVE → 删旧向量重新入库）
   * - 待人工复核 / 命中拦截级：不入库，进入安全复核队列，返回 scanGate.verdict = needs_review
   *   （拦截级不再自动拒绝，由人工在复核队列确认通过或拒绝）
   * - 扫描门禁关闭（DOC_SCAN_ENABLED=false）：scanGate = null，行为与旧版一致
   */
  @Post(':id/versions/:versionId/publish')
  @Throttle(WRITE_THROTTLE)
  async publishToVectorStore(
    @Param('id', ParseIntPipe) id: number,
    @Param('versionId', ParseIntPipe) versionId: number,
    @Body('operator') operator?: string,
  ) {
    try {
      const result = await this.documentScanService.publishWithScanGate(
        versionId,
        operator || 'anonymous',
      );
      return {
        success: true,
        version: serializeVersion(result.version),
        scanGate: result.scanGate,
      };
    } catch (error: any) {
      logger.error('发布到知识库失败', {
        module: 'DocumentController',
        versionId,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * GET /documents/:id/versions
   * 列出某文档的所有版本
   */
  @Get(':id/versions')
  async listVersions(@Param('id', ParseIntPipe) id: number) {
    try {
      const versions = await this.documentService.listVersions(id);
      return { success: true, versions: serializeVersions(versions) };
    } catch (error: any) {
      logger.error('获取版本列表失败', {
        module: 'DocumentController',
        documentId: id,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * GET /documents/:id/versions/:versionId
   * 获取特定版本详情
   */
  @Get(':id/versions/:versionId')
  async getVersion(
    @Param('id', ParseIntPipe) id: number,
    @Param('versionId', ParseIntPipe) versionId: number,
  ) {
    try {
      const version = await this.documentService.getVersion(versionId);
      return { success: true, version: serializeVersion(version) };
    } catch (error: any) {
      logger.error('获取版本详情失败', {
        module: 'DocumentController',
        versionId,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * GET /documents/:id/versions/:versionId/status
   * 轮询版本解析进度
   */
  @Get(':id/versions/:versionId/status')
  async getVersionStatus(
    @Param('id', ParseIntPipe) id: number,
    @Param('versionId', ParseIntPipe) versionId: number,
  ) {
    try {
      const status = await this.documentService.getVersionStatus(versionId);
      return { success: true, ...status };
    } catch (error: any) {
      logger.error('获取版本状态失败', {
        module: 'DocumentController',
        versionId,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * GET /documents/:id/versions/:versionId/download
   * 下载历史版本原文件
   */
  @Get(':id/versions/:versionId/download')
  async downloadVersion(
    @Param('id', ParseIntPipe) id: number,
    @Param('versionId', ParseIntPipe) versionId: number,
    @Res() res: Response,
  ) {
    try {
      const result = await this.documentService.downloadVersion(versionId);
      if (!result) {
        return res.status(404).json({ success: false, message: '文件不存在' });
      }

      const mimeTypeMap: Record<string, string> = {
        pdf: 'application/pdf',
        docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        txt: 'text/plain',
        md: 'text/markdown',
        csv: 'text/csv',
      };

      res.setHeader(
        'Content-Type',
        mimeTypeMap[result.fileType] || 'application/octet-stream',
      );
      const encodedName = encodeURIComponent(result.fileName);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${encodedName}"; filename*=UTF-8''${encodedName}`,
      );
      res.send(result.buffer);
    } catch (error: any) {
      logger.error('下载版本文件失败', {
        module: 'DocumentController',
        versionId,
        error: error.message,
      });
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  /**
   * GET /documents/:id/versions/:versionId/export?format=md|txt|docx|xlsx|pdf&withFormulas=1
   * 导出指定版本内容到指定格式（包含编辑后的最新内容）。
   * xlsx 专用 withFormulas=1：LookupFill 关联填充改写为 INDEX/MATCH 真实公式
   */
  @Get(':id/versions/:versionId/export')
  async exportVersion(
    @Param('id', ParseIntPipe) id: number,
    @Param('versionId', ParseIntPipe) versionId: number,
    @Query('format') format: 'md' | 'txt' | 'docx' | 'xlsx' | 'pdf',
    @Query('withFormulas') withFormulas: string | undefined,
    @Res() res: Response,
  ) {
    try {
      if (!['md', 'txt', 'docx', 'xlsx', 'pdf'].includes(format)) {
        return res.status(400).json({
          success: false,
          message: 'format 仅支持 md / txt / docx / xlsx / pdf',
        });
      }

      const result = await this.documentService.exportVersion(
        versionId,
        format,
        {
          withFormulas: withFormulas === '1' || withFormulas === 'true',
        },
      );
      res.setHeader('Content-Type', result.mimeType);
      const encodedName = encodeURIComponent(result.fileName);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${encodedName}"; filename*=UTF-8''${encodedName}`,
      );
      res.send(result.buffer);
    } catch (error: any) {
      logger.error('导出版本失败', {
        module: 'DocumentController',
        versionId,
        format,
        error: error.message,
      });
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  /**
   * PATCH /documents/:id/versions/:versionId
   * 修改版本状态
   */
  @Patch(':id/versions/:versionId')
  @Throttle(WRITE_THROTTLE)
  async updateVersionStatus(
    @Param('id', ParseIntPipe) id: number,
    @Param('versionId', ParseIntPipe) versionId: number,
    @Body('status') status: VersionStatus,
    @Body('operator') operator?: string,
  ) {
    try {
      const version = await this.documentService.updateVersionStatus(
        versionId,
        status,
        operator || 'anonymous',
      );
      return { success: true, version: serializeVersion(version) };
    } catch (error: any) {
      logger.error('修改版本状态失败', {
        module: 'DocumentController',
        versionId,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * GET /documents/:id
   * 获取文档元信息（标题、描述、标签等，不含编辑器内容）
   */
  @Get(':id')
  async getDocument(@Param('id', ParseIntPipe) id: number) {
    try {
      return await this.documentService.getDocument(id);
    } catch (error: any) {
      logger.error('获取文档详情失败', {
        module: 'DocumentController',
        documentId: id,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * GET /documents/:id/content
   * 获取富文本编辑器内容（Tiptap JSON）
   */
  @Get(':id/content')
  async getDocumentContent(@Param('id', ParseIntPipe) id: number) {
    try {
      const content = await this.documentService.getDocumentContent(id);
      return { success: true, ...content };
    } catch (error: any) {
      logger.error('获取文档内容失败', {
        module: 'DocumentController',
        documentId: id,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * PUT /documents/:id/content
   * 保存富文本编辑器内容
   * Body: { contentJson: object, contentText: string }
   */
  @Put(':id/content')
  @Throttle(WRITE_THROTTLE)
  async saveDocumentContent(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { contentJson: unknown; contentText?: string },
  ) {
    try {
      if (body.contentJson === undefined || body.contentJson === null) {
        throw new HttpException('contentJson 不能为空', 400);
      }
      const document = await this.documentService.saveDocumentContent(id, {
        contentJson: body.contentJson,
        contentText: body.contentText ?? '',
      });
      return {
        success: true,
        contentUpdatedAt: document.contentUpdatedAt,
      };
    } catch (error: any) {
      logger.error('保存文档内容失败', {
        module: 'DocumentController',
        documentId: id,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * PUT /documents/:id
   * 修改文档元信息
   */
  @Put(':id')
  @Throttle(WRITE_THROTTLE)
  async updateDocument(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { title?: string; description?: string; tags?: string[] },
  ) {
    try {
      const document = await this.documentService.updateDocument(id, body);
      return { success: true, document };
    } catch (error: any) {
      logger.error('修改文档信息失败', {
        module: 'DocumentController',
        documentId: id,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * POST /documents/:id/rollback
   * 回滚到指定版本
   */
  @Post(':id/rollback')
  @Throttle(WRITE_THROTTLE)
  async rollbackVersion(
    @Param('id', ParseIntPipe) id: number,
    @Body('versionId') versionId: number,
    @Body('operator') operator?: string,
  ) {
    try {
      const version = await this.documentService.rollbackVersion(
        id,
        versionId,
        operator || 'anonymous',
      );
      return {
        success: true,
        message: `已回滚到版本 v${version.versionNumber}`,
        version: serializeVersion(version),
      };
    } catch (error: any) {
      logger.error('版本回滚失败', {
        module: 'DocumentController',
        documentId: id,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * DELETE /documents/:id/versions/:versionId
   * 删除特定版本
   */
  @Delete(':id/versions/:versionId')
  @Throttle(WRITE_THROTTLE)
  async deleteVersion(
    @Param('id', ParseIntPipe) id: number,
    @Param('versionId', ParseIntPipe) versionId: number,
    @Body('operator') operator?: string,
  ) {
    try {
      await this.documentService.deleteVersion(
        versionId,
        operator || 'anonymous',
      );
      return { success: true, message: '版本已删除' };
    } catch (error: any) {
      logger.error('删除版本失败', {
        module: 'DocumentController',
        versionId,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * DELETE /documents/:id
   * 删除整个文档
   */
  @Delete(':id')
  @Throttle(WRITE_THROTTLE)
  async deleteDocument(
    @Param('id', ParseIntPipe) id: number,
    @Body('operator') operator?: string,
  ) {
    try {
      await this.documentService.deleteDocument(id, operator || 'anonymous');
      return { success: true, message: '文档已删除' };
    } catch (error: any) {
      logger.error('删除文档失败', {
        module: 'DocumentController',
        documentId: id,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * GET /documents/:id/diff?v1=x&v2=y
   * 对比两个版本的文本差异
   */
  @Get(':id/diff')
  async diffVersions(
    @Param('id', ParseIntPipe) id: number,
    @Query('v1', ParseIntPipe) v1: number,
    @Query('v2', ParseIntPipe) v2: number,
  ) {
    try {
      const changes = await this.documentService.diffVersions(id, v1, v2);
      return { success: true, diff: changes };
    } catch (error: any) {
      logger.error('版本对比失败', {
        module: 'DocumentController',
        documentId: id,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }

  /**
   * GET /documents/:id/audit-log
   * 查询文档操作历史
   */
  @Get(':id/audit-log')
  async getAuditLog(@Param('id', ParseIntPipe) id: number) {
    try {
      const logs = await this.documentService.getAuditLog(id);
      return { success: true, logs };
    } catch (error: any) {
      logger.error('获取审计日志失败', {
        module: 'DocumentController',
        documentId: id,
        error: error.message,
      });
      throw new HttpException(error.message, error.status || 500);
    }
  }
}
