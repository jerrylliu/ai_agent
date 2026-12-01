/**
 * 磁盘分析入口工具（主聊天）
 *
 * 当用户在主聊天里表达"清理磁盘 / 空间不足 / 哪些文件能删"的诉求时，
 * 模型调用本工具 → 通过 SSE 推一张「磁盘分析」入口卡片 → 用户点击才打开
 * 独立窗口（若用户已开启"自动打开"开关，客户端收到卡片后会直接弹窗并预选盘符）。
 *
 * 边界（与磁盘分析方案一致）：
 * - 只读：本工具不扫描、不删除、不接触文件系统，只发一张卡片事件
 * - 自动打开 / 自动扫描都由客户端决定：服务端只透传 autoOpenDisk 影响回复措辞
 * - 无 SSE 连接（如飞书渠道）时降级为文字说明，不报错
 * - 不在服务端触发任何磁盘操作，避免"AI 以为自己在清理"的错觉
 */

import type { Response } from 'express';
import { z } from 'zod';

import { logger } from '../logger';
import {
  isDiskConceptQuestion,
  extractDeliveryIntent,
  matchesDeepScanIntent,
} from '../disk-intent';
import { sendDiskActionCard, type DiskActionCardPayload } from '../sse-writer';
import { buildToolJsonSchema, safeParseToolParams } from './_helpers';

export const suggestDiskCleanupParamsSchema = z.object({
  volume: z
    .string()
    .regex(/^[A-Za-z]:$/)
    .optional()
    .describe('用户提到的盘符，如 "C:"；用户没提盘符就不要填'),
  reason: z
    .string()
    .min(1)
    .max(120)
    .describe('一句话说明为什么建议打开磁盘分析，引用用户目标（如"清理 C 盘空间"）'),
});

export const suggestDiskCleanupSchema = buildToolJsonSchema(
  'suggest_disk_cleanup',
  '当用户想清理磁盘、释放空间、磁盘满了、空间不足、想扫描/检查磁盘、想看什么最占地方或哪些能删时调用：在对话里给用户一张「磁盘分析」入口卡片。'
    + '用户要求"扫描后出一份报告""把磁盘分析报告发到飞书/邮箱"时也调用本工具：卡片会带上发送诉求，'
    + '用户说"深度扫描/彻底扫描/看系统目录"时也调用：卡片会带上深度扫描诉求，'
    + '客户端扫描完成后自动基于真实扫描结果生成报告并发送，你不需要、也不能在聊天里编造扫描数据或直接生成报告。'
    + '卡片是入口：用户开启过"自动打开"时客户端会直接弹窗并预选盘符，未开启则点击卡片打开；'
    + '只有管理员权限下才会自动开始扫描，否则等待用户点击开始。不会删除任何文件。'
    + '如果用户只是问某个具体文件或目录是什么，不要调用本工具。'
    + '如果用户只是在问磁盘概念（如“C盘是什么”“磁盘和硬盘的区别”），不要调用本工具，直接文字解释。',
  suggestDiskCleanupParamsSchema,
);

export interface SuggestDiskCleanupResult {
  success: boolean;
  /** 回给模型的口径：卡片已展示，禁止声称已扫描/已清理 */
  message: string;
}

export interface SuggestDiskCleanupContext {
  /** SSE 响应对象；没有则说明当前不是流式网页会话 */
  res?: Response;
  /** 用户原始输入：用于确定性拦截概念性提问（模型偶尔会误调用本工具） */
  originalQuery?: string;
  /** 客户端是否已开启"识别到磁盘意图自动打开分析窗口"（仅影响回复措辞） */
  autoOpenDisk?: boolean;
  /**
   * 请求级磁盘入口卡片收集器（由 prompt.ts 每次请求独立创建）
   *
   * 卡片必须随助手消息在服务端落库：否则服务端自动保存后广播触发的会话刷新
   * 会用"没有卡片"的数据库行覆盖前端内存，表现为卡片闪一下消失。
   * 收集器与 docIntents 同模式，避免并发请求互相污染。
   */
  diskActions?: DiskActionCardPayload[];
}

/**
 * 执行 suggest_disk_cleanup：推送入口卡片
 *
 * 返回给模型的文本明确要求"不要声称已经扫描/清理"，
 * 因为真正的扫描与清理必须由用户在磁盘分析窗口里主动发起。
 */
export async function executeSuggestDiskCleanup(
  params: unknown,
  context?: SuggestDiskCleanupContext,
): Promise<SuggestDiskCleanupResult> {
  const parsed = safeParseToolParams(suggestDiskCleanupParamsSchema, params);
  if (!parsed.success) {
    return { success: false, message: `参数不合法：${parsed.error}` };
  }

  const volume = parsed.data.volume?.toUpperCase();

  // 概念性提问（"C盘是什么""磁盘是什么"）不弹卡片：模型可能误调用，
  // 这里用与意图门控同一份规则做确定性拦截，不推送卡片也不登记收集器
  if (isDiskConceptQuestion(context?.originalQuery ?? '')) {
    logger.info('拦截磁盘概念性提问的工具调用', {
      module: 'Tool:suggest_disk_cleanup',
      query: context?.originalQuery,
    });
    return {
      success: true,
      message: '用户只是在询问磁盘相关概念，不要展示入口卡片；请直接用文字解释即可。',
    };
  }

  if (!context?.res) {
    return {
      success: true,
      message:
        '当前渠道无法展示入口卡片。请直接告诉用户：在桌面端左侧「磁盘分析」里可以扫描磁盘、查看占用并识别大文件。',
    };
  }

  const card: DiskActionCardPayload = { volume, reason: parsed.data.reason };

  // 用户点名"深度扫描/彻底扫描"→ 窗口打开后高亮引导用户点「深度扫描」
  //（UAC 前保留一次用户手势）。同样只做确定性解析并透传。
  if (matchesDeepScanIntent(context.originalQuery ?? '')) {
    card.deepScan = true;
  }

  // 用户原话里同时提到飞书/邮箱 → 本轮扫描完成后要自动出报告并发送。
  // 这里只做确定性解析并透传给客户端，绝不在这里声称"已扫描/已发送"。
  const delivery = extractDeliveryIntent(context.originalQuery ?? '');
  if (delivery.requested) {
    card.report = {
      requested: true,
      channels: delivery.channels,
      explicitEmails: delivery.explicitEmails,
      explicitFeishuIds: delivery.explicitFeishuIds,
    };
  }

  // 先登记到请求级收集器：由 prompt.ts 随助手消息一起在服务端落库，
  // 保证会话刷新重建消息时卡片仍存在（不依赖前端富化补写）
  context.diskActions?.push(card);
  sendDiskActionCard(context.res, card);
  logger.info('已推送磁盘分析入口卡片', {
    module: 'Tool:suggest_disk_cleanup',
    volume: volume ?? null,
    autoOpenDisk: context.autoOpenDisk === true,
    reportChannels: card.report?.channels ?? null,
  });

  const channelLabel = delivery.channels
    .map((c) => (c === 'feishu' ? '飞书' : '邮箱'))
    .join('、');
  const deepScanHint = card.deepScan
    ? '用户点名了深度扫描：请告诉用户在窗口里点「深度扫描」按钮并确认系统弹出的管理员授权窗口（UAC），即可完整统计系统保护目录。'
    : '';

  if (delivery.requested) {
    if (context.autoOpenDisk) {
      return {
        success: true,
        message:
          `已在本机打开「磁盘分析」窗口${volume ? `并预选盘符 ${volume}` : '（未指定盘符时默认预选 C 盘）'}。`
          + '若当前以管理员身份运行会自动开始扫描，否则停在已选盘、等待用户点击「开始扫描」。'
          + `扫描完成后系统会基于真实扫描结果生成报告并自动发送到${channelLabel}，无需再让用户确认。`
          + deepScanHint
          + '请告诉用户去窗口查看扫描进度；不要声称已经扫描完成、已经生成报告或已经发送。',
      };
    }
    return {
      success: true,
      message:
        '已在对话里展示「磁盘分析」入口卡片。请告诉用户点击卡片打开、选择盘符并点击「开始扫描」；'
        + `扫描完成后系统会基于真实扫描结果生成报告并自动发送到${channelLabel}，无需再让用户确认。`
        + deepScanHint
        + '不要声称已经扫描完成、已经生成报告或已经发送。',
    };
  }

  if (card.deepScan) {
    if (context.autoOpenDisk) {
      return {
        success: true,
        message:
          `已在本机打开「磁盘分析」窗口${volume ? `并预选盘符 ${volume}` : '（未指定盘符时默认预选 C 盘）'}。`
          + deepScanHint
          + '请告诉用户查看窗口结果；不要声称已经扫描完成或已经清理。',
      };
    }
    return {
      success: true,
      message:
        '已在对话里展示「磁盘分析」入口卡片。请告诉用户点击卡片打开分析窗口。' + deepScanHint
        + '不要声称已经扫描完成或已经清理。',
    };
  }

  if (context.autoOpenDisk) {
    return {
      success: true,
      message:
        `已在本机打开「磁盘分析」窗口${volume ? `并预选盘符 ${volume}` : '（未指定盘符时默认预选 C 盘）'}。`
        + '若当前以管理员身份运行会自动开始扫描，否则停在已选盘、等待用户点击「开始扫描」。'
        + '请告诉用户查看窗口结果；不要声称已经扫描完成或已经清理。',
    };
  }

  return {
    success: true,
    message:
      '已在对话里展示「磁盘分析」入口卡片。请用一两句话告诉用户可以点击卡片打开，'
      + '并说明：扫描需要用户确认盘符后开始，不会删除任何文件。不要声称已经扫描或已经清理。',
  };
}
