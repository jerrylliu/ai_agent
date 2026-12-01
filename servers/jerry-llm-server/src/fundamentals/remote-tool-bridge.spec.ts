/**
 * fundamentals/remote-tool-bridge.spec.ts
 *
 * 覆盖客户端工具桥的核心保障：
 *   1. 回传结果后唤醒等待方
 *   2. 超时后 reject 并清理，迟到的回传按"不存在"处理
 *   3. 重复提交幂等
 *   4. 会话 / 用户归属校验
 *   5. 断连清理会 reject 所有挂起调用
 */

import {
  awaitToolResult,
  submitToolResult,
  cleanupSession,
  createToolCallId,
} from './remote-tool-bridge';

jest.mock('./logger', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

describe('remote-tool-bridge', () => {
  it('回传结果后唤醒等待方', async () => {
    const toolCallId = createToolCallId();
    const sessionId = 's-resolve';
    let notified = false;

    const pendingPromise = awaitToolResult<string>({
      toolCallId,
      sessionId,
      userId: 'u1',
      toolName: 'disk_list_dir',
      notify: () => {
        notified = true;
      },
    });

    expect(notified).toBe(true);
    expect(
      submitToolResult({ toolCallId, sessionId, userId: 'u1', ok: true, data: 'hello' }),
    ).toEqual({ accepted: true });
    await expect(pendingPromise).resolves.toBe('hello');
  });

  it('超时后 reject，迟到的回传按不存在处理', async () => {
    const toolCallId = createToolCallId();
    const sessionId = 's-timeout';

    const pendingPromise = awaitToolResult({
      toolCallId,
      sessionId,
      userId: 'u1',
      toolName: 'disk_read_version',
      notify: () => {},
      timeoutMs: 30,
    });

    await expect(pendingPromise).rejects.toThrow(/超时/);
    expect(submitToolResult({ toolCallId, sessionId, ok: true, data: 1 })).toEqual({
      accepted: false,
      reason: 'not_found',
    });
  });

  it('重复提交只生效一次', async () => {
    const toolCallId = createToolCallId();
    const sessionId = 's-idempotent';

    const pendingPromise = awaitToolResult({
      toolCallId,
      sessionId,
      userId: 'u1',
      toolName: 'disk_find_signatures',
      notify: () => {},
    });

    expect(submitToolResult({ toolCallId, sessionId, ok: true, data: 1 }).accepted).toBe(
      true,
    );
    expect(submitToolResult({ toolCallId, sessionId, ok: true, data: 2 })).toEqual({
      accepted: false,
      reason: 'not_found',
    });
    await expect(pendingPromise).resolves.toBe(1);
  });

  it('会话不匹配视为不存在', async () => {
    const toolCallId = createToolCallId();
    const sessionId = 's-a';

    const pendingPromise = awaitToolResult({
      toolCallId,
      sessionId,
      userId: 'u1',
      toolName: 'disk_list_dir',
      notify: () => {},
    });

    expect(
      submitToolResult({ toolCallId, sessionId: 's-other', ok: true, data: 1 }),
    ).toEqual({ accepted: false, reason: 'not_found' });

    submitToolResult({ toolCallId, sessionId, ok: true, data: 'ok' });
    await expect(pendingPromise).resolves.toBe('ok');
  });

  it('用户不匹配时拒绝并保留等待盒', async () => {
    const toolCallId = createToolCallId();
    const sessionId = 's-user';

    const pendingPromise = awaitToolResult({
      toolCallId,
      sessionId,
      userId: 'u1',
      toolName: 'disk_list_dir',
      notify: () => {},
    });

    expect(
      submitToolResult({ toolCallId, sessionId, userId: 'u2', ok: true, data: 1 }),
    ).toEqual({ accepted: false, reason: 'forbidden' });

    // 真正的所有者仍可正常回传
    expect(
      submitToolResult({ toolCallId, sessionId, userId: 'u1', ok: true, data: 3 }).accepted,
    ).toBe(true);
    await expect(pendingPromise).resolves.toBe(3);
  });

  it('客户端报错时以错误结束等待', async () => {
    const toolCallId = createToolCallId();
    const sessionId = 's-error';

    const pendingPromise = awaitToolResult({
      toolCallId,
      sessionId,
      userId: 'u1',
      toolName: 'disk_read_version',
      notify: () => {},
    });

    submitToolResult({ toolCallId, sessionId, ok: false, error: '节点不存在' });
    await expect(pendingPromise).rejects.toThrow('节点不存在');
  });

  it('断连清理会 reject 该会话所有挂起调用', async () => {
    const sessionId = 's-cleanup';
    const first = awaitToolResult({
      toolCallId: createToolCallId(),
      sessionId,
      userId: 'u1',
      toolName: 'disk_list_dir',
      notify: () => {},
    });
    const second = awaitToolResult({
      toolCallId: createToolCallId(),
      sessionId,
      userId: 'u1',
      toolName: 'disk_find_signatures',
      notify: () => {},
    });

    expect(cleanupSession(sessionId)).toBe(2);
    await expect(first).rejects.toThrow(/断开/);
    await expect(second).rejects.toThrow(/断开/);
    // 已清理的会话再次清理返回 0
    expect(cleanupSession(sessionId)).toBe(0);
  });
});
