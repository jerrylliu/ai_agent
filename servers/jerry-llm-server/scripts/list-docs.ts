/**
 * 只读：列出当前文档表全部记录（诊断用）
 */
import 'dotenv/config';
import AppDataSource from '../src/typeorm-data-source.js';
import { Document } from '../src/entities/document.entity.js';

async function main(): Promise<void> {
  if (!AppDataSource.isInitialized) await AppDataSource.initialize();
  const docs = await AppDataSource.getRepository(Document).find({
    select: ['id', 'title', 'updatedAt'],
    order: { id: 'ASC' },
  });
  console.log(`共 ${docs.length} 篇：`);
  for (const d of docs) {
    console.log(`  #${d.id}《${d.title}》updatedAt=${d.updatedAt?.toISOString?.() ?? d.updatedAt}`);
  }
  await AppDataSource.destroy();
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
