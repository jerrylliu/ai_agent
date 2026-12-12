/**
 * Winston 结构化日志配置
 *
 * 功能：
 * - 统一日志格式：JSON 结构化输出，包含时间戳、级别、模块名、消息、额外字段
 * - 多 Transport：Console（开发环境，带颜色）+ File（生产环境，按级别分文件）
 * - 默认 Meta：附加 service 字段，方便多服务时区分来源
 *
 * 使用方式：
 * - NestJS 注入方式：@Inject(WINSTON_MODULE_PROVIDER) private readonly logger: Logger
 * - 独立模块导入：import { logger } from './logger'; logger.info('消息', { module: 'xxx' });
 */

import { WinstonModule } from 'nest-winston';
import LokiTransport from 'winston-loki';
import { config } from './config';
import * as winston from 'winston';
import * as path from 'path';
import * as fs from 'fs';

// 日志文件输出目录
const LOG_DIR = path.join(__dirname, '..', '..', 'logs');

// 确保日志目录存在
if (!fs.existsSync(LOG_DIR)) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

// 自定义日志格式：JSON 结构化 + 时间戳 + 级别着色
const logFormat = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss.SSS' }),
  winston.format.errors({ stack: true }), // 错误时自动附加 stack
  winston.format.json(), // JSON 结构化输出
);

// Console 专用格式：带颜色和可读性
const consoleFormat = winston.format.combine(
  winston.format.timestamp({ format: 'HH:mm:ss.SSS' }),
  winston.format.errors({ stack: true }),
  winston.format.colorize(), // 级别着色
  winston.format.printf(({ timestamp, level, message, module, ...meta }) => {
    const moduleStr = module ? `[${module}]` : '';
    const metaStr =
      Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : '';
    return `${timestamp} ${level} ${moduleStr} ${message}${metaStr}`;
  }),
);

// Winston 模块配置（供 AppModule 注册使用）
// MCP stdio 模式（JERRY_MCP_STDIO=1，由 src/mcp-server.ts 设置）：
// stdout 是 JSON-RPC 协议通道，任何 Console 输出都会污染协议帧，
// 故整个 Console transport 不创建（含模块加载阶段的旁路日志，detach 来不及拦截）
const isMcpStdio = process.env.JERRY_MCP_STDIO === '1';

export const winstonConfig = {
  transports: [
    // Console 输出：开发环境友好，带颜色（MCP stdio 模式下禁用）
    ...(isMcpStdio
      ? []
      : [
          new winston.transports.Console({
            format: consoleFormat,
            level: config.logLevel, // 通过 config 统一管理
          }),
        ]),

    // 所有日志写入 combined.log
    new winston.transports.File({
      filename: path.join(LOG_DIR, 'combined.log'),
      format: logFormat,
      level: 'info',
      maxsize: 10 * 1024 * 1024, // 10MB 轮转
      maxFiles: 5, // 最多保留 5 个文件
    }),

    // 错误日志单独写入 error.log
    new winston.transports.File({
      filename: path.join(LOG_DIR, 'error.log'),
      format: logFormat,
      level: 'error',
      maxsize: 10 * 1024 * 1024,
      maxFiles: 5,
    }),

    // Loki 输出：将所有日志写入 Loki 数据库
    // 注意：需要 Loki 数据库已启动并监听在 http://localhost:3100
    // 开发环境下可通过环境变量 LOKI_HOST 配置，未设置则跳过 Loki Transport
    ...(config.lokiHost
      ? [
          new LokiTransport({
            host: config.lokiHost,
            labels: { service: 'jerry-llm-server' },
            json: true,
            format: winston.format.json(),
            replaceTimestamp: true,
            onConnectionError: (err) =>
              console.error('Loki connection error:', err),
          }),
        ]
      : []),
  ],

  // 默认附加的元数据
  defaultMeta: {
    service: 'jerry-llm-server',
  },
};

// 创建 WinstonModule 的配置（供 AppModule.forRoot 使用）
export const WinstonLoggerModule = WinstonModule.forRoot(winstonConfig);

// 创建独立 logger 实例（供非 NestJS 注入的模块使用，如 prompt.ts、vector-store.ts 等）
const standaloneLogger = winston.createLogger({
  ...winstonConfig,
  defaultMeta: { service: 'jerry-llm-server' },
});

/**
 * 独立日志器（供非 NestJS 管理的模块使用）
 *
 * 使用示例：
 *   import { logger } from './logger';
 *   logger.info('消息', { module: 'PromptService', sessionId: 'xxx' });
 *   logger.error('错误', { module: 'VectorStore', error: err.message });
 *   logger.warn('警告', { module: 'RAGService' });
 *   logger.debug('调试', { module: 'ModelProvider', modelId: 'xxx' });
 */
export const logger = {
  info: (message: string, meta?: Record<string, any>) =>
    standaloneLogger.info(message, meta),
  warn: (message: string, meta?: Record<string, any>) =>
    standaloneLogger.warn(message, meta),
  error: (message: string, meta?: Record<string, any>) =>
    standaloneLogger.error(message, meta),
  debug: (message: string, meta?: Record<string, any>) =>
    standaloneLogger.debug(message, meta),
};

/**
 * 移除 Console transport，让日志只走 File + Loki。
 *
 * MCP stdio 主入口已改用 JERRY_MCP_STDIO=1 门控（见 winstonConfig），
 * 从模块加载源头禁用 Console transport——本函数保留给其他需要静默
 * stdout 的 CLI 场景做兜底（如被子进程管道消费输出的脚本）。
 */
export function detachConsoleTransport(): void {
  const consoleTransports = standaloneLogger.transports.filter(
    (t) => t instanceof winston.transports.Console,
  );
  for (const t of consoleTransports) {
    standaloneLogger.remove(t);
  }
}

/**
 * 优雅关闭独立日志器的所有 transports（flush 文件缓冲、关闭 File/Loki transport 句柄）
 *
 * 供 CLI 脚本（scripts/eval、scripts/bench 等）在退出前调用：
 * winston 的 File transport（及 Loki transport 的后台 worker）句柄会驻留事件循环，
 * 导致脚本跑完后进程挂起不退出，必须先 end() 关闭。
 * 带 2 秒超时兜底：Loki 不可达时 flush 可能挂起，超时后放弃等待直接返回。
 *
 * 注意：关闭 logger 不足以规避 Windows 退出崩溃——若进程中存在 undici
 * （全局 fetch）keep-alive 连接（如 ChromaClient），需等待其排空后再退出，
 * 详见 scripts/bench/import-erb-corpus.ts 的 gracefulExit。
 */
export async function closeLogger(): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2000);
    standaloneLogger.end(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
