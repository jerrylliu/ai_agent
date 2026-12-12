/**
 * fundamentals/research-agent/checkpointer.ts
 *
 * 【支撑层】研究图 checkpointer 单例（方案第⑤项 / 多副本演进 P1-1）。
 *
 * 为什么不能只用 MemorySaver：
 *   interrupt 计划确认的等待窗口最长 10 分钟，进程内 MemorySaver 在服务
 *   重启时丢图状态，用户确认后 resume 直接报 thread 不存在。
 *
 * 两种持久化驱动（由 RESEARCH_CHECKPOINTER 选择，默认 sqlite）：
 *   - sqlite：落盘 ./storage/research/checkpoints.sqlite，零外部依赖，
 *     适配单进程 / 单副本部署（与引入多副本前行为完全一致）
 *   - postgres：图状态存 Postgres，多副本共享——副本 A 在 confirm 挂起，
 *     用户确认请求被 Nginx 路由到副本 B 时，仍能从断点续跑。
 *     PostgresSaver 首次使用前必须 setup() 建表，本文件通过
 *     initResearchCheckpointer() 在启动阶段完成（见 main.ts）
 *
 * 挂起句柄边界（如实记录）：checkpointer 只持久化图进度；SSE res 与确认
 * Promise 仍是进程内的，跨副本恢复需要 P1-3 的执行上下文外置配合。
 *
 * SQLite 落盘位置：./storage/research/checkpoints.sqlite（cwd = 服务根目录，
 * 与 storage/images 的目录约定一致）。每次 finalize 后 deleteThread 清理。
 */

import { mkdirSync } from 'fs';
import { join } from 'path';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import type { BaseCheckpointSaver } from '@langchain/langgraph';
import { config } from '../config.js';
import { logger } from '../logger.js';

let saverSingleton: BaseCheckpointSaver | null = null;
/** Postgres 建表只执行一次；失败后置空允许下次调用重试 */
let postgresSetupPromise: Promise<void> | null = null;

/** 研究图 checkpointer 单例（惰性创建，驱动由 config.researchCheckpointer 决定） */
export function getResearchCheckpointer(): BaseCheckpointSaver {
  if (saverSingleton) return saverSingleton;

  const { driver, pgUrl } = config.researchCheckpointer;

  if (driver === 'postgres') {
    // zod 已保证 driver=postgres 时 pgUrl 非空（启动 fail-fast）
    saverSingleton = PostgresSaver.fromConnString(pgUrl);
    logger.info('研究图 checkpointer 已初始化（postgres）', {
      module: 'ResearchAgent',
      // 不打印完整连接串，避免密码进日志
      host: safePgHost(pgUrl),
    });
    return saverSingleton;
  }

  const dir = join(process.cwd(), 'storage', 'research');
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    // 目录已存在/权限问题：mkdirSync recursive 对已存在目录不抛错，
    // 真正失败时 SqliteSaver 打开连接还会再抛一次，这里不吞错误直接让它冒泡
    logger.warn('研究 checkpointer 目录创建失败', {
      module: 'ResearchAgent',
      dir,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  saverSingleton = SqliteSaver.fromConnString(join(dir, 'checkpoints.sqlite'));
  logger.info('研究图 checkpointer 已初始化（sqlite）', {
    module: 'ResearchAgent',
    path: join(dir, 'checkpoints.sqlite'),
  });
  return saverSingleton;
}

/**
 * 启动阶段初始化 checkpointer（main.ts 在 listen 之前 await）。
 *
 * - sqlite：无副作用，直接返回
 * - postgres：执行 setup() 建表（幂等）。失败说明连接串/服务不可用，
 *   按配置 fail-fast 抛错拒绝启动——显式选择 postgres 却不可用时，
 *   静默降级 sqlite 会造成多副本状态分裂，比启动失败更难排查
 */
export async function initResearchCheckpointer(): Promise<void> {
  if (config.researchCheckpointer.driver !== 'postgres') return;

  const saver = getResearchCheckpointer() as PostgresSaver;
  if (!postgresSetupPromise) {
    postgresSetupPromise = saver
      .setup()
      .then(() => {
        logger.info('研究图 checkpointer 建表完成（postgres）', {
          module: 'ResearchAgent',
        });
      })
      .catch((err) => {
        // 允许下次重试（如数据库启动慢于应用）
        postgresSetupPromise = null;
        logger.error('研究图 checkpointer 建表失败', {
          module: 'ResearchAgent',
          error: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        });
        throw err;
      });
  }
  await postgresSetupPromise;
}

/** 从连接串里提取 host 用于日志（解析失败返回 unknown，绝不回显密码） */
function safePgHost(pgUrl: string): string {
  try {
    return new URL(pgUrl).hostname || 'unknown';
  } catch {
    return 'unknown';
  }
}
