/**
 * 磁盘意图规则单元测试
 *
 * 覆盖：操作意图、概念提问拦截、报告发送渠道/显式收件人解析。
 */

import {
  extractDeliveryIntent,
  isDiskConceptQuestion,
  matchesDeepScanIntent,
  matchesDiskIntent,
} from './disk-intent';

describe('disk-intent', () => {
  describe('matchesDeepScanIntent', () => {
    it('深度/彻底/全盘扫描等表述命中', () => {
      expect(matchesDeepScanIntent('深度扫描C盘')).toBe(true);
      expect(matchesDeepScanIntent('帮我彻底扫描一下D盘')).toBe(true);
      expect(matchesDeepScanIntent('全盘扫描，看看系统目录占了多少')).toBe(true);
      expect(matchesDeepScanIntent('深度分析下C盘')).toBe(true);
    });

    it('普通扫描/清理不触发深度扫描', () => {
      expect(matchesDeepScanIntent('扫描C盘')).toBe(false);
      expect(matchesDeepScanIntent('帮我清理C盘垃圾文件')).toBe(false);
      expect(matchesDeepScanIntent('看看磁盘占用')).toBe(false);
    });
  });

  describe('matchesDiskIntent', () => {
    it('磁盘对象 + 操作诉求才命中', () => {
      expect(matchesDiskIntent('帮我清理C盘')).toBe(true);
      expect(matchesDiskIntent('C盘空间不足，哪些能删')).toBe(true);
      expect(matchesDiskIntent('清理聊天记录')).toBe(false);
    });
  });

  describe('isDiskConceptQuestion', () => {
    it.each(['C盘是什么', '磁盘是什么', 'C盘和D盘有什么区别'])(
      '"%s" → 概念提问',
      (input) => {
        expect(isDiskConceptQuestion(input)).toBe(true);
      },
    );

    it('概念提问但带操作诉求时不拦截', () => {
      expect(isDiskConceptQuestion('C盘是什么盘，帮我清理一下')).toBe(false);
    });

    it('非磁盘话题不拦截', () => {
      expect(isDiskConceptQuestion('这个文件是什么')).toBe(false);
    });
  });

  describe('extractDeliveryIntent', () => {
    it('同时命中飞书与邮箱', () => {
      const result = extractDeliveryIntent(
        '帮我扫描C盘，生成报告发送到我的飞书和QQ邮箱',
      );
      expect(result.requested).toBe(true);
      expect(result.channels).toEqual(['feishu', 'email']);
      expect(result.explicitEmails).toEqual([]);
    });

    it('提取显式邮箱与飞书 ID', () => {
      const result = extractDeliveryIntent(
        '扫描D盘后把报告发到 alice@qq.com 和 ou_abc123',
      );
      expect(result.channels).toEqual(['feishu', 'email']);
      expect(result.explicitEmails).toEqual(['alice@qq.com']);
      expect(result.explicitFeishuIds).toEqual(['ou_abc123']);
    });

    it('只提邮箱时只命中 email', () => {
      const result = extractDeliveryIntent('扫描C盘，报告发我邮箱');
      expect(result.channels).toEqual(['email']);
    });

    it('没提任何渠道时不请求发送', () => {
      const result = extractDeliveryIntent('帮我清理C盘');
      expect(result.requested).toBe(false);
      expect(result.channels).toEqual([]);
    });

    it('否定语境不算发送诉求', () => {
      expect(extractDeliveryIntent('扫描C盘，不要发邮件').channels).toEqual([]);
      expect(extractDeliveryIntent('扫描C盘，别发飞书').channels).toEqual([]);
    });

    it('英文 email 也能识别', () => {
      expect(extractDeliveryIntent('scan C drive and email me').channels).toEqual([
        'email',
      ]);
    });
  });
});
