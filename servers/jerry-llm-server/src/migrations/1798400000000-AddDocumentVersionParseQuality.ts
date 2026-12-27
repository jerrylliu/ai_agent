import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * document_versions 增加 parseQuality 列（simple-json → text）：
 * PDF 解析质量报告随版本落库，文档详情 / 版本列表据此标记"解析质量较低，建议使用 OCR 版本"；
 * reject 级在上传入口已被拦截（不会创建版本），此处只承载 low 及以上。
 * 生产库 synchronize:false，漏掉本迁移会导致查询 document_versions 时
 * 报 Unknown column 'DocumentVersion.parseQuality' in 'field list'。
 */
export class AddDocumentVersionParseQuality1798400000000 implements MigrationInterface {
  name = 'AddDocumentVersionParseQuality1798400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('document_versions'))) return;
    // 开发库 synchronize:true 可能先于迁移建列，先探测再执行
    const columns: Array<{ Field: string }> = await queryRunner.query(
      `SHOW COLUMNS FROM \`document_versions\` LIKE 'parseQuality'`,
    );
    if (columns.length === 0) {
      await queryRunner.query(
        `ALTER TABLE \`document_versions\` ADD COLUMN \`parseQuality\` LONGTEXT NULL COMMENT 'PDF 解析质量报告（simple-json）'`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('document_versions'))) return;
    const columns: Array<{ Field: string }> = await queryRunner.query(
      `SHOW COLUMNS FROM \`document_versions\` LIKE 'parseQuality'`,
    );
    if (columns.length > 0) {
      await queryRunner.query(
        `ALTER TABLE \`document_versions\` DROP COLUMN \`parseQuality\``,
      );
    }
  }
}
