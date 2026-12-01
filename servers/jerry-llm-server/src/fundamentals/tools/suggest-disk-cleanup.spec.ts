/**
 * suggest_disk_cleanup 工具单元测试
 *
 * 覆盖：
 *   1. 有 SSE 连接时推送 disk_action_card，且回给模型的口径明确"未扫描、未删除"
 *   2. 无 SSE 连接（飞书等渠道）时降级为文字说明，不写响应
 *   3. 非法盘符被参数校验拦下
 *   4. 客户端开启"自动打开"时，措辞改为"已在本机打开窗口"（仍禁止声称已扫描）
 */

jest.mock('../logger', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  executeSuggestDiskCleanup,
  suggestDiskCleanupSchema,
} from './suggest-disk-cleanup';
import type { DiskActionCardPayload } from '../sse-writer';

function createMockResponse() {
  return { write: jest.fn(), writableEnded: false };
}

describe('suggest_disk_cleanup', () => {
  it('schema 声明了必填 reason，盘符可选', () => {
    const params = suggestDiskCleanupSchema.function.parameters as {
      required?: string[];
      properties: Record<string, unknown>;
    };
    expect(suggestDiskCleanupSchema.function.name).toBe('suggest_disk_cleanup');
    expect(params.required).toEqual(['reason']);
    expect(Object.keys(params.properties)).toEqual(['volume', 'reason']);
  });

  it('有 SSE 连接时推送卡片，并要求模型不得声称已扫描/已清理', async () => {
    const res = createMockResponse();

    const result = await executeSuggestDiskCleanup(
      { volume: 'c:', reason: '清理 C 盘空间' },
      { res: res as any },
    );

    expect(result.success).toBe(true);
    expect(result.message).toContain('不要声称已经扫描');
    const frame = res.write.mock.calls[0][0] as string;
    expect(frame).toContain('event: disk_action_card');
    // 盘符统一转成大写
    expect(JSON.parse(frame.split('data: ')[1])).toEqual({
      volume: 'C:',
      reason: '清理 C 盘空间',
    });
  });

  it('无 SSE 连接时降级为文字说明，不写响应', async () => {
    const result = await executeSuggestDiskCleanup({ reason: '磁盘满了' });

    expect(result.success).toBe(true);
    expect(result.message).toContain('磁盘分析');
    expect(result.message).toContain('桌面端');
  });

  it('盘符格式非法时返回参数错误', async () => {
    const result = await executeSuggestDiskCleanup(
      { volume: 'C盘', reason: '清理' },
      { res: createMockResponse() as any },
    );

    expect(result.success).toBe(false);
    expect(result.message).toContain('参数不合法');
  });

  it('autoOpenDisk=true 且带盘符时，措辞改为"已在本机打开窗口并预选盘符"', async () => {
    const res = createMockResponse();
    const result = await executeSuggestDiskCleanup(
      { volume: 'c:', reason: '清理 C 盘空间' },
      { res: res as any, autoOpenDisk: true },
    );

    expect(result.success).toBe(true);
    expect(result.message).toContain('已在本机打开');
    expect(result.message).toContain('预选盘符 C:');
    expect(result.message).toContain('不要声称已经扫描');
    // 仍然只推一张卡片，不触发任何扫描
    expect(res.write).toHaveBeenCalledTimes(1);
  });

  it('autoOpenDisk=true 但未指定盘符时，说明默认预选 C 盘', async () => {
    const result = await executeSuggestDiskCleanup(
      { reason: '磁盘满了' },
      { res: createMockResponse() as any, autoOpenDisk: true },
    );

    expect(result.message).toContain('默认预选 C 盘');
  });

  it('卡片同时登记到请求级收集器（供服务端落库，刷新会话后不丢失）', async () => {
    const res = createMockResponse();
    const diskActions: DiskActionCardPayload[] = [];

    await executeSuggestDiskCleanup(
      { volume: 'd:', reason: '清理 D 盘' },
      { res: res as any, diskActions },
    );

    expect(diskActions).toEqual([{ volume: 'D:', reason: '清理 D 盘' }]);
  });

  it('概念性提问不推送卡片、不登记收集器（模型误调用时确定性拦截）', async () => {
    const res = createMockResponse();
    const diskActions: DiskActionCardPayload[] = [];

    const result = await executeSuggestDiskCleanup(
      { reason: '用户询问 C 盘是什么' },
      { res: res as any, diskActions, originalQuery: 'C盘是什么' },
    );

    expect(result.success).toBe(true);
    expect(result.message).toContain('概念');
    expect(res.write).not.toHaveBeenCalled();
    expect(diskActions).toEqual([]);
  });

  it('概念提问但带操作诉求时不拦截（"C盘是什么盘，帮我清理"）', async () => {
    const res = createMockResponse();

    await executeSuggestDiskCleanup(
      { volume: 'c:', reason: '清理 C 盘' },
      { res: res as any, originalQuery: 'C盘是什么盘，帮我清理一下' },
    );

    expect(res.write).toHaveBeenCalledTimes(1);
  });

  it('无 SSE 连接时不登记卡片（没有展示渠道，落库会凭空出现卡片）', async () => {
    const diskActions: DiskActionCardPayload[] = [];

    await executeSuggestDiskCleanup({ reason: '磁盘满了' }, { diskActions });

    expect(diskActions).toEqual([]);
  });

  it('用户要求把报告发飞书/邮箱时，卡片透传 report 且措辞不谎称已发送', async () => {
    const res = createMockResponse();
    const diskActions: DiskActionCardPayload[] = [];

    const result = await executeSuggestDiskCleanup(
      { volume: 'c:', reason: '清理 C 盘并出报告' },
      {
        res: res as any,
        diskActions,
        originalQuery:
          '帮我清理C盘，扫描完把报告发到飞书和我的邮箱 boss@qq.com',
      },
    );

    const card = diskActions[0];
    expect(card.report).toEqual({
      requested: true,
      channels: ['feishu', 'email'],
      explicitEmails: ['boss@qq.com'],
      explicitFeishuIds: [],
    });
    expect(result.message).toContain('自动发送到飞书、邮箱');
    expect(result.message).toContain('不要声称已经扫描完成');
    // 仍然只推一张卡片
    expect(res.write).toHaveBeenCalledTimes(1);
  });

  it('否定语境（"不要发邮箱"）不产生 report', async () => {
    const res = createMockResponse();
    const diskActions: DiskActionCardPayload[] = [];

    await executeSuggestDiskCleanup(
      { reason: '清理 C 盘' },
      {
        res: res as any,
        diskActions,
        originalQuery: '帮我清理C盘，不要发邮箱也不要发飞书',
      },
    );

    expect(diskActions[0].report).toBeUndefined();
  });

  it('用户点名"深度扫描"时卡片透传 deepScan 并给出引导措辞', async () => {
    const res = createMockResponse();
    const diskActions: DiskActionCardPayload[] = [];

    const result = await executeSuggestDiskCleanup(
      { volume: 'c:', reason: '深度扫描 C 盘' },
      {
        res: res as any,
        diskActions,
        originalQuery: '深度扫描C盘，看看系统目录占了多少',
      },
    );

    expect(diskActions[0].deepScan).toBe(true);
    expect(diskActions[0].report).toBeUndefined();
    expect(result.message).toContain('深度扫描');
    expect(result.message).toContain('管理员授权');
  });

  it('普通扫描/清理不触发 deepScan', async () => {
    const res = createMockResponse();
    const diskActions: DiskActionCardPayload[] = [];

    await executeSuggestDiskCleanup(
      { volume: 'c:', reason: '清理 C 盘' },
      { res: res as any, diskActions, originalQuery: '帮我扫描C盘看看什么最占空间' },
    );

    expect(diskActions[0].deepScan).toBeUndefined();
  });
});
