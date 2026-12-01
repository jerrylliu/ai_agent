/**
 * 磁盘分析待处理意图测试
 *
 * 覆盖跨窗口传参的关键边界：
 *   1. 盘符归一化（c / C / C: / C盘 / C:\ → C:）
 *   2. 写入后可读、且读取是幂等的（StrictMode 重复挂载不会丢意图）
 *   3. 超过 60 秒的意图过期失效
 *   4. 非法 JSON / 缺失 createdAt 时安全返回 null
 *   5. clear 后不再读到
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  clearDiskPendingIntent,
  normalizeVolume,
  readDiskPendingIntent,
  writeDiskPendingIntent,
} from './disk-intent';

const KEY = 'disk-analyzer-pending-intent';

describe('disk-intent', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  describe('normalizeVolume', () => {
    it.each([
      ['c', 'C:'],
      ['C', 'C:'],
      ['C:', 'C:'],
      ['c盘', 'C:'],
      ['D:\\', 'D:'],
      ['  e:  ', 'E:'],
    ])('%s → %s', (input, expected) => {
      expect(normalizeVolume(input)).toBe(expected);
    });

    it('无法识别的输入返回 undefined', () => {
      expect(normalizeVolume(undefined)).toBeUndefined();
      expect(normalizeVolume('')).toBeUndefined();
      expect(normalizeVolume('C盘目录')).toBeUndefined();
      expect(normalizeVolume('12')).toBeUndefined();
    });
  });

  it('写入后读取返回归一化盘符，且读取不删除（幂等）', () => {
    writeDiskPendingIntent({ volume: 'c', autoScan: true });

    const first = readDiskPendingIntent();
    expect(first).toMatchObject({ volume: 'C:', autoScan: true });

    // StrictMode 会重复执行 effect：第二次读取仍应拿到同一份意图
    const second = readDiskPendingIntent();
    expect(second).toMatchObject({ volume: 'C:', autoScan: true });
  });

  it('未指定盘符时 volume 为 undefined', () => {
    writeDiskPendingIntent({ autoScan: false });
    const intent = readDiskPendingIntent();
    expect(intent?.volume).toBeUndefined();
    expect(intent?.autoScan).toBe(false);
  });

  it('超过 60 秒的意图视为过期', () => {
    writeDiskPendingIntent({ volume: 'C:', autoScan: true });
    const now = Date.now() + 61_000;
    expect(readDiskPendingIntent(now)).toBeNull();
  });

  it('非法 JSON 或缺失 createdAt 时返回 null', () => {
    localStorage.setItem(KEY, '{not json');
    expect(readDiskPendingIntent()).toBeNull();

    localStorage.setItem(KEY, JSON.stringify({ volume: 'C:', autoScan: true }));
    expect(readDiskPendingIntent()).toBeNull();
  });

  it('clear 之后读取为 null', () => {
    writeDiskPendingIntent({ volume: 'C:', autoScan: true });
    clearDiskPendingIntent();
    expect(readDiskPendingIntent()).toBeNull();
  });

  it('深度扫描诉求随意图透传', () => {
    writeDiskPendingIntent({ volume: 'C:', autoScan: true, deepScan: true });
    expect(readDiskPendingIntent()?.deepScan).toBe(true);

    // 未带 deepScan 的意图不产生该字段（undefined 序列化后不落盘）
    writeDiskPendingIntent({ volume: 'D:', autoScan: true });
    expect(readDiskPendingIntent()?.deepScan).toBeUndefined();
  });

  it('报告诉求随意图透传（通道 + 显式收件人）', () => {
    writeDiskPendingIntent({
      volume: 'C:',
      autoScan: true,
      report: {
        channels: ['feishu', 'email'],
        explicitEmails: ['boss@qq.com'],
        explicitFeishuIds: ['ou_abc'],
      },
    });

    const intent = readDiskPendingIntent();
    expect(intent?.report).toEqual({
      channels: ['feishu', 'email'],
      explicitEmails: ['boss@qq.com'],
      explicitFeishuIds: ['ou_abc'],
    });
  });

  it('非法通道被过滤；全部非法则不产生报告诉求', () => {
    // 模拟 localStorage 被篡改/遗留旧格式
    const tampered = {
      channels: ['sms', 'email'],
      explicitEmails: [1, 'a@qq.com'],
    } as unknown as { channels: Array<'feishu' | 'email'>; explicitEmails?: string[] };
    writeDiskPendingIntent({ autoScan: true, report: tampered });
    expect(readDiskPendingIntent()?.report).toEqual({
      channels: ['email'],
      explicitEmails: ['a@qq.com'],
      explicitFeishuIds: undefined,
    });

    localStorage.setItem(
      KEY,
      JSON.stringify({
        autoScan: true,
        report: { channels: ['sms'] },
        createdAt: Date.now(),
      }),
    );
    expect(readDiskPendingIntent()?.report).toBeUndefined();
  });
});
