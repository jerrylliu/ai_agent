/**
 * Mermaid 图表服务端渲染：```mermaid 源码 → PNG
 *
 * 产品语义（与前端约定）：
 *   - 编辑态：编辑器里始终展示 mermaid 源码，可读可改；
 *   - 预览/导出：必须出图。预览走 docx 导出链路，docx/PDF 两个出口共用本模块，
 *     因此"预览所见"与"导出所得"天然一致。
 *
 * 实现要点：
 *   - 复用 shared-browser 的 Chrome 单例（PDF 导出已在用，不额外起进程）；
 *   - mermaid v11 的 dist/mermaid.min.js 以经典脚本注入，挂载到 globalThis.mermaid，
 *     无需在 Node 侧加载 ESM 图表引擎；
 *   - 自适应缩放：PNG 宽度上限 MAX_PNG_WIDTH，既保证 480/l600px 版面下清晰，
 *     又避免 8700px 宽的图产出数 MB 的 PNG（docx/PDF 体积失控）；
 *   - 磁盘缓存命中的图不再启动浏览器（同一文档重复预览接近零开销）；
 *   - 渲染失败一律返回 null，由调用方降级为源码文本，绝不丢内容。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Page } from 'puppeteer';
import { runtimePaths } from './config.js';
import { logger } from './logger.js';
import { getSharedBrowser } from './shared-browser.js';

// 本服务编译为 CJS（无 package.json type: module），直接用 require.resolve 定位包内资源
const MERMAID_BUNDLE_PATH = require.resolve('mermaid/dist/mermaid.min.js');
const MERMAID_VERSION = (require('mermaid/package.json') as { version: string })
  .version;

/** PNG 最大宽度：导出页宽约 600px，2.6 倍余量足够清晰 */
const MAX_PNG_WIDTH = 1600;
const MAX_SCALE = 2;
const MIN_SCALE = 0.4;
const RENDER_TIMEOUT_MS = 15_000;
const MEMORY_CACHE_LIMIT = 64;
const THEME = 'default';

/** 缓存目录懒计算：单测会 mock config，导入期不触碰 runtimePaths */
function cacheDir(): string {
  return path.join(runtimePaths.uploads, '_mermaid');
}

export interface MermaidPng {
  png: Buffer;
  /** 图表自然宽度（CSS px，未乘缩放倍数），用于导出侧等比计算 */
  width: number;
  height: number;
}

interface MermaidApi {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, text: string) => Promise<{ svg: string }>;
}

const MERMAID_CONFIG: Record<string, unknown> = {
  startOnLoad: false,
  // 内容来自用户文档，仍按 strict 处理：不执行脚本、不放开 HTML 标签
  securityLevel: 'strict',
  theme: THEME,
  // 生产容器装的是 font-noto-cjk；Windows 开发机回退微软雅黑
  fontFamily: '"Noto Sans CJK SC","Microsoft YaHei",sans-serif',
  flowchart: { htmlLabels: false, useMaxWidth: false },
  sequence: { useMaxWidth: false },
  er: { useMaxWidth: false },
  gantt: { useMaxWidth: false },
};

const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 0; background: #fff; }
  #mermaid-host { display: inline-block; padding: 16px; background: #fff; }
</style></head><body><div id="mermaid-host"></div></body></html>`;

// ==================== 渲染页单例 ====================

let renderPage: Promise<Page> | null = null;

async function createRenderPage(): Promise<Page> {
  const browser = await getSharedBrowser();
  const page = await browser.newPage();
  await page.setViewport({
    width: 1920,
    height: 1400,
    deviceScaleFactor: 1,
  });
  await page.setContent(PAGE_HTML, { waitUntil: 'load' });
  await page.addScriptTag({ path: MERMAID_BUNDLE_PATH });
  await page.evaluate((config) => {
    (globalThis as unknown as { mermaid: MermaidApi }).mermaid.initialize(
      config,
    );
  }, MERMAID_CONFIG);
  // 等字体就绪再截图，避免回退字体造成的字宽差异
  await page.evaluate(() => document.fonts.ready);
  return page;
}

async function getRenderPage(): Promise<Page> {
  if (renderPage) {
    const existing = await renderPage.catch(() => null);
    if (existing && !existing.isClosed()) return existing;
    renderPage = null;
  }
  renderPage = createRenderPage();
  return renderPage;
}

async function resetRenderPage(): Promise<void> {
  const pending = renderPage;
  renderPage = null;
  const page = await pending?.catch(() => null);
  await page?.close().catch(() => undefined);
}

// ==================== 渲染 ====================

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`render timeout ${ms}ms`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** 单次渲染（不做缓存），失败返回 null 并回收可能损坏的页面 */
async function renderOnce(code: string): Promise<MermaidPng | null> {
  const page = await getRenderPage();
  const renderId = `mermaid-${crypto.randomBytes(4).toString('hex')}`;
  try {
    const size = await withTimeout(
      page.evaluate(
        async (source: string, id: string) => {
          const api = (globalThis as unknown as { mermaid: MermaidApi })
            .mermaid;
          const host = document.getElementById('mermaid-host');
          if (!host) throw new Error('mermaid host missing');
          host.innerHTML = '';
          const { svg } = await api.render(id, source);
          host.innerHTML = svg;
          const el = host.querySelector('svg');
          if (!el) throw new Error('mermaid svg missing');
          const rect = el.getBoundingClientRect();
          return {
            width: Math.ceil(rect.width),
            height: Math.ceil(rect.height),
          };
        },
        code,
        renderId,
      ),
      RENDER_TIMEOUT_MS,
    );

    const naturalWidth = Math.max(1, size.width);
    const naturalHeight = Math.max(1, size.height);
    // 宽度越大缩放越小：保证 PNG 像素宽不超过上限
    const scale = Math.min(
      MAX_SCALE,
      Math.max(MIN_SCALE, MAX_PNG_WIDTH / naturalWidth),
    );
    await page.setViewport({
      width: Math.max(1200, naturalWidth + 64),
      height: Math.max(800, naturalHeight + 64),
      deviceScaleFactor: scale,
    });

    const element = await page.$('#mermaid-host svg');
    if (!element) throw new Error('mermaid svg detached');
    const shot = await element.screenshot({ type: 'png' });
    return {
      png: Buffer.from(shot),
      width: naturalWidth,
      height: naturalHeight,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn('Mermaid 渲染失败，降级为源码文本', {
      module: 'MermaidRender',
      error: message,
      codeLength: code.length,
    });
    // 超时/页面已关闭时页面状态不可信，回收后下次重建；
    // 语法错误只影响本次图表，页面继续复用
    if (message.includes('timeout') || page.isClosed()) {
      await resetRenderPage();
    }
    return null;
  }
}

// ==================== 缓存 ====================

const memoryCache = new Map<string, MermaidPng>();

function cacheKey(code: string): string {
  return crypto
    .createHash('sha256')
    .update(`${MERMAID_VERSION}|${THEME}|${code}`)
    .digest('hex')
    .slice(0, 32);
}

function rememberInMemory(key: string, value: MermaidPng): void {
  memoryCache.delete(key);
  memoryCache.set(key, value);
  if (memoryCache.size > MEMORY_CACHE_LIMIT) {
    const oldest = memoryCache.keys().next().value;
    if (oldest) memoryCache.delete(oldest);
  }
}

function readDiskCache(key: string): MermaidPng | null {
  try {
    const dir = cacheDir();
    const pngPath = path.join(dir, `${key}.png`);
    const metaPath = path.join(dir, `${key}.json`);
    if (!fs.existsSync(pngPath) || !fs.existsSync(metaPath)) return null;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
      width?: number;
      height?: number;
    };
    if (!meta.width || !meta.height) return null;
    return {
      png: fs.readFileSync(pngPath),
      width: meta.width,
      height: meta.height,
    };
  } catch {
    return null;
  }
}

function writeDiskCache(key: string, value: MermaidPng): void {
  try {
    const dir = cacheDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${key}.png`), value.png);
    fs.writeFileSync(
      path.join(dir, `${key}.json`),
      JSON.stringify({ width: value.width, height: value.height }),
    );
    schedulePrune(dir);
  } catch (err) {
    // 缓存写失败不影响出图（只影响下次是否复用）
    logger.warn('Mermaid 缓存写入失败', {
      module: 'MermaidRender',
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ==================== 缓存清理 ====================

const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
let lastPruneAt = 0;

/**
 * 缓存垃圾回收：每天最多触发一次，异步删除超过 30 天未使用的 PNG。
 * 不阻塞渲染，失败只记日志（缓存目录不可写时不影响主流程）。
 */
function schedulePrune(dir: string): void {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;

  void (async () => {
    try {
      const entries = await fs.promises.readdir(dir);
      let removed = 0;
      for (const name of entries) {
        if (!name.endsWith('.png')) continue;
        const filePath = path.join(dir, name);
        const stat = await fs.promises.stat(filePath).catch(() => null);
        if (!stat || now - stat.mtimeMs < CACHE_TTL_MS) continue;
        await fs.promises.unlink(filePath).catch(() => undefined);
        await fs.promises
          .unlink(filePath.replace(/\.png$/, '.json'))
          .catch(() => undefined);
        removed++;
      }
      if (removed > 0) {
        logger.info('Mermaid 缓存清理完成', {
          module: 'MermaidRender',
          removed,
        });
      }
    } catch (err) {
      logger.debug('Mermaid 缓存清理跳过', {
        module: 'MermaidRender',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}

// ==================== 对外 API ====================

// mermaid.render 依赖内部全局状态，且共享页面不能并发操作 → 串行排队
let renderQueue: Promise<unknown> = Promise.resolve();

/**
 * 渲染单张 mermaid 图（内存/磁盘缓存优先）。
 * @returns PNG 与自然尺寸；失败返回 null（调用方降级为源码文本）
 */
export function renderMermaidToPng(code: string): Promise<MermaidPng | null> {
  const task = renderQueue.then(() => renderWithCache(code));
  renderQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

async function renderWithCache(code: string): Promise<MermaidPng | null> {
  const trimmed = code.trim();
  if (!trimmed) return null;

  const key = cacheKey(trimmed);
  const cached = memoryCache.get(key);
  if (cached) {
    rememberInMemory(key, cached);
    return cached;
  }
  const disk = readDiskCache(key);
  if (disk) {
    rememberInMemory(key, disk);
    return disk;
  }

  const rendered = await renderOnce(trimmed);
  if (rendered) {
    rememberInMemory(key, rendered);
    writeDiskCache(key, rendered);
  }
  return rendered;
}

/** ```mermaid 围栏（含 info string 变体，如 ```mermaid title） */
const MERMAID_FENCE_RE = /```mermaid[^\n]*\n([\s\S]*?)```/g;

/**
 * 把 markdown 里的 mermaid 围栏替换成 PNG 图片语法（data URL）。
 *
 * PDF 管线的 markdown→HTML 转换是同步的，无法在转换途中 await 渲染，
 * 因此在进入转换前先完成异步替换；渲染失败的图表保留原围栏（源码可见）。
 * renderer 参数用于测试注入。
 */
export async function replaceMermaidFencesWithImages(
  markdown: string,
  renderer: (code: string) => Promise<MermaidPng | null> = renderMermaidToPng,
): Promise<string> {
  const matches = [...markdown.matchAll(MERMAID_FENCE_RE)];
  if (matches.length === 0) return markdown;

  const replacements = await Promise.all(
    matches.map(async (match) => {
      const rendered = await renderer(match[1]);
      if (!rendered) return match[0];
      return `![mermaid](data:image/png;base64,${rendered.png.toString('base64')})`;
    }),
  );

  let index = 0;
  return markdown.replace(MERMAID_FENCE_RE, () => replacements[index++]);
}
