/**
 * AnchorHighlight - 引用锚点高亮 Tiptap 扩展
 *
 * 功能：
 *   - 给文档中指定区间的块级节点套上高亮样式（引用定位命中后的视觉反馈）
 *   - 到点自动清除，无需调用方管理定时器
 *
 * 为什么必须用 Decoration 而不是直接 classList.add：
 *   ProseMirror 接管编辑器 DOM，任何"从外部偷偷加到节点上的 class"都会被
 *   它的 DOMObserver 在下一次重绘时回滚掉（表现为：滚动定位成功，但高亮看不见）。
 *   Decoration 是 ProseMirror 官方提供的 DOM 修饰通道，由它自己写入 className，
 *   因此每次重绘都会重新应用，不会被抹掉。
 *
 * 实现方式与 GhostSuggestion 保持一致：Tiptap Extension 包装 ProseMirror Plugin，
 * 对外暴露普通函数（不走 addCommands，规避命令类型声明的复杂度）。
 */

import { Extension } from '@tiptap/react';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';

/** 高亮样式类名，样式定义见 src/new.css 的 .citation-anchor-highlight */
export const ANCHOR_HIGHLIGHT_CLASS = 'citation-anchor-highlight';

/** Plugin 专用的 state key */
const anchorPluginKey = new PluginKey<AnchorRange[] | null>('anchorHighlight');

/** 被高亮的单个文档区间（闭开区间，与 ProseMirror 位置语义一致） */
interface AnchorRange {
  from: number;
  to: number;
  /**
   * 是否行内字符级高亮（引用契约升级后句子级定位的形态）：
   * - true  → Decoration.inline，可精确覆盖段落内的若干字符（已验证片段）；
   * - false/缺省 → Decoration.node，from/to 必须是完整块节点边界（chunk 范围高亮）。
   */
  inline?: boolean;
}

/**
 * 每个编辑器实例独立的自动清除 timer。
 * 用 WeakMap 避免 Tauri 多窗口下的模块级变量共享问题（同 GhostSuggestion）。
 */
const timerMap = new WeakMap<EditorView, ReturnType<typeof setTimeout> | null>();

/** 清除该 view 上待执行的自动清除 timer（不清除高亮本身） */
function clearTimer(view: EditorView): void {
  const timer = timerMap.get(view);
  if (timer) {
    clearTimeout(timer);
    timerMap.set(view, null);
  }
}

/**
 * 高亮文档中一个或多个 [from, to) 块级节点区间，durationMs 后自动清除。
 *
 * 多区间（chunk 级范围定位）：引用 chunk 常横跨标题 + 段落 + 表格等多个块，
 * 一次传入全部命中块的区间，整体闪烁高亮（用户白框期望的完整范围）。
 *
 * @param view 编辑器 view 实例
 * @param ranges 单个 {from,to} 或区间数组；块级区间必须是精确的块节点边界，
 *               行内区间（inline: true）为任意字符区间
 * @param durationMs 高亮持续时长，应与 new.css 中动画总时长一致
 * @returns 是否成功打上高亮；false 表示全部区间非法（越界或为空）
 */
export function highlightAnchor(
  view: EditorView,
  ranges: AnchorRange | AnchorRange[],
  durationMs: number,
): boolean {
  const list = Array.isArray(ranges) ? ranges : [ranges];
  // 边界校验：Decoration.node 对越界/空区间会抛 RangeError，
  // 逐条过滤非法区间（部分非法不影响其余区间高亮），全部非法才放弃
  const docSize = view.state.doc.content.size;
  const valid = list.filter(
    (r) =>
      Number.isInteger(r.from) &&
      Number.isInteger(r.to) &&
      r.from >= 0 &&
      r.to <= docSize &&
      r.from < r.to,
  );
  if (valid.length === 0) return false;

  clearTimer(view);
  view.dispatch(view.state.tr.setMeta(anchorPluginKey, valid));
  const timer = setTimeout(() => {
    timerMap.set(view, null);
    clearAnchorHighlight(view);
  }, durationMs);
  timerMap.set(view, timer);
  return true;
}

/** 立即清除当前高亮（编辑器销毁时由 plugin 的 destroy 钩子调用） */
export function clearAnchorHighlight(view: EditorView): void {
  clearTimer(view);
  if (!anchorPluginKey.getState(view.state)) return;
  view.dispatch(view.state.tr.setMeta(anchorPluginKey, null));
}

export interface AnchorHighlightOptions {
  /** 高亮默认持续时长（毫秒），调用 highlightAnchor 时可覆盖 */
  durationMs: number;
}

export const AnchorHighlight = Extension.create<AnchorHighlightOptions>({
  name: 'anchorHighlight',

  addOptions() {
    return {
      // 与 new.css 中 .citation-anchor-highlight 的动画总时长一致（1s × 5 次）
      durationMs: 5000,
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin<AnchorRange[] | null>({
        key: anchorPluginKey,
        state: {
          init: () => null,
          apply(tr, oldRanges) {
            const meta = tr.getMeta(anchorPluginKey);
            if (meta !== undefined) return (meta ?? null) as AnchorRange[] | null;
            // 文档变化时把各区间映射到新位置，保证用户继续编辑时高亮跟着内容走；
            // 映射后区间坍缩（如整篇被 setContent 替换）则丢弃该条，全部坍缩自动清除
            if (!oldRanges || !tr.docChanged) return oldRanges;
            const mapped = oldRanges
              .map((r) => ({
                ...r,
                from: tr.mapping.map(r.from, 1),
                to: tr.mapping.map(r.to, -1),
              }))
              .filter((r) => r.from < r.to);
            return mapped.length > 0 ? mapped : null;
          },
        },
        props: {
          decorations(state) {
            const ranges = anchorPluginKey.getState(state);
            if (!ranges || ranges.length === 0) return DecorationSet.empty;
            // 块级区间用 node decoration（Decoration.node 要求 from/to 精确等于
            // 单个节点边界，跨多块必须拆成多条，chunk 级范围定位的核心）；
            // 行内区间用 inline decoration（已验证片段的字符级精确高亮）
            return DecorationSet.create(
              state.doc,
              ranges.map((r) =>
                r.inline
                  ? Decoration.inline(r.from, r.to, {
                      class: ANCHOR_HIGHLIGHT_CLASS,
                    })
                  : Decoration.node(r.from, r.to, {
                      class: ANCHOR_HIGHLIGHT_CLASS,
                    }),
              ),
            );
          },
        },
        view(editorView: EditorView) {
          return {
            destroy() {
              clearTimer(editorView);
            },
          };
        },
      }),
    ];
  },
});
