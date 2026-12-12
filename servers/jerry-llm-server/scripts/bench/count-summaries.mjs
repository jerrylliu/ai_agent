import { ChromaClient } from 'chromadb';

const client = new ChromaClient({ host: 'localhost', port: 8001 });
const col = await client.getCollection({ name: 'knowledge_base_bgem3' });

// 分页拉取全部 section_summary 的 id（小页 + offset 递增按返回长度推进）
const ids = new Set();
let offset = 0;
let staleLoops = 0;
for (;;) {
  const batch = await col.get({
    where: { chunk_role: 'section_summary' },
    include: ['metadatas'],
    limit: 200,
    offset,
  });
  const n = batch.ids.length;
  const before = ids.size;
  for (let i = 0; i < n; i++) ids.add(batch.ids[i]);
  const gained = ids.size - before;
  offset += n;
  if (n === 0) {
    staleLoops++;
    if (staleLoops >= 3) break;
  } else {
    staleLoops = 0;
  }
  if (offset > 50000) break;
}

// 用 metadata 拉文档 id
const docIds = new Set();
let off2 = 0;
let stale2 = 0;
for (;;) {
  const batch = await col.get({
    where: { chunk_role: 'section_summary' },
    include: ['metadatas'],
    limit: 200,
    offset: off2,
  });
  const n = batch.ids.length;
  for (const m of batch.metadatas) {
    const did = m?.documentId;
    if (typeof did === 'string') docIds.add(did);
  }
  off2 += n;
  if (n === 0) { stale2++; if (stale2 >= 3) break; } else { stale2 = 0; }
  if (off2 > 50000) break;
}

const total = await col.count();
console.log(JSON.stringify({
  uniqueSectionIds: ids.size,
  uniqueDocIds: docIds.size,
  collectionTotal: total,
}, null, 2));
