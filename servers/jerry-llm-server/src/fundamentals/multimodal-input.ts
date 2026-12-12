/**
 * fundamentals/multimodal-input.ts
 *
 * 【支撑层】多模态输入处理：把 Markdown 图片语法转换为 LangChain 多模态消息格式。
 *
 * 职责：
 *   - downloadImageAsBase64：本地服务图片下载转 base64（多模态模型需要 data URL）
 *   - processImageUrl：本地图片转 base64，远程图片保持原 URL，下载失败降级原 URL
 *   - convertToMultimodalContent：解析 ![alt](url) / [text](url)，产出 text + image_url 内容块
 *
 * 支持的图片格式：Markdown 图片 ![alt](url)、普通链接 [text](url)
 *
 * 关联：fundamentals/fc-loop.ts / rag-mode.ts（调用方）。
 */

import * as http from 'http';
import * as https from 'https';
import { logger } from './logger.js';
import { config } from './config.js';

/**
 * 从 URL 下载图片并转换为 base64 格式
 * @param imageUrl 图片的 URL 地址
 * @returns base64 格式的数据 URL（如：data:image/png;base64,xxxxx）
 */
async function downloadImageAsBase64(imageUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // 判断使用 http 还是 https 模块
    const protocol = imageUrl.startsWith('https') ? https : http;

    const request = protocol.get(imageUrl, (response) => {
      // 检查响应状态码
      if (response.statusCode !== 200) {
        reject(new Error(`无法下载图片，状态码: ${response.statusCode}`));
        return;
      }

      // 获取内容类型
      const contentType = response.headers['content-type'] || 'image/jpeg';

      // 收集图片数据
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });

      response.on('end', () => {
        // 合并所有数据块
        const buffer = Buffer.concat(chunks);
        // 转换为 base64 字符串
        const base64 = buffer.toString('base64');
        // 构建数据 URL：data:image/jpeg;base64,xxxxx
        const dataUrl = `data:${contentType};base64,${base64}`;
        resolve(dataUrl);
      });

      response.on('error', (error) => {
        reject(new Error(`下载图片失败: ${error.message}`));
      });
    });

    request.on('error', (error) => {
      reject(new Error(`请求图片失败: ${error.message}`));
    });

    // 设置超时
    request.setTimeout(10000, () => {
      request.destroy();
      reject(new Error('下载图片超时'));
    });
  });
}

/**
 * 处理图片 URL，转换为适合多模态模型的数据格式
 * 本地图片会下载并转为 base64，远程图片保持原 URL
 * @param imageUrl 图片的 URL 地址
 * @returns 处理后的图片 URL（base64 或原始 URL）
 */
export async function processImageUrl(imageUrl: string): Promise<string> {
  if (
    imageUrl.startsWith(`${config.serverBaseUrl}/files/`) ||
    imageUrl.startsWith(
      config.serverBaseUrl.replace('http://', 'https://') + '/files/',
    )
  ) {
    logger.info('检测到本地图片，开始下载', {
      module: 'PromptService',
      imageUrl,
    });
    try {
      const base64DataUrl = await downloadImageAsBase64(imageUrl);
      logger.info('本地图片转换成功', { module: 'PromptService' });
      return base64DataUrl;
    } catch (error) {
      logger.error('本地图片下载失败，使用原始 URL', {
        module: 'PromptService',
        error: String(error),
      });
      return imageUrl;
    }
  }
  return imageUrl;
}

/**
 * 将 Markdown 格式的消息转换为 LangChain 多模态消息格式
 * 支持的图片格式：
 * - Markdown 图片：![alt](url)
 * - 普通链接：[text](url)
 *
 * @param text 用户输入的文本（可能包含 Markdown 图片语法）
 * @returns LangChain 消息内容格式（数组，包含文本和图片）
 */
export async function convertToMultimodalContent(
  text: string,
): Promise<Array<{ type: string; text?: string; image_url?: string }>> {
  logger.debug('开始转换多模态内容', {
    module: 'PromptService',
    textLength: text.length,
  });

  // 正则表达式匹配 Markdown 图片语法：![alt](url)
  const markdownImageRegex = /!\[([^\]]*)\]\(([^)]+)\)/g;

  // 如果没有匹配到图片，返回纯文本格式
  if (!markdownImageRegex.test(text)) {
    logger.debug('未检测到 Markdown 图片语法，返回纯文本', {
      module: 'PromptService',
    });
    return [{ type: 'text', text }];
  }

  // 重置正则表达式的 lastIndex
  markdownImageRegex.lastIndex = 0;

  logger.info('检测到 Markdown 图片语法', { module: 'PromptService' });

  // 用于存储转换后的内容块
  const contentBlocks: Array<{
    type: string;
    text?: string;
    image_url?: string;
  }> = [];

  // 用于追踪已处理的文本位置
  let lastIndex = 0;
  let match;

  // 遍历所有匹配的图片
  while ((match = markdownImageRegex.exec(text)) !== null) {
    // 获取匹配前的文本
    const beforeText = text.substring(lastIndex, match.index);

    // 如果有文本内容，添加为文本块
    if (beforeText.trim()) {
      contentBlocks.push({ type: 'text', text: beforeText });
    }

    // 获取图片 URL
    const imageUrl = match[2];
    logger.debug('检测到图片 URL', { module: 'PromptService', imageUrl });

    // 检查是否是本地服务器的图片
    if (
      imageUrl.startsWith(`${config.serverBaseUrl}/files/`) ||
      imageUrl.startsWith(
        config.serverBaseUrl.replace('http://', 'https://') + '/files/',
      )
    ) {
      try {
        // 下载图片并转换为 base64 格式
        logger.info('开始下载图片并转换为 base64', { module: 'PromptService' });
        const base64DataUrl = await downloadImageAsBase64(imageUrl);
        logger.info('图片下载并转换成功', {
          module: 'PromptService',
          base64Length: base64DataUrl.length,
        });
        contentBlocks.push({
          type: 'image_url',
          image_url: base64DataUrl, // 使用 base64 数据 URL
        });
      } catch (error) {
        // 如果下载失败，记录错误但仍然添加原始 URL
        logger.error('下载图片失败', {
          module: 'PromptService',
          error: String(error),
        });
        contentBlocks.push({
          type: 'image_url',
          image_url: imageUrl, // 降级使用原始 URL
        });
      }
    } else {
      // 对于外部 URL，直接使用原始 URL
      logger.debug('使用外部图片 URL', { module: 'PromptService' });
      contentBlocks.push({
        type: 'image_url',
        image_url: imageUrl,
      });
    }

    // 更新位置
    lastIndex = match.index + match[0].length;
  }

  // 处理最后剩余的文本
  const remainingText = text.substring(lastIndex);
  if (remainingText.trim()) {
    contentBlocks.push({ type: 'text', text: remainingText });
  }

  logger.debug('多模态内容转换完成', {
    module: 'PromptService',
    blockCount: contentBlocks.length,
  });

  return contentBlocks;
}
