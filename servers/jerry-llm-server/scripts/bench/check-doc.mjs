import { ChromaClient } from 'chromadb';

const client = new ChromaClient({ host: 'localhost', port: 8001 });
const col = await client.getCollection({ name: 'knowledge_base_bgem3' });

// 取日志里最近入库的 documentId（dsid_914d75cb...）
const target = process.argv[2];
const res = await col.get({
  where: { documentId: target },
  include: ['metadatas'],
  limit: 50,
});
const roles = {};
for (const m of res.metadatas) {
  const r = m?.chunk_role || 'unknown';
  roles[r] = (roles[r] || 0) + 1;
}
console.log(JSON.stringify({ target, totalBlocks: res.ids.length, byRole: roles }, null, 2));
