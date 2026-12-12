/**
 * 旧 'default' 共享身份数据迁移 CLI（一次性维护工具）
 *
 * 背景：匿名身份上线前，所有未登录客户端都落到 user_id='default'，
 * 这些会话/消息/记忆/生成文档/统计记录处于同一共享命名空间——任意旧客户端
 * 都能看到其他旧客户端的数据。匿名身份（服务端签发 anon_<hex>）上线后，
 * OptionalAuthGuard 已不再回退 default，存量数据必须一次性划归到真实匿名用户。
 *
 * 归属策略（2026-12-07 决策）：整体迁移到客户端首次升级后获得的匿名 userId。
 * 项目没有设备标识字段，无法按设备拆分；多设备共用同一实例时共享一份历史，
 * 对单机单用户形态是预期行为。
 *
 * 目标匿名 userId 从哪里来：客户端升级后打开 DevTools → Application →
 * Local Storage → 键 `miaoma_anon_token`，取 JWT 的 `sub`（形如 anon_xxx），
 * 或运行本脚本不带参数查看候选值。
 *
 * 用法（servers/jerry-llm-server 下，先 pnpm build 再执行）：
 *   预览（只读，展示待迁移行数 + 候选匿名 userId）：
 *     node dist/scripts/migrate-default-user.js
 *   执行迁移：
 *     node dist/scripts/migrate-default-user.js --to anon_xxx --apply
 *
 * 安全措施：
 *   - 目标 id 必须以 anon_ 开头且不能是 default
 *   - 全部更新在同一事务内，任一表失败整体回滚
 *   - 表清单由 TypeORM 元数据动态推导（凡含 userId 列的实体都覆盖），
 *     新增实体自动纳入，不会漏迁
 */

import dotenv from 'dotenv';
dotenv.config();

import AppDataSource from '../src/typeorm-data-source.js';

const DEFAULT_USER_ID = 'default';

function parseArgs(argv: string[]): { to?: string; apply: boolean } {
  const result: { to?: string; apply: boolean } = { apply: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') result.apply = true;
    else if (arg === '--to') result.to = argv[++i];
  }
  return result;
}

/** 从 TypeORM 元数据推导所有含 userId 列的表 */
function collectUserScopedTables(): { table: string; column: string }[] {
  return AppDataSource.entityMetadatas
    .map((meta) => {
      const col = meta.columns.find((c) => c.propertyName === 'userId');
      return col ? { table: meta.tableName, column: col.databaseName } : null;
    })
    .filter((v): v is { table: string; column: string } => v !== null);
}

async function main(): Promise<void> {
  const { to, apply } = parseArgs(process.argv.slice(2));

  if (!AppDataSource.isInitialized) {
    await AppDataSource.initialize();
  }

  try {
    const tables = collectUserScopedTables();
    console.log(`扫描到 ${tables.length} 张含 userId 的表\n`);

    // 1. 统计 default 数据分布
    let totalRows = 0;
    const pending: { table: string; column: string; count: number }[] = [];
    for (const t of tables) {
      const rows: Array<{ cnt: number | string }> = await AppDataSource.query(
        `SELECT COUNT(*) AS cnt FROM \`${t.table}\` WHERE \`${t.column}\` = ?`,
        [DEFAULT_USER_ID],
      );
      const count = Number(rows[0]?.cnt ?? 0);
      if (count > 0) {
        pending.push({ ...t, count });
        totalRows += count;
      }
    }

    if (pending.length === 0) {
      console.log('未发现 user_id=default 的存量数据，无需迁移。');
      return;
    }

    console.log('待迁移行数：');
    for (const p of pending) {
      console.log(`  ${p.table}.${p.column}: ${p.count}`);
    }
    console.log(`合计 ${totalRows} 行\n`);

    // 2. 列出候选匿名 userId（从会话表推断，供无参数预览时参考）
    const sessionCol = tables.find((t) => t.table === 'session');
    if (sessionCol) {
      const rows: Array<{ user_id: string; cnt: number | string }> =
        await AppDataSource.query(
          `SELECT \`${sessionCol.column}\` AS user_id, COUNT(*) AS cnt
             FROM \`${sessionCol.table}\`
            WHERE \`${sessionCol.column}\` LIKE 'anon\\_%'
            GROUP BY \`${sessionCol.column}\`
            ORDER BY cnt DESC`,
        );
      if (rows.length > 0) {
        console.log('已存在数据的匿名 userId（可作为 --to 目标）：');
        for (const r of rows) console.log(`  ${r.user_id}（${r.cnt} 个会话）`);
        console.log('');
      } else {
        console.log(
          '未发现已有数据的匿名 userId。请先升级一次客户端，从 localStorage 的\n`miaoma_anon_token` 读取 sub 作为 --to 参数。\n',
        );
      }
    }

    if (!apply) {
      console.log(
        'dry-run 结束。确认无误后加 --to <anonId> --apply 执行迁移。',
      );
      return;
    }

    // 3. 校验目标
    if (!to) {
      throw new Error('缺少 --to <anonId> 参数');
    }
    if (!to.startsWith('anon_')) {
      throw new Error(`目标 userId 必须是 anon_ 前缀的服务端匿名身份：${to}`);
    }
    if (to === DEFAULT_USER_ID) {
      throw new Error('目标不能是 default');
    }

    // 4. 事务内批量更新
    let updated = 0;
    await AppDataSource.transaction(async (manager) => {
      for (const p of pending) {
        const result = await manager.query(
          `UPDATE \`${p.table}\` SET \`${p.column}\` = ? WHERE \`${p.column}\` = ?`,
          [to, DEFAULT_USER_ID],
        );
        const affected = Number(result?.affectedRows ?? 0);
        updated += affected;
        console.log(`  ${p.table}: ${affected} 行 → ${to}`);
      }
    });

    console.log(`\n迁移完成：共 ${updated} 行 user_id 由 default 改为 ${to}。`);
    console.log(
      '提示：如服务端有多级缓存按 userId 分键，请重启后端使旧缓存自然失效。',
    );
  } finally {
    if (AppDataSource.isInitialized) {
      await AppDataSource.destroy();
    }
  }
}

main().catch((err) => {
  console.error('迁移失败：', err?.message || err);
  process.exitCode = 1;
});
