import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * chat_history 增加消息幂等键（P2 多副本去重）
 *
 * - messageKey 由客户端生成：用户消息用 userMessage.id，助手消息用
 *   `${userMessage.id}:assistant`，同一逻辑消息在重试/多副本下复用同值
 * - 唯一索引 (sessionId, messageKey) 是去重的最终防线；MySQL 唯一索引
 *   允许多个 NULL，因此存量行（messageKey=NULL）不受影响
 * - 幂等保护：开发库 synchronize:true 可能先于迁移建列/索引，先探测再执行
 */
export class AddChatHistoryMessageKey1797300000000 implements MigrationInterface {
  name = 'AddChatHistoryMessageKey1797300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('chat_history'))) return;

    const columns: Array<{ Field: string }> = await queryRunner.query(
      `SHOW COLUMNS FROM \`chat_history\` LIKE 'messageKey'`,
    );
    if (columns.length === 0) {
      await queryRunner.query(
        `ALTER TABLE \`chat_history\` ADD COLUMN \`messageKey\` VARCHAR(64) NULL COMMENT '幂等键：同一条逻辑消息在重试/多副本下复用同一个值'`,
      );
    }

    const indexes: Array<{ Key_name: string }> = await queryRunner.query(
      `SHOW INDEX FROM \`chat_history\` WHERE Key_name = 'uk_chat_history_session_message_key'`,
    );
    if (indexes.length === 0) {
      await queryRunner.query(
        `CREATE UNIQUE INDEX \`uk_chat_history_session_message_key\` ON \`chat_history\` (\`sessionId\`, \`messageKey\`)`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('chat_history'))) return;

    const indexes: Array<{ Key_name: string }> = await queryRunner.query(
      `SHOW INDEX FROM \`chat_history\` WHERE Key_name = 'uk_chat_history_session_message_key'`,
    );
    if (indexes.length > 0) {
      await queryRunner.query(
        `DROP INDEX \`uk_chat_history_session_message_key\` ON \`chat_history\``,
      );
    }

    const columns: Array<{ Field: string }> = await queryRunner.query(
      `SHOW COLUMNS FROM \`chat_history\` LIKE 'messageKey'`,
    );
    if (columns.length > 0) {
      await queryRunner.query(
        `ALTER TABLE \`chat_history\` DROP COLUMN \`messageKey\``,
      );
    }
  }
}
