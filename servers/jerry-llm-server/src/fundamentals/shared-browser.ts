/**
 * 共享无头浏览器单例
 *
 * PDF 导出与 Mermaid 渲染都需要 Chrome，二者必须复用同一个实例：
 * 每次冷启动 Chrome 需 1~2s，且多实例会让容器内存翻倍。
 *
 * 断开自动置空（浏览器崩溃/进程退出）后，下次调用会重新拉起。
 */

import type { Browser } from 'puppeteer';

type WebCrawlerModule = typeof import('./web-crawler.js');

let sharedBrowser: Browser | null = null;
let launchingPromise: Promise<Browser> | null = null;

/**
 * 获取共享浏览器实例（懒加载 + 并发安全）。
 *
 * web-crawler/puppeteer 只在首次调用时 require：单测与不使用 PDF 的路径
 * 无需承担 puppeteer 的加载成本（其 ESM 产物也无法被 jest 的 CJS 转换处理）。
 */
export async function getSharedBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.connected) return sharedBrowser;
  if (!launchingPromise) {
    const { launchBrowser } = require('./web-crawler.js') as WebCrawlerModule;
    launchingPromise = launchBrowser()
      .then((browser) => {
        sharedBrowser = browser;
        browser.once('disconnected', () => {
          sharedBrowser = null;
        });
        return browser;
      })
      .finally(() => {
        launchingPromise = null;
      });
  }
  return launchingPromise;
}

/** 进程退出时关闭浏览器（避免留下孤儿 Chrome 进程） */
export async function closeSharedBrowser(): Promise<void> {
  if (sharedBrowser) {
    const browser = sharedBrowser;
    sharedBrowser = null;
    await browser.close().catch(() => undefined);
  }
}
