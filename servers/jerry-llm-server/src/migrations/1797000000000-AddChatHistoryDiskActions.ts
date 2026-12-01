import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * chat_history 增加 diskActions 列：
 * suggest_disk_cleanup 工具通过 disk_action_card SSE 事件把「磁盘分析」入口卡片
 * 推给前端，前端随助手消息富化保存（JSON 数组）。不持久化的话，服务端自动落库
 * 后的实时刷新 / 轮询会重建消息列表，卡片随即消失。
 * 仅 role=assistant 的消息会有值，longtext nullable 与同表的
 * documentCards / workflowCards / citations / documentFailures 保持一致。
 */
export class AddChatHistoryDiskActions1797000000000 implements MigrationInterface {
  name = 'AddChatHistoryDiskActions1797000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE \`chat_history\` ADD \`diskActions\` longtext NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE \`chat_history\` DROP COLUMN \`diskActions\``,
    );
  }
}
