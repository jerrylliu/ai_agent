/**
 * image-placeholder.spec.ts
 * 图片占位符还原测试（2026-12-01 编辑器显示 [图片 1] 事故回归）
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  substituteImagePlaceholders,
  createUploadsAssetSaver,
} from './image-placeholder';
import type { ImageAsset } from './image-extractor';

function makeAsset(
  sourceIndex: number,
  originalPath: string,
  caption: string | null = null,
): ImageAsset {
  return {
    buffer: Buffer.from(`fake-${sourceIndex}`),
    sourceIndex,
    caption,
    page: null,
    section: null,
    surroundingText: '',
    originalPath,
    sourceType: 'embedded' as const,
  };
}

/** 记录落盘调用的假 saver：返回 markdown 可直接断言 URL */
function makeFakeSaver() {
  const calls: Array<{ buffer: Buffer; ext: string; seq: number }> = [];
  const saver = (buffer: Buffer, ext: string, seq: number) => {
    calls.push({ buffer, ext, seq });
    return `http://test/files/img_${calls.length}.${ext}`;
  };
  return { calls, saver };
}

describe('substituteImagePlaceholders', () => {
  it('Word 路径：无编号 [图片] 按顺序配对还原', () => {
    const { calls, saver } = makeFakeSaver();
    const images = [
      makeAsset(0, 'word_img_0.png', '架构图'),
      makeAsset(1, 'word_img_1.jpg'),
    ];
    const result = substituteImagePlaceholders(
      '开头 [图片] 中间 [图片] 结尾',
      images,
      ['word_img_0.png', 'word_img_1.jpg'],
      saver,
    );
    expect(result.replacedCount).toBe(2);
    expect(result.placeholderCount).toBe(2);
    expect(result.markdown).toBe(
      '开头 ![架构图](http://test/files/img_1.png) 中间 ![](http://test/files/img_2.jpg) 结尾',
    );
    expect(calls[0].ext).toBe('png');
    expect(calls[1].ext).toBe('jpg');
  });

  it('PDF MinerU 路径：[图片 N] 按 refPaths 精确配对（防数组顺序错位）', () => {
    const { saver } = makeFakeSaver();
    // images 数组顺序与文中出现顺序相反（API 返回顺序）——位置索引会错图
    const images = [
      makeAsset(0, 'images/second.jpg', '第二张'),
      makeAsset(1, 'images/first.png', '第一张'),
    ];
    const refPaths = ['images/first.png', 'images/second.jpg'];
    const result = substituteImagePlaceholders(
      '[图片 1] 和 [图片 2]',
      images,
      refPaths,
      saver,
    );
    expect(result.markdown).toBe(
      '![第一张](http://test/files/img_1.png) 和 ![第二张](http://test/files/img_2.jpg)',
    );
  });

  it('配对失败（编号越界/path 不匹配）时占位符原样保留，不显示错图', () => {
    const { calls, saver } = makeFakeSaver();
    const images = [makeAsset(0, 'images/a.png')];
    const result = substituteImagePlaceholders(
      '[图片 1] [图片 3] [图片 2]',
      images,
      ['images/a.png', 'images/missing.png', 'images/other.png'],
      saver,
    );
    // [图片 3] 配对表越界、[图片 2] path 不在 images 中 → 均保留
    expect(result.markdown).toBe(
      '![](http://test/files/img_1.png) [图片 3] [图片 2]',
    );
    expect(result.replacedCount).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it('imageRefPaths 缺失时按 images 顺序兜底（启发式）', () => {
    const { saver } = makeFakeSaver();
    const images = [makeAsset(0, 'images/x.png'), makeAsset(1, 'images/y.png')];
    const result = substituteImagePlaceholders(
      '[图片 1] 与 [图片 2]',
      images,
      undefined,
      saver,
    );
    expect(result.replacedCount).toBe(2);
    expect(result.markdown).toContain('img_1.png');
    expect(result.markdown).toContain('img_2.png');
  });

  it('caption 含方括号时从 alt 中剔除（防 markdown 语法破坏）', () => {
    const { saver } = makeFakeSaver();
    const images = [makeAsset(0, 'a.png', '图[1]：架构')];
    const result = substituteImagePlaceholders(
      '[图片]',
      images,
      ['a.png'],
      saver,
    );
    expect(result.markdown).toBe('![图1：架构](http://test/files/img_1.png)');
  });

  it('空 buffer 不替换，占位符保留', () => {
    const { calls, saver } = makeFakeSaver();
    const asset = makeAsset(0, 'a.png');
    asset.buffer = Buffer.alloc(0);
    const result = substituteImagePlaceholders(
      '[图片]',
      [asset],
      ['a.png'],
      saver,
    );
    expect(result.markdown).toBe('[图片]');
    expect(result.replacedCount).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('无占位符的文本原样返回（零落盘）', () => {
    const { calls, saver } = makeFakeSaver();
    const result = substituteImagePlaceholders(
      '普通文本 [不是图片] (图片)',
      [makeAsset(0, 'a.png')],
      ['a.png'],
      saver,
    );
    expect(result.markdown).toBe('普通文本 [不是图片] (图片)');
    expect(result.replacedCount).toBe(0);
    expect(result.placeholderCount).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('非法扩展名回退 png（白名单外不进文件名）', () => {
    const { calls, saver } = makeFakeSaver();
    const result = substituteImagePlaceholders(
      '[图片]',
      [makeAsset(0, 'images/evil.db')],
      ['images/evil.db'],
      saver,
    );
    expect(result.replacedCount).toBe(1);
    expect(calls[0].ext).toBe('png');
    expect(result.markdown).toContain('img_1.png');
  });
});

describe('createUploadsAssetSaver', () => {
  it('写入文件并返回 /files/ URL；同批多图文件名不碰撞', () => {
    const os = require('os');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'img-ph-'));
    const saver = createUploadsAssetSaver(tmpDir, 'http://localhost:3000');
    const buf = Buffer.from('hello');
    const url1 = saver(buf, 'png', 1);
    const url2 = saver(buf, 'png', 2);
    expect(url1).toMatch(
      /^http:\/\/localhost:3000\/files\/doc_img_\d+_1_[a-z0-9]+\.png$/,
    );
    expect(url1).not.toBe(url2);
    const filename1 = url1.split('/files/')[1];
    expect(fs.readFileSync(path.join(tmpDir, filename1))).toEqual(buf);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
