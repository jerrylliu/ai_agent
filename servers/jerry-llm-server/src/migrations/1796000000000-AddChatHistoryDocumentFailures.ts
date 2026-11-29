import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * chat_history 增加 documentFailures 列：
 * generate_document 延迟落盘失败时，后端经 document_failed SSE 事件推给前端，
 * 前端随消息富化保存失败记录（JSON 数组），历史加载后失败提示卡片可回看。
 * 仅 role=assistant 的消息会有值，longtext nullable 与同表的
 * documentCards / workflowCards / citations 保持一致。
 */
export class AddChatHistoryDocumentFailures1796000000000 implements MigrationInterface {
  name = 'AddChatHistoryDocumentFailures1796000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE \`chat_history\` ADD \`documentFailures\` longtext NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE \`chat_history\` DROP COLUMN \`documentFailures\``,
    );
  }
}
