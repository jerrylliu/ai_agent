import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * user_memory 增加结构化身份字段（记忆结构化方案·第一期）：
 *
 * - kind:   身份类型（my_email / my_phone / my_feishu_id / contact），NULL = 普通自由文本记忆
 * - value:  归一化后的精确值（如 2656280677@qq.com），按 kind 格式校验后才落库
 * - owner:  self = 用户本人；其他值 = 第三方名字（防"朋友的邮箱"误判为本人）
 * - label:  多值联系人标签（kind=contact 时使用，如"妈妈""老板"）
 *
 * 设计动机：身份事实（邮箱/飞书 ID）此前混在自由文本记忆里，读取只能靠
 * 正则/向量检索赌概率（2026-12-27 线上"发到我的邮箱"反问用户事故）。
 * 结构化后读取走 WHERE userId+kind 精确查表，确定性命中。
 *
 * 全部 nullable：旧代码与存量数据零感知；索引 (userId, kind) 支撑按 kind 查表。
 */
export class AddUserMemoryStructuredColumns1799000000000 implements MigrationInterface {
  name = 'AddUserMemoryStructuredColumns1799000000000';

  /** 各列定义：幂等迁移按列名探测，已存在则跳过 */
  private static readonly COLUMNS: Array<{ column: string; ddl: string }> = [
    {
      column: 'kind',
      ddl:
        "ADD COLUMN `kind` VARCHAR(32) NULL COMMENT '身份类型：my_email/my_phone/my_feishu_id/contact；NULL=普通记忆'",
    },
    {
      column: 'value',
      ddl:
        "ADD COLUMN `value` VARCHAR(255) NULL COMMENT '归一化精确值（按 kind 格式校验）'",
    },
    {
      column: 'owner',
      ddl:
        "ADD COLUMN `owner` VARCHAR(64) NULL COMMENT 'self=用户本人；其他=第三方名字'",
    },
    {
      column: 'label',
      ddl:
        "ADD COLUMN `label` VARCHAR(64) NULL COMMENT '联系人标签（kind=contact 时使用）'",
    },
  ];

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('user_memory'))) return;
    for (const { column, ddl } of AddUserMemoryStructuredColumns1799000000000.COLUMNS) {
      // 开发库 synchronize:true 可能先于迁移建列，先探测再执行
      const columns: Array<{ Field: string }> = await queryRunner.query(
        `SHOW COLUMNS FROM \`user_memory\` LIKE '${column}'`,
      );
      if (columns.length === 0) {
        await queryRunner.query(`ALTER TABLE \`user_memory\` ${ddl}`);
      }
    }
    // 查询索引：send_notification 按 (userId, kind) 精确查收件人
    const indexes: Array<{ Key_name: string }> = await queryRunner.query(
      `SHOW INDEX FROM \`user_memory\` WHERE Key_name = 'IDX_user_memory_userId_kind'`,
    );
    if (indexes.length === 0) {
      await queryRunner.query(
        'CREATE INDEX `IDX_user_memory_userId_kind` ON `user_memory` (`userId`, `kind`)',
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('user_memory'))) return;
    const indexes: Array<{ Key_name: string }> = await queryRunner.query(
      `SHOW INDEX FROM \`user_memory\` WHERE Key_name = 'IDX_user_memory_userId_kind'`,
    );
    if (indexes.length > 0) {
      await queryRunner.query('DROP INDEX `IDX_user_memory_userId_kind` ON `user_memory`');
    }
    for (const { column } of AddUserMemoryStructuredColumns1799000000000.COLUMNS) {
      const columns: Array<{ Field: string }> = await queryRunner.query(
        `SHOW COLUMNS FROM \`user_memory\` LIKE '${column}'`,
      );
      if (columns.length > 0) {
        await queryRunner.query(
          `ALTER TABLE \`user_memory\` DROP COLUMN \`${column}\``,
        );
      }
    }
  }
}
