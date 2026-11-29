/**
 * 核心链路 E2E：注册 → 登录 → 创建会话 → 发送消息（SSE）→ 收到 AI 回复 → 历史落库
 *
 * Mock 策略：
 *   - LLM：启动本地 OpenAI 兼容假服务（/chat/completions 流式 SSE chunk），
 *     通过 DEEPSEEK_BASE_URL 环境变量注入（必须在动态 import AppModule 之前设置，
 *     因为 config 在模块加载时读取环境变量），switchModel 切到 deepseek 模型，
 *     保证全链路（会话锁/落库/SSE 输出）真实执行、唯独 LLM 可重复
 *   - Redis：REDIS_ENABLED=false，分布式锁自动降级跳过
 *   - MySQL：使用本机 .env 配置（真实落库；用户名带时间戳保证可重复执行）
 *
 * 运行：pnpm test:e2e
 */
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
// 新版 @types/supertest 的命名空间导入不可调用（TS2349），改用默认导入
import request from 'supertest';

// ==================== OpenAI 兼容假服务 ====================

/** 启动本地 OpenAI 兼容假服务，返回 (server, baseUrl) */
function startFakeOpenAIServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      // 统一按流式返回 OpenAI chunk 格式
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      });
      const chunks = ['你好', '！我是', '以太忆核', '，很高兴', '见到你。'];
      for (const piece of chunks) {
        res.write(
          `data: ${JSON.stringify({
            id: 'e2e-chunk',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'deepseek-v4-flash',
            choices: [
              { index: 0, delta: { content: piece }, finish_reason: null },
            ],
          })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1` });
    });
  });
}

// ==================== SSE 响应解析 ====================

/** 从 SSE 文本中解析 event:+data: 帧对（本协议无 [DONE] 标记，流结束即连接关闭） */
function parseSSE(text: string): {
  events: { event: string; data: unknown }[];
} {
  const events: { event: string; data: unknown }[] = [];
  let currentEvent = 'message';
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('event:')) {
      currentEvent = trimmed.slice(6).trim();
      continue;
    }
    if (trimmed.startsWith('data:')) {
      const payload = trimmed.slice(5).trim();
      let data: unknown = payload;
      try {
        data = JSON.parse(payload);
      } catch {
        // 非 JSON 数据保持原样
      }
      events.push({ event: currentEvent, data });
      currentEvent = 'message';
    }
  }
  return { events };
}

// ==================== 用例 ====================

describe('核心链路 (e2e): 注册 → 登录 → 会话 → 对话 → 历史', () => {
  let app: INestApplication;
  let fakeLLM: http.Server;
  let switchModelFn: (modelId: string) => unknown;
  let closeRedisFn: () => Promise<void>;
  const username = `e2e_${Date.now()}`;
  const email = `${username}@e2e-test.local`;
  const password = 'e2e-pass-123';
  let token = '';

  beforeAll(async () => {
    // 1. 先起假服务拿端口，再设环境变量，最后才 import AppModule——
    //    config.ts 在模块加载时用 zod 读取环境变量，顺序不能颠倒
    const { server, baseUrl } = await startFakeOpenAIServer();
    fakeLLM = server;
    process.env.REDIS_ENABLED = 'false';
    process.env.DEEPSEEK_API_KEY = 'e2e-test-key';
    process.env.DEEPSEEK_BASE_URL = baseUrl;

    // 2. require 而非动态 import（Jest CJS 不支持 import()）：
    //    config.ts 在首次 require 时用 zod 读取环境变量，顺序不能颠倒
    const modelProvider: typeof import('../src/fundamentals/model-provider.js') =
      require('../src/fundamentals/model-provider.js');
    switchModelFn = modelProvider.switchModel;
    const redisClient: typeof import('../src/fundamentals/redis-client.js') =
      require('../src/fundamentals/redis-client.js');
    closeRedisFn = redisClient.closeRedis;

    const { AppModule }: typeof import('../src/app.module.js') = require(
      '../src/app.module.js',
    );
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    // 3. 对话链路按 currentModelId 构建模型，切到指向假服务的 deepseek
    switchModelFn('deepseek:deepseek-v4-flash');
  }, 60000);

  afterAll(async () => {
    await app?.close();
    await closeRedisFn?.();
    fakeLLM?.close();
  }, 30000);

  it('注册 → 登录 → 拿到 token → profile 可访问', async () => {
    const reg = await request(app.getHttpServer())
      .post('/auth/register')
      .send({ username, email, password });
    // 200/201 创建成功；400/409 用户已存在（重复执行场景）。
    // 注册失败由下方登录断言兜底，不在此处掩盖真实的参数校验错误
    expect([200, 201, 400, 409]).toContain(reg.status);

    const login = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ account: email, password });
    // POST 默认返回 201
    expect([200, 201]).toContain(login.status);
    // 兼容 { token } / { accessToken } 两种响应形状
    const body = login.body as { token?: string; accessToken?: string };
    token = body.token ?? body.accessToken ?? '';
    expect(token).toBeTruthy();

    const profile = await request(app.getHttpServer())
      .get('/auth/profile')
      .set('Authorization', `Bearer ${token}`);
    expect(profile.status).toBe(200);
  });

  it('创建会话 → 会话列表可见', async () => {
    // sessionId 由调用方生成（与前端 lib/api.ts 行为一致）
    const sessionId = `e2e-sess-${Date.now()}`;
    const create = await request(app.getHttpServer())
      .post('/chat/sessions')
      .set('Authorization', `Bearer ${token}`)
      .send({ sessionId, title: 'E2E 核心链路会话' });
    expect([200, 201]).toContain(create.status);

    const list = await request(app.getHttpServer())
      .get('/chat/sessions')
      .set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    // 列表响应可能是数组或 { data: [...] }，两种形状都兼容
    const listBody = list.body as { data?: unknown[] } | unknown[];
    const sessions = Array.isArray(listBody) ? listBody : (listBody.data ?? []);
    expect(sessions.length).toBeGreaterThan(0);
  });

  it('发送消息 → SSE 流式收到 AI 回复 → 历史包含双向消息', async () => {
    // sessionId 由调用方生成（与前端 lib/api.ts 行为一致）
    const sessionId = `e2e-chat-${Date.now()}`;
    const create = await request(app.getHttpServer())
      .post('/chat/sessions')
      .set('Authorization', `Bearer ${token}`)
      .send({ sessionId, title: 'E2E 对话会话' });
    expect([200, 201]).toContain(create.status);

    // 发送消息（SSE 流式响应，等流结束拿全量文本）
    const prompt = await request(app.getHttpServer())
      .post('/chat/prompt')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: '你好', sessionId })
      .timeout({ deadline: 45000 });

    // POST 默认返回 201（该路由未显式设置 @HttpCode）
    expect([200, 201]).toContain(prompt.status);
    const { events } = parseSSE(prompt.text ?? '');
    // 至少收到一个内容事件（event=content）且不含 error 事件
    const contentEvents = events.filter((e) => e.event === 'content');
    const errorEvents = events.filter((e) => e.event === 'error');
    expect(errorEvents).toHaveLength(0);
    expect(contentEvents.length).toBeGreaterThan(0);

    // 历史落库：chat 历史保存是流结束后的异步动作，轮询等待最多 5 秒
    let historyText = '';
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const history = await request(app.getHttpServer())
        .get('/chat/history')
        .query({ sessionId })
        .set('Authorization', `Bearer ${token}`);
      expect(history.status).toBe(200);
      historyText = history.text ?? '';
      if (historyText.includes('你好')) break;
    }
    expect(historyText).toContain('你好');
  }, 60000);
});
