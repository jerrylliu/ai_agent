/**
 * fundamentals/tools/crawl-webpage.spec.ts
 *
 * crawl_webpage 工具单元测试
 * Mock web-crawler，测试 schema 和参数校验
 */

jest.mock('../logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../web-crawler', () => ({
  crawlWebsite: jest.fn(),
}));

jest.mock('../url-guard', () => ({
  assertPublicHttpUrlResolvable: jest.fn(),
}));

import { executeCrawlWebpage, crawlWebpageSchema } from './crawl-webpage';
import { assertPublicHttpUrlResolvable } from '../url-guard';

const mockGuard = assertPublicHttpUrlResolvable as unknown as jest.Mock;

describe('crawl_webpage 工具', () => {
  describe('crawlWebpageSchema', () => {
    it('应定义正确的函数名', () => {
      expect(crawlWebpageSchema.function.name).toBe('crawl_webpage');
    });

    it('url 应为必填参数', () => {
      expect(crawlWebpageSchema.function.parameters.required).toContain('url');
    });

    it('enable_js_rendering 默认应为 false', () => {
      const props = crawlWebpageSchema.function.parameters.properties as any;
      expect(props.enable_js_rendering.default).toBe(false);
    });
  });

  describe('executeCrawlWebpage', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      // 默认放行：安全校验通过，聚焦测试工具本身的抓取逻辑
      mockGuard.mockResolvedValue({ ok: true });
    });

    it('URL 指向私网/解析到内网时应拒绝抓取且不调用 crawlWebsite', async () => {
      const { crawlWebsite } = require('../web-crawler');
      mockGuard.mockResolvedValue({
        ok: false,
        reason: 'URL 解析结果指向内网/环回地址',
      });

      const r = await executeCrawlWebpage({
        url: 'https://rebind.example.com',
      });
      expect(r.error).toContain('URL 不允许访问');
      expect(r.error).toContain('内网');
      expect(crawlWebsite).not.toHaveBeenCalled();
    });

    it('URL 为空时应返回错误', async () => {
      const r = await executeCrawlWebpage({ url: '' });
      // zod 拦截，错误信息带字段路径前缀
      expect(r.error).toMatch(/url/i);
      expect(r.content).toBe('');
    });

    it('URL 为空白时应返回错误', async () => {
      const r = await executeCrawlWebpage({ url: '   ' });
      // zod .url() 校验会拒绝非 HTTP/HTTPS 字符串
      expect(r.error).toMatch(/url/i);
    });

    it('应委托 crawlWebsite 并返回结果', async () => {
      const { crawlWebsite } = require('../web-crawler');
      crawlWebsite.mockResolvedValue({
        pages: [
          { url: 'https://example.com', title: 'Test', markdown: '# Hello' },
        ],
        errors: [],
      });

      const r = await executeCrawlWebpage({ url: 'https://example.com' });
      expect(r.url).toBe('https://example.com');
      expect(r.title).toBe('Test');
      expect(r.content).toBe('# Hello');
      expect(r.contentLength).toBe(7);
      expect(r.error).toBeUndefined();
    });

    it('抓取失败时应返回错误', async () => {
      const { crawlWebsite } = require('../web-crawler');
      crawlWebsite.mockRejectedValue(new Error('Network error'));

      const r = await executeCrawlWebpage({ url: 'https://fail.com' });
      expect(r.error).toContain('抓取失败');
    });
  });
});
