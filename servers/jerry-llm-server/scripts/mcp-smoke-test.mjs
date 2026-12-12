// MCP Server 冒烟测试：stdio spawn → initialize → tools/list → tools/call
// 用原始 JSON-RPC over stdio，不依赖 inspector 下载
import { spawn } from 'node:child_process';

const cwd = 'E:/miaoma-ai-app/servers/jerry-llm-server';
const proc = spawn('node', ['--import', './scripts/ts-loader.mjs', '--experimental-transform-types', 'src/mcp-server.ts'], {
  cwd,
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, CHROMA_URL: 'http://localhost:8000' },
});

let buf = '';
const pending = new Map();
let nextId = 1;
let nonJsonFrames = 0; // stdout 协议纯度断言：stdio 模式下任何非 JSON 行都算协议污染

proc.stdout.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let idx;
  // 逐行解析 JSON-RPC 响应（stdio 模式按 \n 分帧）
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    } catch {
      nonJsonFrames++;
      console.error('[协议污染] stdout 出现非 JSON 行:', line.slice(0, 120));
    }
  }
});

proc.stderr.on('data', (c) => {
  const s = c.toString();
  if (/error|失败/i.test(s)) console.error('[stderr]', s.slice(0, 300));
});

function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    proc.stdin.write(frame);
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`timeout: ${method}`));
      }
    }, 120000);
  });
}

async function main() {
  // 1. initialize
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'smoke-test', version: '0.0.1' },
  });
  console.log('=== initialize ===');
  console.log('server:', JSON.stringify(init.result?.serverInfo));
  // 2. initialized 通知
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  // 3. tools/list
  const list = await rpc('tools/list', {});
  console.log('=== tools/list ===');
  for (const t of list.result?.tools ?? []) {
    console.log(`- ${t.name}: ${(t.description || '').slice(0, 60)}...`);
  }

  // 4. tools/call: search_knowledge_base
  const call = await rpc('tools/call', {
    name: 'search_knowledge_base',
    arguments: { query: 'KV cache ghost entries', top_k: 3 },
  });
  console.log('=== tools/call search_knowledge_base ===');
  const text = call.result?.content?.[0]?.text || '';
  const parsed = JSON.parse(text);
  console.log('total:', parsed.total, '| first hit source:', parsed.results?.[0]?.source?.slice(0, 60));
  console.log('first hit score:', parsed.results?.[0]?.score);

  // 5. tools/call: list_knowledge_base (brief)
  const listCall = await rpc('tools/call', {
    name: 'list_knowledge_base',
    arguments: { detail_level: 'brief' },
  });
  const listParsed = JSON.parse(listCall.result?.content?.[0]?.text || '{}');
  console.log('=== tools/call list_knowledge_base ===');
  console.log('totalDocuments:', listParsed.totalDocuments, 'totalChunks:', listParsed.totalChunks);

  console.log('=== SMOKE OK ===');
  console.log(`stdout 非 JSON 帧数: ${nonJsonFrames}（必须为 0，>0 = 日志污染协议通道）`);
  proc.kill();
  if (nonJsonFrames > 0) process.exit(2);
  process.exit(0);
}

main().catch((e) => {
  console.error('SMOKE FAILED:', e.message);
  proc.kill();
  process.exit(1);
});
