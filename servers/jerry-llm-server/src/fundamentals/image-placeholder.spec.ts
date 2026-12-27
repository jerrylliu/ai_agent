/**
 * image-placeholder.spec.ts
 * 图片占位符还原测试（2026-12-01 编辑器显示 [图片 1] 事故回归）
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  substituteImagePlaceholders,
  createUploadsAssetSaver,
  buildImageAnchorSectionText,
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
    // plan 4.5：imageIndexes 按占位符出现顺序记录配对资产的 sourceIndex
    expect(result.imageIndexes).toEqual([1, 0]);
  });

  it('imageIndexes：配对失败 / 空 buffer 占位记 -1（编辑器不赋 imageIndex）', () => {
    const { saver } = makeFakeSaver();
    const emptyBuf = makeAsset(5, 'images/empty.png');
    emptyBuf.buffer = Buffer.alloc(0);
    const images = [makeAsset(0, 'images/a.png'), emptyBuf];
    const result = substituteImagePlaceholders(
      '[图片 1] [图片 2] [图片 9]',
      images,
      ['images/a.png', 'images/empty.png', 'images/none.png'],
      saver,
    );
    // 第 1 个配对成功（sourceIndex 0）、第 2 个空 buffer（-1）、第 3 个越界（-1）
    expect(result.imageIndexes).toEqual([0, -1, -1]);
  });

  it('imageIndexes：无编号占位符按出现顺序取配对表并记录 sourceIndex', () => {
    const { saver } = makeFakeSaver();
    const images = [
      makeAsset(0, 'b.png'),
      makeAsset(3, 'a.png'),
    ];
    const result = substituteImagePlaceholders(
      '[图片] 然后 [图片]',
      images,
      ['a.png', 'b.png'],
      saver,
    );
    // 第 1 个占位符配 a.png（sourceIndex 3）、第 2 个配 b.png（sourceIndex 0）
    expect(result.imageIndexes).toEqual([3, 0]);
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

describe('buildImageAnchorSectionText（plan 4.5 图片定位锚点）', () => {
  it('取材优先级：section > caption > surroundingText', () => {
    expect(
      buildImageAnchorSectionText({
        section: '3.2 系统设计',
        caption: '图1：架构',
        surroundingText: '上方段落文本',
      }),
    ).toBe('3.2 系统设计');
    expect(
      buildImageAnchorSectionText({
        section: null,
        caption: '图1：架构',
        surroundingText: '上方段落文本',
      }),
    ).toBe('图1：架构');
    expect(
      buildImageAnchorSectionText({
        section: null,
        caption: null,
        surroundingText: '上方段落文本',
      }),
    ).toBe('上方段落文本');
  });

  it('超 100 字截断；空白折叠', () => {
    const long = '很'.repeat(200);
    const result = buildImageAnchorSectionText({
      section: null,
      caption: null,
      surroundingText: `  上方   段落\n\n${long}  `,
    });
    expect(result).toHaveLength(100);
    expect(result.startsWith('上方 段落 很')).toBe(true);
  });

  it('三者皆缺返回空串（引用侧判无文本降级锚点）', () => {
    expect(
      buildImageAnchorSectionText({
        section: null,
        caption: null,
        surroundingText: null,
      }),
    ).toBe('');
  });
});
