/**
 * 统一出站 URL 安全防护（SSRF 防线）
 *
 * 背景：服务端存在多处"根据 URL 发起出站请求"的场景（网页抓取、Webhook、
 * 文档图片拉取），URL 可能来自 LLM 生成内容或用户输入，属于不可信输入。
 * 此前各调用点各自实现了强弱不一的私网检测（有的完整、有的简化、有的缺失），
 * 本模块将防线收口为一处，供所有出站请求调用点复用。
 *
 * 防线分层：
 *   1. validatePublicHttpUrl（同步）：URL 格式、协议白名单、hostname 私网检测
 *      —— 覆盖 localhost 变体、IPv4 私有段、IPv6 环回/ULA/链路本地、0.0.0.0
 *   2. assertPublicHttpUrlResolvable（异步）：在 1 的基础上做 DNS 解析，
 *      对解析出的每个 IP 再做私网检测
 *      —— 拦截"hostname 看着正常但解析结果是内网"的绕过手法（如
 *         十六进制 IP 0x7f.0.0.1、十进制整数 IP 2130706433、DNS rebinding 的一次性解析）
 *
 * 已知残留风险（超出本层能力，调用方需知晓）：
 *   - 重定向跟随：fetch/page.goto 默认跟随 3xx，公网 URL 可能重定向到内网。
 *     需要彻底封堵的场景应使用 redirect: 'manual' 自行逐跳校验
 *   - TOCTOU：本模块解析 DNS 与 fetch 实际解析是两次独立查询，
 *     理论上存在解析结果被切换的窗口（rebinding 的完整解法需解析器级固定）
 */

import { lookup } from 'node:dns/promises';
import { logger } from './logger';

// ==================== 私网 hostname 检测 ====================

/**
 * 判断 hostname 是否为私网/环回/链路本地地址
 * 覆盖：localhost 变体、IPv4 私有段、IPv6 环回/ULA/链路本地、0.0.0.0
 */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, ''); // 去掉 FQDN 末尾点
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  // IPv4 字面量：127/8、10/8、172.16/12、192.168/16、169.254/16、0/8、100.64/10
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((n) => n > 255)) return false; // 非法 IP 按公网处理，交给 DNS 解析层兜底
    const [a, b] = octets;
    return (
      a === 0 ||
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  // IPv6 字面量：::1、fc00::/7（含 fd00::/8）、fe80::/10、0:0:0:0:0:0:0:1
  const v6 = host.replace(/^\[|\]$/g, '');
  if (v6.includes(':')) {
    const normalized = v6.toLowerCase();
    return (
      normalized === '::1' ||
      normalized === '::' ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      /^fe[89ab]/.test(normalized) ||
      normalized === '0:0:0:0:0:0:0:1'
    );
  }
  return false;
}

// ==================== URL 校验（同步） ====================

export interface UrlGuardOptions {
  /** 允许的协议白名单，默认 ['https:', 'http:'] */
  allowedProtocols?: string[];
  /** 日志/报错中用于标识调用场景的标签，如 'Webhook'、'crawl_webpage' */
  label?: string;
}

export interface UrlGuardResult {
  ok: boolean;
  reason?: string;
}

/**
 * 同步校验 URL 可否安全出站：格式合法 + 协议在白名单内 + hostname 非私网。
 * 只做字符串级检查，不做 DNS 解析；完整防线请用 assertPublicHttpUrlResolvable。
 */
export function validatePublicHttpUrl(
  url: string,
  options: UrlGuardOptions = {},
): UrlGuardResult {
  const allowed = options.allowedProtocols ?? ['https:', 'http:'];
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: 'URL 格式非法' };
  }
  if (!allowed.includes(parsed.protocol)) {
    return {
      ok: false,
      reason: `仅允许 ${allowed.join('/')} 协议`,
    };
  }
  if (isPrivateHost(parsed.hostname)) {
    return { ok: false, reason: '禁止指向内网/环回地址' };
  }
  return { ok: true };
}

// ==================== URL 校验（含 DNS 解析，异步） ====================

/**
 * 完整防线：同步校验 + DNS 解析出所有地址后逐一做私网检测。
 *
 * 必须在发起 fetch/page.goto 之前调用；解析失败视为不可访问（此时
 * fetch 同样会失败），直接拒绝而不是放行。
 */
export async function assertPublicHttpUrlResolvable(
  url: string,
  options: UrlGuardOptions = {},
): Promise<UrlGuardResult> {
  const syncResult = validatePublicHttpUrl(url, options);
  if (!syncResult.ok) return syncResult;

  const parsed = new URL(url);
  let addresses: { address: string; family: number }[];
  try {
    // all: true —— 拿到全部解析结果，任意一个命中私网即拒绝
    //（多 A 记录场景下只查第一个会被"公网+内网混合解析"绕过）
    addresses = await lookup(parsed.hostname, { all: true });
  } catch {
    return { ok: false, reason: '域名解析失败' };
  }

  for (const { address } of addresses) {
    if (isPrivateHost(address)) {
      logger.warn('出站 URL 解析到私网/环回地址，已拦截', {
        module: 'UrlGuard',
        label: options.label ?? 'unknown',
        url,
        resolvedAddress: address,
      });
      return { ok: false, reason: 'URL 解析结果指向内网/环回地址' };
    }
  }
  return { ok: true };
}
