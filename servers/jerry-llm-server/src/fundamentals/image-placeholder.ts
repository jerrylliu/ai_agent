/**
 * 图片占位符还原：把解析文本中的 `[图片 N]` / `[图片]` 占位符替换为
 * 可访问的 markdown 图片语法（落盘图片 buffer → URL）。
 *
 * 为什么存在：文档解析层（document-parser / image-extractor）把图片提取为
 * ImageAsset（buffer 供 VLM/知识库链路），正文里只留占位符——这是为
 * "LLM 不复制裂图 URL"设计的。但编辑器 contentJson 生成（markdown-to-tiptap）
 * 拿到的正是这份占位符文本，导致编辑器里图片显示为 `[图片 1]` 文字
 * （2026-12-01 用户实测）。本模块在 contentJson 生成前执行还原：
 * 落盘 buffer 到 uploads 目录 → /files/ 静态服务可访问 → markdown 图片语法。
 *
 * 设计约束：
 * - **contentText（AI 读的全文）不经过本模块**：AI 上下文保持占位符原样，
 *   不引入 URL 噪音，与 RAG/VLM 链路行为完全一致（零回归）。
 * - **配对靠 originalPath 精确匹配，不靠位置索引**：占位符编号 N = 文中
 *   第 N 个图片引用的出现顺序，而 images 数组顺序 = 提取器遍历顺序
 *   （MinerU 是 API 返回顺序），两者不一定一致；配对表 imageRefPaths
 *   由解析层按引用出现顺序记录（见 document-parser.replaceMineruImageRefs）。
 * - 配对失败（越界/无 buffer/path 不匹配）时占位符原样保留：宁可少显示
 *   一张图，不可显示错图。
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ImageAsset } from './image-extractor';
import { logger } from './logger';

/** 还原结果 */
export interface ImagePlaceholderResult {
  /** 占位符已替换为 ![alt](url) 的 markdown 文本 */
  markdown: string;
  /** 成功落盘并替换的图片数 */
  replacedCount: number;
  /** 占位符总数（替换 + 保留） */
  placeholderCount: number;
  /**
   * 占位符 → 图片 sourceIndex 配对表（plan 4.5 图片引用定位，按占位符出现顺序）。
   * 第 i 项 = 文中第 i+1 个图片占位符对应 ImageAsset 的 sourceIndex；
   * 配对失败（越界/无 buffer/path 不匹配）为 -1。
   * 消费方：markdown-to-tiptap 转换后按文档序把 imageIndexes[i] 赋给第 i 个
   * image 节点的 imageIndex 属性——编辑器图片节点据此与图片描述块
   * （image_source_index 元数据）建立稳定映射，引用定位可精确到图片节点。
   * 为什么不能按"文档序 = sourceIndex"直接推：MinerU 的 images 数组顺序是
   * API 返回顺序，与占位符出现顺序不一定一致（本模块的配对逻辑是唯一
   * 精确的占位符 → 资产映射，见上方配对说明）。
   */
  imageIndexes: number[];
}

/**
 * 根据图片原始路径推断扩展名（非法/缺失时回退 png）。
 */
function inferExtension(originalPath: string | undefined): string {
  const ext = path.extname(originalPath ?? '').toLowerCase();
  // 白名单：防止非常规扩展名进入文件名（如 .db/.html 带脚本风险）
  if (/^\.(png|jpe?g|gif|bmp|webp|tiff)$/.test(ext)) return ext.slice(1);
  return 'png';
}

/**
 * 把文本中的图片占位符替换为 markdown 图片（纯函数，saveAsset 注入落盘）。
 *
 * @param text 解析文本（含 [图片 N] / [图片] 占位符）
 * @param images 解析层提取的图片资源（buffer 可落盘）
 * @param imageRefPaths 占位符→图片路径配对表（按占位符出现顺序；Word 无编号
 *        占位符也按本表顺序取）
 * @param saveAsset 落盘回调：接收 (buffer, 扩展名, 序号)，返回可访问 URL
 */
export function substituteImagePlaceholders(
  text: string,
  images: ImageAsset[],
  imageRefPaths: string[] | undefined,
  saveAsset: (buffer: Buffer, ext: string, seq: number) => string,
): ImagePlaceholderResult {
  // 兜底配对表：解析层未提供时按 images 顺序（启发式，注释见 JSDoc 配对说明）
  const refPaths = imageRefPaths ?? images.map((img) => img.originalPath);
  let replacedCount = 0;
  let placeholderCount = 0;
  let seq = 0; // 无编号占位符的顺序游标
  const imageIndexes: number[] = [];

  const markdown = text.replace(
    /\[图片(?:\s*(\d+))?\]/g,
    (full: string, numStr: string | undefined) => {
      placeholderCount++;
      let asset: ImageAsset | undefined;
      if (numStr !== undefined) {
        // 带编号 [图片 N]：按配对表 path 精确匹配（防 MinerU 顺序错位）
        const refPath = refPaths[Number(numStr) - 1];
        asset = images.find((img) => img.originalPath === refPath);
        if (!asset) {
          logger.warn('图片占位符配对失败，保留占位符', {
            module: 'ImagePlaceholder',
            placeholder: full,
            refPath,
          });
          imageIndexes.push(-1);
          return full;
        }
      } else {
        // 无编号 [图片]：按出现顺序取配对表第 seq 项
        const refPath = refPaths[seq];
        seq++;
        asset = images.find((img) => img.originalPath === refPath);
        if (!asset) {
          logger.warn('图片占位符配对失败，保留占位符', {
            module: 'ImagePlaceholder',
            placeholder: full,
            refPath,
          });
          imageIndexes.push(-1);
          return full;
        }
      }
      if (!asset.buffer || asset.buffer.length === 0) {
        imageIndexes.push(-1);
        return full;
      }
      imageIndexes.push(asset.sourceIndex);
      const url = saveAsset(
        asset.buffer,
        inferExtension(asset.originalPath),
        placeholderCount,
      );
      replacedCount++;
      // caption 作 alt（缺失为空）；URL 用 <> 包裹防御含空格/括号的路径
      const alt = (asset.caption ?? '').replace(/[[\]]/g, '').trim();
      return `![${alt}](${url})`;
    },
  );

  return { markdown, replacedCount, placeholderCount, imageIndexes };
}

/**
 * 创建落盘到 uploads 目录的资产保存器（与 /files/ 静态服务配套）。
 *
 * 返回的回调把图片 buffer 写入 uploadsDir 并返回
 * `${baseUrl}/files/${filename}` 形式的可访问 URL。
 */
export function createUploadsAssetSaver(
  uploadsDir: string,
  baseUrl: string,
): (buffer: Buffer, ext: string, seq: number) => string {
  return (buffer: Buffer, ext: string, seq: number) => {
    fs.mkdirSync(uploadsDir, { recursive: true });
    // 时间戳 + 随机串 + 序号防碰撞（同批多图同一毫秒写入）
    const filename = `doc_img_${Date.now()}_${seq}_${Math.random()
      .toString(36)
      .slice(2, 8)}.${ext}`;
    fs.writeFileSync(path.join(uploadsDir, filename), buffer);
    return `${baseUrl}/files/${filename}`;
  };
}

/**
 * 计算图片定位锚点文本（plan 4.5 图片引用定位，≤100 字）：
 * 取材优先级 section（图片上方最近章节标题）→ caption（图前标题文本）→
 * surroundingText（图片上方段落摘要，取前 100 字）。折叠空白保证锚点与
 * 编辑器文本形态一致（normalizeAnchorText 会去空白，此处折叠只为弹层可读）。
 * 三者皆缺（理论不可达，surroundingText 兜底恒有值）返回空串——引用侧据此
 * 判定无文本降级锚点，编辑器只剩 imageIndex 节点查找一条路。
 *
 * 消费方：图片描述块入库（ImageChunkInput.imageMetadata.anchorSectionText），
 * 首次入库（DocumentService）与重试补入（ImageRetryScheduler）共用本函数，
 * 保证两条路径的锚点口径一致。
 */
export function buildImageAnchorSectionText(record: {
  section: string | null;
  caption: string | null;
  surroundingText: string | null;
}): string {
  const source = (
    record.section ||
    record.caption ||
    record.surroundingText ||
    ''
  )
    .replace(/\s+/g, ' ')
    .trim();
  return source.slice(0, 100);
}
