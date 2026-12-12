/**
 * mermaid-render.spec.ts
 *
 * 只覆盖不依赖浏览器的 markdown 预处理逻辑：
 *   - mermaid 围栏 → data URL 图片
 *   - 渲染失败保留原围栏（内容不丢）
 *   - 非 mermaid 代码块不受影响
 *   - 多图按出现顺序替换
 *
 * 真实渲染（Chrome + mermaid）由 Docker 内端到端验证，不做单测。
 */

jest.mock('./config', () => ({
  runtimePaths: { uploads: '/tmp/uploads-test' },
}));

jest.mock('./logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('./shared-browser', () => ({
  getSharedBrowser: jest.fn(),
}));

import {
  replaceMermaidFencesWithImages,
  type MermaidPng,
} from './mermaid-render.js';

function fakePng(marker: string): MermaidPng {
  return { png: Buffer.from(marker), width: 100, height: 40 };
}

describe('replaceMermaidFencesWithImages', () => {
  it('把 mermaid 围栏替换为 data URL 图片，保留其余正文', async () => {
    const md = '# 标题\n\n```mermaid\ngraph TB\nA-->B\n```\n\n正文段落';
    const out = await replaceMermaidFencesWithImages(md, async () =>
      fakePng('x'),
    );

    expect(out).toContain('![mermaid](data:image/png;base64,eA==)');
    expect(out).not.toContain('```mermaid');
    expect(out).toContain('正文段落');
  });

  it('兼容带 info string 的围栏（```mermaid title）', async () => {
    const md = '```mermaid 架构图\nA-->B\n```';
    const out = await replaceMermaidFencesWithImages(md, async () =>
      fakePng('x'),
    );

    expect(out.startsWith('![mermaid](data:image/png;base64,')).toBe(true);
  });

  it('渲染失败时保留原围栏，内容不丢', async () => {
    const md = '```mermaid\ngraph TB\nA-->B\n```';
    const out = await replaceMermaidFencesWithImages(md, async () => null);

    expect(out).toBe(md);
  });

  it('非 mermaid 代码块原样保留', async () => {
    const md = '```ts\nconst a = 1;\n```';
    const out = await replaceMermaidFencesWithImages(md, async () =>
      fakePng('x'),
    );

    expect(out).toBe(md);
  });

  it('多张图按出现顺序替换（不串位）', async () => {
    const md = '```mermaid\nA\n```\n\n中间段落\n\n```mermaid\nB\n```';
    const out = await replaceMermaidFencesWithImages(md, async (code) =>
      fakePng(code.trim()),
    );

    const first = out.indexOf(Buffer.from('A').toString('base64'));
    const second = out.indexOf(Buffer.from('B').toString('base64'));
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
    expect(out).toContain('中间段落');
  });
});
