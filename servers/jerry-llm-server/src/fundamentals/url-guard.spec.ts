/**
 * fundamentals/url-guard.spec.ts
 *
 * 统一出站 URL 安全防护（SSRF 防线）单元测试
 */

import { isPrivateHost, validatePublicHttpUrl } from './url-guard';

// ==================== isPrivateHost ====================

describe('isPrivateHost', () => {
  const privateCases = [
    // localhost 变体
    'localhost',
    'LOCALHOST',
    'foo.localhost',
    'bar.local',
    'svc.internal',
    // IPv4 私有段
    '127.0.0.1',
    '127.8.8.8',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // 云元数据接口
    '0.0.0.0',
    '100.64.0.1', // CGNAT 段
    // IPv6
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '[::1]',
    '0:0:0:0:0:0:0:1',
  ];

  it.each(privateCases)('应判定 %s 为私网/环回地址', (host) => {
    expect(isPrivateHost(host)).toBe(true);
  });

  const publicCases = [
    'example.com',
    'www.google.com',
    '8.8.8.8',
    '172.32.0.1', // 172.16/12 边界外
    '172.15.0.1',
    '192.169.1.1',
    '100.128.0.1', // CGNAT 边界外
    '1.2.3.4',
    '2606:4700::1', // 公网 IPv6
    '999.1.1.1', // 非法 IPv4 字面量，按公网处理，交给 DNS 解析层兜底
  ];

  it.each(publicCases)('应判定 %s 为公网地址', (host) => {
    expect(isPrivateHost(host)).toBe(false);
  });
});

// ==================== validatePublicHttpUrl ====================

describe('validatePublicHttpUrl', () => {
  it('合法公网 http/https URL 应通过', () => {
    expect(validatePublicHttpUrl('https://example.com/page')).toEqual({
      ok: true,
    });
    expect(validatePublicHttpUrl('http://example.com/page')).toEqual({
      ok: true,
    });
  });

  it('URL 格式非法应拒绝', () => {
    const r = validatePublicHttpUrl('not-a-url');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('格式非法');
  });

  it('非白名单协议应拒绝（默认禁止 ftp 等）', () => {
    const r = validatePublicHttpUrl('ftp://example.com/file');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('仅允许');
  });

  it('file 协议应拒绝', () => {
    expect(validatePublicHttpUrl('file:///etc/passwd').ok).toBe(false);
  });

  it('hostname 指向私网应拒绝', () => {
    const r = validatePublicHttpUrl('http://127.0.0.1:8080/admin');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('内网');
  });

  it('自定义协议白名单生效（https-only）', () => {
    const r = validatePublicHttpUrl('http://example.com', {
      allowedProtocols: ['https:'],
    });
    expect(r.ok).toBe(false);
  });
});

// ==================== assertPublicHttpUrlResolvable ====================

jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(),
}));

jest.mock('./logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { lookup } from 'node:dns/promises';
import { assertPublicHttpUrlResolvable } from './url-guard';

const mockLookup = lookup as unknown as jest.Mock;

describe('assertPublicHttpUrlResolvable', () => {
  beforeEach(() => {
    mockLookup.mockReset();
  });

  it('hostname 已是私网时应在同步层直接拒绝，不做 DNS 解析', async () => {
    const r = await assertPublicHttpUrlResolvable('http://169.254.169.254/');
    expect(r.ok).toBe(false);
    expect(mockLookup).not.toHaveBeenCalled();
  });

  it('hostname 公网但解析结果是内网（rebinding/变体写法）应拒绝', async () => {
    // 0x7f.0.0.1 的 hostname 级检测拦不住，靠 DNS 解析层兜底
    mockLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    const r = await assertPublicHttpUrlResolvable('http://0x7f.0.0.1/');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('内网');
  });

  it('多 A 记录混合公网+内网时应拒绝（不允许只查第一个）', async () => {
    mockLookup.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ]);
    const r = await assertPublicHttpUrlResolvable('http://mixed.example.com/');
    expect(r.ok).toBe(false);
  });

  it('解析结果全为公网 IP 应放行', async () => {
    mockLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const r = await assertPublicHttpUrlResolvable('https://example.com/');
    expect(r.ok).toBe(true);
  });

  it('DNS 解析失败应拒绝（此时 fetch 同样会失败）', async () => {
    mockLookup.mockRejectedValue(new Error('ENOTFOUND'));
    const r = await assertPublicHttpUrlResolvable('https://no-such.invalid/');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('解析失败');
  });
});
