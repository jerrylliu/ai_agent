import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 磁盘报告交付任务表：
 * 客户端扫描完成后上报摘要，后端异步生成报告 + PDF 并发送到飞书/邮件，
 * 任务状态与重试边界都落库，客户端退出也不影响完成。
 */
export class AddDiskReportTasks1797100000000 implements MigrationInterface {
  name = 'AddDiskReportTasks1797100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE \`disk_report_tasks\` (
        \`id\` varchar(36) NOT NULL,
        \`client_task_id\` varchar(64) NOT NULL,
        \`user_id\` varchar(64) NOT NULL DEFAULT 'default',
        \`session_id\` varchar(128) NULL,
        \`status\` varchar(32) NOT NULL,
        \`volume\` varchar(8) NOT NULL,
        \`scan_token\` varchar(64) NOT NULL,
        \`digest_json\` longtext NULL,
        \`delivery_json\` longtext NULL,
        \`resolved_recipients_json\` longtext NULL,
        \`channel_status_json\` longtext NULL,
        \`attempts\` int NOT NULL DEFAULT 0,
        \`next_attempt_at\` datetime NULL,
        \`last_error\` text NULL,
        \`report_markdown\` longtext NULL,
        \`document_key\` varchar(64) NULL,
        \`sent_at\` datetime NULL,
        \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`UQ_disk_report_tasks_client_task_id\` (\`client_task_id\`),
        KEY \`IDX_disk_report_tasks_status_next\` (\`status\`, \`next_attempt_at\`),
        KEY \`IDX_disk_report_tasks_user_created\` (\`user_id\`, \`created_at\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE `disk_report_tasks`');
  }
}
