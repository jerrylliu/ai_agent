import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * chat_history 增加 fileCards 列：
 * 助手消息落库时记录本轮生成的文档 key 列表（JSON 数组），
 * getSessionHistory 据此把文档文件卡片精确归属到对应 assistant 消息。
 * 此前按时间窗口猜测归属，会把上一轮文档串到下一轮回复上。
 * 显式 "[]" 表示本轮无文档，NULL 仅代表存量/旧链路，走兼容兜底。
 */
export class AddChatHistoryFileCards1797400000000 implements MigrationInterface {
  name = 'AddChatHistoryFileCards1797400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('chat_history'))) return;
    // 开发库 synchronize:true 可能先于迁移建列，先探测再执行
    const columns: Array<{ Field: string }> = await queryRunner.query(
      `SHOW COLUMNS FROM \`chat_history\` LIKE 'fileCards'`,
    );
    if (columns.length === 0) {
      await queryRunner.query(
        `ALTER TABLE \`chat_history\` ADD COLUMN \`fileCards\` LONGTEXT NULL COMMENT '助手消息本轮生成的文件卡片 key 列表（JSON 数组）'`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('chat_history'))) return;
    const columns: Array<{ Field: string }> = await queryRunner.query(
      `SHOW COLUMNS FROM \`chat_history\` LIKE 'fileCards'`,
    );
    if (columns.length > 0) {
      await queryRunner.query(
        `ALTER TABLE \`chat_history\` DROP COLUMN \`fileCards\``,
      );
    }
  }
}
