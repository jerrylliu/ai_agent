/**
 * fundamentals/tools/send-notification.registration.spec.ts
 *
 * 验证两阶段交付的登记模式：
 *   - 有 deliveryPlans 收集器（聊天链路）→ 只登记 DeliveryPlan，不真实发送
 *   - 单计划守卫：同轮第二次调用被拒绝并给结构化建议
 *   - 无收集器（工作流兼容路径）→ 保持旧行为立即发送
 *   - 幂等键生成：sessionId/turnId/交付目标参与，同轮同目标稳定、跨轮可重新发送
 */

jest.mock('../logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../config', () => ({
  config: {
    notify: {
      feishuAppId: 'test-app',
      feishuAppSecret: 'test-secret',
      feishuDomain: 'https://open.feishu.cn',
      smtpHost: 'smtp.example.com',
      smtpPort: 465,
      smtpUser: 'u@x.com',
      smtpPass: 'pwd',
      smtpFrom: 'u@x.com',
    },
  },
}));

jest.mock('nodemailer', () => ({
  __esModule: true,
  default: { createTransport: jest.fn() },
}));

jest.mock('./multimodal-output', () => ({
  isChartImageUrl: jest.fn().mockReturnValue(false),
  parseChartImageUrl: jest.fn(),
  chartPngDataUri: jest.fn(),
  isMindmapImageUrl: jest.fn().mockReturnValue(false),
  parseMindmapImageUrl: jest.fn(),
  mindmapPngDataUri: jest.fn(),
}));

jest.mock('./generate-document', () => ({
  isDocumentUrl: jest.fn().mockReturnValue(false),
  getCachedDocument: jest.fn(),
}));

jest.mock('../feishu-notify.service', () => ({
  uploadImage: jest.fn(),
  uploadFile: jest.fn(),
  sendCardMessage: jest.fn(),
  sendImageMessage: jest.fn(),
  sendFileMessage: jest.fn(),
  detectReceiveIdType: jest.fn(),
  resolveOpenIdByEmail: jest.fn(),
  buildCardJson: jest.fn(),
}));

jest.mock('../metrics', () => ({
  metrics: { increment: jest.fn(), observe: jest.fn(), gauge: jest.fn() },
}));

// delivery-plan-store 依赖 redis-client：真实模块会在 import 期初始化连接，
// 必须整体 mock 掉（登记模式测试只关心 plans 数组，不关心 Redis 写入）
jest.mock('../redis-client', () => ({
  getRedis: () => null, // 降级为无 Redis，persistPendingPlan 静默跳过
}));

import type { ToolContext } from './index';
import type { DeliveryPlan } from '../delivery/delivery-plan';
import {
  buildDedupeKey,
  buildDeliveryTargetKey,
} from '../delivery/delivery-plan';
import {
  executeSendNotification,
  validateSendNotificationConfig,
  initSendNotificationStructuredResolver,
  isPlaceholderRecipient,
} from './send-notification';
import {
  uploadImage as feishuUploadImage,
  sendCardMessage,
} from '../feishu-notify.service';

const makeContext = (
  overrides: Partial<ToolContext> = {},
): ToolContext & { deliveryPlans: DeliveryPlan[] } => ({
  sessionId: 'sess-1',
  turnId: 'turn-3',
  source: 'fc-loop',
  deliveryPlans: [],
  ...overrides,
});

const validParams = {
  channel: 'email',
  title: '春季推送',
  content: '正文',
  recipients: ['user@qq.com'],
  attachments: [{ filename: 'spring.png', url: 'https://cdn/spring.png' }],
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('executeSendNotification 登记模式', () => {
  it('有收集器 → 登记 DeliveryPlan，不真实发送（feishu 上传/发卡未被调用）', async () => {
    const ctx = makeContext();
    const result = await executeSendNotification(
      { ...validParams, channel: 'feishu', recipients: ['oc_group1'] },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(result.planRegistered).toBe(true);
    expect(result.delivered).toBe(0); // 未真实送达
    expect(ctx.deliveryPlans).toHaveLength(1);

    const plan = ctx.deliveryPlans[0];
    expect(plan.channel).toBe('feishu');
    expect(plan.title).toBe('春季推送');
    expect(plan.source).toBe('fc-loop');
    expect(plan.dedupeKey).toBe(
      buildDedupeKey(
        'sess-1',
        'turn-3',
        buildDeliveryTargetKey({
          channel: 'feishu',
          recipients: ['oc_group1'],
        }),
      ),
    );
    // fc:// 无关：http 附件原样进入计划，等 Executor 校验
    expect(plan.attachments?.[0].url).toBe('https://cdn/spring.png');
    // 真实发送通道未被触碰
    expect(feishuUploadImage).not.toHaveBeenCalled();
    expect(sendCardMessage).not.toHaveBeenCalled();
  });

  it('DSML 流式来源 → plan.source 标记为 dsml-stream，幂等键沿用本轮 turnId', async () => {
    const ctx = makeContext({ source: 'dsml-stream', turnId: 'turn-dsml' });
    await executeSendNotification(validParams, ctx);

    expect(ctx.deliveryPlans[0].source).toBe('dsml-stream');
    expect(ctx.deliveryPlans[0].dedupeKey).toBe(
      buildDedupeKey(
        'sess-1',
        'turn-dsml',
        buildDeliveryTargetKey({
          channel: 'email',
          recipients: ['user@qq.com'],
        }),
      ),
    );
  });

  it('同一会话的新一轮请求（turnId 变化）首个计划幂等键不同，不会被上一轮回执吞掉', async () => {
    const ctx1 = makeContext({ turnId: 'turn-old' });
    const ctx2 = makeContext({ turnId: 'turn-new' });
    await executeSendNotification(validParams, ctx1);
    await executeSendNotification(validParams, ctx2);

    const targetKey = buildDeliveryTargetKey({
      channel: 'email',
      recipients: ['user@qq.com'],
    });
    expect(ctx1.deliveryPlans[0].dedupeKey).toBe(
      buildDedupeKey('sess-1', 'turn-old', targetKey),
    );
    expect(ctx2.deliveryPlans[0].dedupeKey).toBe(
      buildDedupeKey('sess-1', 'turn-new', targetKey),
    );
    expect(ctx1.deliveryPlans[0].dedupeKey).not.toBe(
      ctx2.deliveryPlans[0].dedupeKey,
    );
  });

  it('同轮模型改参数重调同一交付目标 → 生成相同 dedupeKey（防自愈式重复外发）', async () => {
    const ctx = makeContext();
    await executeSendNotification(
      { ...validParams, title: '初稿', content: '第一版正文' },
      ctx,
    );
    await executeSendNotification(
      { ...validParams, title: '改稿', content: '模型重试的第二版正文' },
      ctx,
    );

    expect(ctx.deliveryPlans).toHaveLength(2);
    expect(ctx.deliveryPlans[0].dedupeKey).toBe(
      ctx.deliveryPlans[1].dedupeKey,
    );
  });

  it('多计划上限：不同交付目标前 3 个正常登记（键不同），第 4 个被拒', async () => {
    const ctx = makeContext();
    for (let i = 0; i < 3; i++) {
      const r = await executeSendNotification(
        {
          ...validParams,
          title: `第${i + 1}封`,
          recipients: [`user${i + 1}@qq.com`],
        },
        ctx,
      );
      expect(r.success).toBe(true);
    }
    expect(ctx.deliveryPlans).toHaveLength(3);
    expect(
      new Set(ctx.deliveryPlans.map((p) => p.dedupeKey)).size,
    ).toBe(3);
    // 第 4 次调用：达上限被拒
    const fourth = await executeSendNotification(
      { ...validParams, recipients: ['user4@qq.com'] },
      ctx,
    );
    expect(fourth.success).toBe(false);
    expect(fourth.errors?.[0]).toContain('已达上限');
    expect(ctx.deliveryPlans).toHaveLength(3);
  });

  it('正文 Markdown 图片仍会合并进计划的 attachments（图随文走）', async () => {
    const ctx = makeContext();
    await executeSendNotification(
      {
        ...validParams,
        attachments: undefined,
        content: '看图 ![春](https://cdn/a.png) 和 ![夏](https://cdn/a.png)',
      },
      ctx,
    );

    const atts = ctx.deliveryPlans[0].attachments ?? [];
    expect(atts).toHaveLength(1); // 同 URL 去重
    expect(atts[0].url).toBe('https://cdn/a.png');
  });

  it('参数校验失败 → 不登记（收集器保持为空）', async () => {
    const ctx = makeContext();
    const result = await executeSendNotification({ title: '' }, ctx);

    expect(result.success).toBe(false);
    expect(ctx.deliveryPlans).toHaveLength(0);
  });
});

describe('executeSendNotification 兼容路径（工作流无收集器）', () => {
  it('无收集器 → 保持旧行为真实发送（email 通道走 SMTP，nodemailer 被触碰）', async () => {
    // emailAvailable 标志由 validateSendNotificationConfig 依据 config mock 设置，
    // 不调用则通道不可用，sendEmail 提前返回错误而不会触碰 nodemailer
    validateSendNotificationConfig();
    const nodemailer = require('nodemailer');
    const sendMail = jest.fn().mockResolvedValue({ messageId: 'm-1' });
    nodemailer.default.createTransport.mockReturnValue({ sendMail });

    const result = await executeSendNotification(validParams); // 不传 context

    // 直发路径：不走登记（planRegistered 未设置）
    expect(result.planRegistered).toBeUndefined();
    // 发送层被真实调用（结果取决于 mock 的 SMTP 响应）
    expect(nodemailer.default.createTransport).toHaveBeenCalled();
  });
});

describe('磁盘报告守卫', () => {
  it('磁盘扫描 + 发送渠道且无真实文档附件 → 拒绝登记，引导回入口卡片', async () => {
    const ctx = makeContext({
      originalQuery: '帮我清理C盘，扫描完把报告发到飞书和我的邮箱',
    });

    const result = await executeSendNotification(
      { ...validParams, channel: 'feishu', recipients: ['ou_user1'] },
      ctx,
    );

    expect(result.success).toBe(false);
    expect(result.errors?.[0]).toContain('磁盘报告尚未生成');
    expect(result.suggestion?.hint).toContain('suggest_disk_cleanup');
    // 不能被登记成普通交付计划
    expect(ctx.deliveryPlans).toHaveLength(0);
  });

  it('已带真实文档附件（fc://document/）时放行，兼容先出报告再发送', async () => {
    const ctx = makeContext({
      originalQuery: '帮我清理C盘，把报告发到我的邮箱',
    });

    const result = await executeSendNotification(
      {
        ...validParams,
        attachments: [
          { filename: 'report.pdf', url: 'fc://document/real-key-123' },
        ],
      },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(ctx.deliveryPlans).toHaveLength(1);
  });

  it('非磁盘请求不受影响', async () => {
    const ctx = makeContext({ originalQuery: '把结果发送到我的QQ邮箱' });
    const result = await executeSendNotification(validParams, ctx);
    expect(result.success).toBe(true);
    expect(ctx.deliveryPlans).toHaveLength(1);
  });
});

describe('isPlaceholderRecipient 占位符检测', () => {
  it('纯中文占位词（用户邮箱/我的邮箱）返回 true', () => {
    expect(isPlaceholderRecipient('用户邮箱')).toBe(true);
    expect(isPlaceholderRecipient('我的邮箱')).toBe(true);
    expect(isPlaceholderRecipient('')).toBe(true);
  });

  it('合法邮箱地址返回 false', () => {
    expect(isPlaceholderRecipient('user@qq.com')).toBe(false);
  });

  it('残留中文的收件人（描述性占位）返回 true', () => {
    expect(isPlaceholderRecipient('张三 user@qq.com')).toBe(true);
  });
});

describe('send_notification 结构化收件人解析（按 kind 查表）', () => {
  afterEach(() => {
    // 还原全局解析器，避免污染其他用例
    initSendNotificationStructuredResolver(async () => null);
  });

  it('模型传占位符"用户邮箱"时，按 userId+kind 查表解析本人邮箱并登记计划', async () => {
    initSendNotificationStructuredResolver(async (userId, kind) =>
      userId === '1' && kind === 'my_email' ? '2656280677@qq.com' : null,
    );
    const ctx = makeContext({ userId: '1' });

    const result = await executeSendNotification(
      { ...validParams, recipients: ['用户邮箱'] },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(result.planRegistered).toBe(true);
    expect(ctx.deliveryPlans[0].recipients).toEqual(['2656280677@qq.com']);
  });

  it('email 通道收件人缺失时同样按 my_email 查表兜底', async () => {
    initSendNotificationStructuredResolver(async (userId, kind) =>
      userId === '1' && kind === 'my_email' ? 'fallback@qq.com' : null,
    );
    const ctx = makeContext({ userId: '1' });

    const result = await executeSendNotification(
      { ...validParams, recipients: undefined },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(ctx.deliveryPlans[0].recipients).toEqual(['fallback@qq.com']);
  });

  it('feishu 通道按 my_feishu_id 查表（而非邮箱）', async () => {
    initSendNotificationStructuredResolver(async (userId, kind) =>
      userId === '1' && kind === 'my_feishu_id'
        ? 'ou_' + 'a'.repeat(16)
        : null,
    );
    const ctx = makeContext({ userId: '1' });

    const result = await executeSendNotification(
      { ...validParams, channel: 'feishu', recipients: ['用户'] },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(ctx.deliveryPlans[0].recipients?.[0]).toMatch(/^ou_/);
  });

  it('用户已显式给出合法邮箱时不查表（显式地址优先）', async () => {
    const resolver = jest.fn(async () => 'should-not-be-used@qq.com');
    initSendNotificationStructuredResolver(resolver);
    const ctx = makeContext({ userId: '1' });

    await executeSendNotification(
      { ...validParams, recipients: ['explicit@qq.com'] },
      ctx,
    );

    expect(resolver).not.toHaveBeenCalled();
    expect(ctx.deliveryPlans[0].recipients).toEqual(['explicit@qq.com']);
  });

  it('查表无结果时保持原 recipients（由上层提示用户补充）', async () => {
    initSendNotificationStructuredResolver(async () => null);
    const ctx = makeContext({ userId: '1' });

    const result = await executeSendNotification(
      { ...validParams, recipients: ['用户邮箱'] },
      ctx,
    );

    expect(result.success).toBe(true);
    expect(ctx.deliveryPlans[0].recipients).toEqual(['用户邮箱']);
  });

  it('无 userId 上下文时不触发解析', async () => {
    const resolver = jest.fn(async () => 'x@qq.com');
    initSendNotificationStructuredResolver(resolver);
    const ctx = makeContext({ userId: undefined });

    await executeSendNotification(
      { ...validParams, recipients: ['用户邮箱'] },
      ctx,
    );

    expect(resolver).not.toHaveBeenCalled();
  });
});
