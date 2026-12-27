/**
 * ImageNode - 编辑器图片块节点（自定义，零新依赖）
 *
 * 为什么不装 @tiptap/extension-image：项目规范要求新依赖必须显式征得同意，
 * 而 StarterKit 不含图片节点——文档导入链路（服务端 markdown-to-tiptap）产出的
 * { type: 'image', attrs: { src, alt, title } } 会被编辑器当未知节点丢弃，
 * 用户看到"图片不能显示"。本扩展按官方 extension-image 的标准 schema 实现
 * （块级 atom 节点、parseHTML 匹配 img[src]），与 CalloutExtension 同模式，
 * 仅从 @tiptap/react 导入（其 re-export @tiptap/core 全部所需符号）。
 */

import { Node, mergeAttributes } from '@tiptap/react';

export interface ImageNodeOptions {
  /** 保留扩展级配置位（当前无必配项） */
  allowBase64?: boolean;
}

export const ImageNode = Node.create<ImageNodeOptions>({
  name: 'image',
  // 块级节点：文档导入的图片独占一行；atom 不可内部编辑（图片无可编辑文本）
  group: 'block',
  atom: true,
  draggable: true,

  addOptions() {
    return { allowBase64: false };
  },

  addAttributes() {
    return {
      src: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('src'),
      },
      alt: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('alt'),
      },
      title: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('title'),
      },
      /**
       * 图片在文档内的序号（plan 4.5 图片引用定位，0 基）：服务端导入链路
       * （html-to-tiptap 的 data-asset-index / markdown-to-tiptap 的占位符
       * 配对表）写入，与图片描述块 image_source_index 元数据同源。引用定位
       * 优先按本属性精确查找图片节点；缺失（旧文档/手动插图）时降级按
       * anchorSectionText 文本定位。手动插图无此属性 → null（不参与查找）。
       */
      imageIndex: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const raw = element.getAttribute('data-image-index');
          if (raw === null) return null;
          const idx = Number.parseInt(raw, 10);
          return Number.isInteger(idx) && idx >= 0 ? idx : null;
        },
      },
    };
  },

  parseHTML() {
    // allowBase64=false 时过滤 data: URL（防止超大 base64 图进文档）
    return [
      {
        tag: 'img[src]',
        getAttrs: (element: string | HTMLElement) => {
          const el =
            typeof element === 'string' ? null : (element as HTMLElement);
          const src = el?.getAttribute('src') ?? '';
          if (!this.options.allowBase64 && src.startsWith('data:')) {
            return false;
          }
          return {};
        },
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    // max-width 由 CSS 类控制（.editor-image，见 new.css），避免超宽图片撑破编辑区；
    // data-image-index 落 DOM（imageIndex 有值时），供引用定位调试与 DOM 查询
    const attrs: Record<string, unknown> = { ...HTMLAttributes };
    if (typeof attrs.imageIndex === 'number') {
      attrs['data-image-index'] = attrs.imageIndex;
    } else {
      delete attrs.imageIndex;
    }
    return [
      'img',
      mergeAttributes(attrs, {
        class: 'editor-image',
        draggable: 'false',
      }),
    ];
  },
});
