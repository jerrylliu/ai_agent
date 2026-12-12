import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 新建 Agent 成本台账表：agent_usage_ledger（P0-4）
 *
 * - 一次请求完成落一行，按 agentId 归因 token 与估算成本
 * - estimatedCostCny 为 decimal(12,6)，与实体精度一致
 * - 幂等保护：开发库 synchronize:true 可能先于迁移建表，先 hasTable 判断
 */
export class AddAgentUsageLedger1797200000000 implements MigrationInterface {
  name = 'AddAgentUsageLedger1797200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('agent_usage_ledger'))) {
      await queryRunner.query(
        `CREATE TABLE \`agent_usage_ledger\` (
                    \`id\` int NOT NULL AUTO_INCREMENT,
                    \`userId\` varchar(64) NOT NULL DEFAULT 'default',
                    \`sessionId\` varchar(64) NULL,
                    \`agentId\` varchar(64) NOT NULL DEFAULT 'general',
                    \`agentName\` varchar(100) NULL,
                    \`modelId\` varchar(120) NOT NULL,
                    \`inputTokens\` int NOT NULL DEFAULT 0,
                    \`outputTokens\` int NOT NULL DEFAULT 0,
                    \`totalTokens\` int NOT NULL DEFAULT 0,
                    \`estimatedCostCny\` decimal(12,6) NOT NULL DEFAULT 0,
                    \`responseTimeMs\` int NULL,
                    \`createdAt\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                    INDEX \`IDX_agent_usage_ledger_agent_created\` (\`agentId\`, \`createdAt\`),
                    INDEX \`IDX_agent_usage_ledger_user_created\` (\`userId\`, \`createdAt\`),
                    PRIMARY KEY (\`id\`)
                ) ENGINE=InnoDB`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await queryRunner.hasTable('agent_usage_ledger')) {
      await queryRunner.query(`DROP TABLE \`agent_usage_ledger\``);
    }
  }
}
