/**
 * fundamentals/session-assets.ts
 *
 * 【支撑层】跨轮次资产缓存：保存上轮 FC 循环生成的图片/图表/思维导图/文档 URL，
 * 下一轮对话时注入到系统消息中，让 LLM 可以直接使用而非重新生成。
 *
 * 缓存架构：MultiLevelCache（L1 内存 LRU + L2 Redis）
 *   - L1：进程内 Map（< 0.1ms）
 *   - L2：Redis（跨实例共享 + 重启不丢）
 *   - Redis 不可用时自动降级为纯 L1，与改造前行为一致
 *
 * TTL 1 小时：覆盖"生成 → 切走 → 回来要求发邮件"等较长间隔
 * 业务效果：用户第 1 轮生成了图片，1 小时内回来说「发到我邮箱」，模型还能从缓存读到上轮 URL 直接用。
 * - TTL 抖动（jitter）：ttlJitterRatio: 0.1 —— 防「缓存雪崩」（大量 key 同一秒过期打爆数据库）
 * - TTL 续期（touch）：本轮没有新资产时只刷新过期时间不覆盖内容，避免被空数据替换
 *
 * 关联：fundamentals/fc-loop.ts（调用方）、tools/multimodal-output.ts（mindmapImageUrl）。
 */

import { logger } from './logger.js';
import { MultiLevelCache } from './multi-level-cache.js';
import { metrics } from './metrics.js';
import { mindmapImageUrl } from './tools/multimodal-output.js';
import {
  makeArtifactId,
  registerArtifacts,
} from './artifacts/artifact-registry.js';

/**
 * ========================================================================
 * 跨轮次资产缓存：保存上轮 FC 循环生成的图片/图表/思维导图/文档 URL，
 * 下一轮对话时注入到系统消息中，让 LLM 可以直接使用而非重新生成。
 *
 * 缓存架构：MultiLevelCache（L1 内存 LRU + L2 Redis）
 *   - L1：进程内 Map（< 0.1ms）
 *   - L2：Redis（跨实例共享 + 重启不丢）
 *   - Redis 不可用时自动降级为纯 L1，与改造前行为一致
 *
 * TTL（TTL = Time To Live,中文叫「生存时间 / 存活时间」） 1 小时：覆盖"生成 → 切走 → 回来要求发邮件"等较长间隔
 * 业务效果：用户第 1 轮生成了图片，1 小时内回来说「发到我邮箱」，模型还能从缓存读到上轮 URL 直接用；超过 1 小时再回来，缓存已过期，模型会重新生成。
 * - TTL 抖动（jitter） ：ttlJitterRatio: 0.1 —— 让每条 key 的实际 TTL 在 ±10% 范围内随机浮动。这是防止「缓存雪崩」（大量 key 同一秒过期，瞬间打爆数据库）的标准做法。
 * - TTL 续期（touch） ： saveSessionAssets 里有 sessionAssetCache.touch(sessionId) —— 当本轮没有新资产时，只刷新过期时间不覆盖内容，避免被空数据替换。
 * （与 ChatGPT/Claude 主流对话连贯感时长一致）
 * 文档实体本身 TTL 是 7 天（DB），这里仅控制"提示注入"的持续时间。
 * ========================================================================
 */
interface SessionAssetEntry {
  // 【interface 语法】TS 接口，用于描述对象结构（运行时不存在，编译期擦除）。
  // 【Array<T> 与 T[] 等价】这里用 Array<{...}> 是为了在内嵌对象类型时更可读。
  // images：上一轮 generate_image 工具产出的图片列表（url + 描述文本 alt）。
  images: Array<{ url: string; alt: string }>;
  // charts：上一轮 generate_chart 工具产出的图表（已渲染为图片 URL）。
  // chartType?: 用 ? 声明可选属性（line/bar/pie 等）。
  charts: Array<{ imageUrl: string; chartType?: string }>;
  // mindmaps：上一轮 create_mindmap 产出，imageUrl 由 mermaid 源码懒渲染得到。
  mindmaps: Array<{ imageUrl: string; title?: string }>;
  // fileCards：上一轮 generate_document 产出的文档卡（PDF/Word/HTML 等）。
  fileCards: Array<{ fileUrl: string; filename: string; format: string }>;
}

// 【常量声明】const + 命名采用 UPPER_SNAKE_CASE 表示编译期常量。
// 60 * 60 = 3600 秒，即 1 小时。让数字保留计算式比直接写 3600 更易读，
// TS 编译会做常量折叠，无运行时开销。
const ASSET_CACHE_TTL_SEC = 60 * 60; // 1 小时

// 【泛型实例化】new MultiLevelCache<SessionAssetEntry>({...})
//   <SessionAssetEntry> 显式指定泛型参数 T，使后续 cache.get/set 自带类型推断。
//   构造参数为对象字面量（options pattern），含 4 个字段：
//     namespace      —— Redis key 前缀，用于区分不同业务的缓存
//     ttlSec         —— 缓存生存期（秒），到期自动失效
//     l1MaxSize      —— L1 内存中最大条目数，溢出按 LRU 策略淘汰
//     ttlJitterRatio —— TTL 抖动比例（±10%），避免大量 key 同时过期造成「缓存雪崩」
const sessionAssetCache = new MultiLevelCache<SessionAssetEntry>({
  namespace: 'session-asset',
  ttlSec: ASSET_CACHE_TTL_SEC,
  l1MaxSize: 1000, // 假设并发会话数 < 1000，超过会 LRU 淘汰
  ttlJitterRatio: 0.1, // ±10% 抖动，防雪崩
});
// 注册到 Prometheus 指标系统，每次 scrape /api/metrics 时自动采集命中率
metrics.registerCacheInstance('session-asset', sessionAssetCache);

/** 保存会话资产 */
export async function saveSessionAssets(
  sessionId: string | undefined,
  collectedImages: Array<{ url: string; alt: string }>,
  collectedChartOptions: Array<{
    option: any;
    chartType?: string;
    imageUrl?: string;
  }>,
  collectedMindmaps: Array<{
    mermaidCode: string;
    title: string;
    imageUrl?: string;
  }>,
  collectedFileCards: Array<{
    key: string;
    filename: string;
    format: string;
  }> = [],
) {
  if (!sessionId) {
    logger.debug('FC资产缓存：跳过保存（sessionId 为空）', {
      module: 'PromptService',
    });
    return;
  }
  const charts = collectedChartOptions
    .filter((c) => c.imageUrl)
    .map((c) => ({ imageUrl: c.imageUrl!, chartType: c.chartType }));
  // 思维导图：优先用工具返回的 imageUrl，否则通过 mindmapImageUrl() 生成
  // mindmapImageUrl 现在是 async（L2 Redis 写入需要 await），用 Promise.all 并发处理
  const mindmaps = await Promise.all(
    collectedMindmaps.map(async (m) => ({
      imageUrl: m.imageUrl || (await mindmapImageUrl(m.mermaidCode)),
      title: m.title,
    })),
  );
  // 文档：把 key 转为 fc://document/{key} 内部协议（与 send_notification.attachments 链路一致）
  const fileCards = collectedFileCards.map((f) => ({
    fileUrl: `fc://document/${f.key}`,
    filename: f.filename,
    format: f.format,
  }));

  // 本轮无任何新资产时，保留上一轮缓存（仅刷新 TTL），避免被空数据覆盖
  // 场景：第 1 轮生成内容 → 第 2 轮发邮件（无新资产）→ 第 3 轮再次发邮件
  // 若直接覆盖，第 3 轮会读到空数组，导致模型重新生成
  const hasNewAssets =
    collectedImages.length > 0 ||
    charts.length > 0 ||
    mindmaps.length > 0 ||
    fileCards.length > 0;
  if (!hasNewAssets) {
    // touch：仅续期，不覆盖内容；若 key 已不存在则什么都不做（多级缓存内部保证降级安全）
    await sessionAssetCache.touch(sessionId);
    logger.debug('FC资产缓存：本轮无新资产，已尝试续期', {
      module: 'PromptService',
      sessionId,
    });
    return;
  }

  await sessionAssetCache.set(sessionId, {
    images: collectedImages,
    charts,
    mindmaps,
    fileCards,
  });

  // 同步登记到资产注册表：给每个资产分配稳定 ID，供 send_notification 的 attachmentIds 引用。
  // 注意：注册表 TTL 为 24 小时（见 artifacts/artifact-registry.ts），比上面 1 小时的提示注入缓存更长；
  // 提示注入过期后，只要注册表仍在有效期内，模型依然能通过 attachmentIds 找回可交付的资产。
  await registerArtifacts(sessionId, [
    ...collectedImages.map((img) => ({
      kind: 'image' as const,
      url: img.url,
      title: img.alt,
    })),
    ...charts.map((ch) => ({
      kind: 'chart' as const,
      url: ch.imageUrl,
      title: ch.chartType,
    })),
    ...mindmaps.map((mm) => ({
      kind: 'mindmap' as const,
      url: mm.imageUrl,
      title: mm.title,
    })),
    ...fileCards.map((f) => ({
      kind: 'document' as const,
      url: f.fileUrl,
      title: f.filename,
    })),
  ]);
  logger.info('FC资产缓存：已保存本轮生成的多媒体 URL', {
    module: 'PromptService',
    sessionId,
    imageCount: collectedImages.length,
    chartCount: charts.length,
    mindmapCount: mindmaps.length,
    fileCardCount: fileCards.length,
  });
}

/** 获取会话资产并清理过期项 */
export async function getSessionAssets(
  sessionId: string | undefined,
): Promise<string | null> {
  if (!sessionId) return null;
  const entry = await sessionAssetCache.get(sessionId);
  if (!entry) return null;

  const parts: string[] = [];
  if (entry.images.length > 0) {
    parts.push(
      '图片：\n' +
        entry.images
          .map(
            (img, i) =>
              `  ${i + 1}. [${makeArtifactId('image', img.url)}] ${img.url}`,
          )
          .join('\n'),
    );
  }
  if (entry.charts.length > 0) {
    parts.push(
      '图表：\n' +
        entry.charts
          .map(
            (ch, i) =>
              `  ${i + 1}. [${makeArtifactId('chart', ch.imageUrl)}] imageUrl: ${ch.imageUrl}`,
          )
          .join('\n'),
    );
  }
  if (entry.mindmaps.length > 0) {
    parts.push(
      '思维导图：\n' +
        entry.mindmaps
          .map(
            (mm, i) =>
              `  ${i + 1}. [${makeArtifactId('mindmap', mm.imageUrl)}] imageUrl: ${mm.imageUrl}`,
          )
          .join('\n'),
    );
  }
  if (entry.fileCards.length > 0) {
    parts.push(
      '文档（PDF/Word/Excel/HTML）：\n' +
        entry.fileCards
          .map(
            (f, i) =>
              `  ${i + 1}. [${makeArtifactId('document', f.fileUrl)}] filename: "${f.filename}"，format: ${f.format}，fileUrl: ${f.fileUrl}`,
          )
          .join('\n'),
    );
  }
  if (parts.length === 0) return null;
  // 注意：这里只做"事实描述 + 引用方式说明"，不写"只需调用发送工具"这类授权话术。
  // 是否允许发送由 acts 策略层决定；用户没有明确要求发送时，模型不应主动外发。
  return `\n\n以下资产已在上一轮生成，可直接引用，不要重新生成：\n${parts.join('\n\n')}\n\n【资产引用规则】每项前面的编号（img_ / chart_ / mm_ / doc_ 开头）是资产 ID，不是文件名。若用户明确要求发送，请调用 send_notification，并把要发送的资产 ID 填入 attachmentIds 数组（例如 attachmentIds: ["img_ab12cd"]）；用户没有明确要求发送时，不要主动调用发送工具，也不要把资产当作已经发送。`;
}

/**
 * 把 FC 工具阶段收集的多媒体资产渲染为 markdown 块文本（图片/echarts/mermaid），
 * 与 emitNewAssets 的注入格式完全一致（文件卡片走 sendFileCard 独立 SSE 事件、
 * 不进正文，不在本函数范围内）。用于两处：
 *   1) max 迭代/无进展强制回答路径的一次性资产注入（该路径原本不发资产，
 *      已生成的图表会静默丢失）；
 *   2) 流式失败 fallback 路径的审核重写资产保全（emitNewAssets 已把资产发给
 *      前端，但 fallback 文本来自循环内最后一次 aiMessage、不含资产块，
 *      content_reset 后需作为 extraPreservedAssets 原样重发）。
 */
export function renderCollectedAssetBlocks(params: {
  images: Array<{ url: string; alt: string }>;
  chartOptions: Array<{ option: unknown; chartType?: string }>;
  mindmaps: Array<{ mermaidCode: string; title: string; imageUrl?: string }>;
}): string {
  const blocks: string[] = [];
  if (params.images.length > 0) {
    blocks.push(
      params.images
        .map(
          (img, i) =>
            `![${img.alt}${params.images.length > 1 ? ` ${i + 1}` : ''}](${img.url})`,
        )
        .join('\n'),
    );
  }
  for (const ch of params.chartOptions) {
    blocks.push('```echarts\n' + JSON.stringify(ch.option, null, 2) + '\n```');
  }
  for (const mm of params.mindmaps) {
    blocks.push('```mermaid\n' + mm.mermaidCode + '\n```');
  }
  return blocks.length > 0 ? blocks.join('\n\n') + '\n\n' : '';
}
