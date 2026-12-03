/**
 * TocPanel - 文档目录导航面板
 *
 * 功能对齐（2026-12-01）：生成侧 Word/Word 导出有静态目录（书签跳转），
 * 编辑器侧此前没有对应能力——本面板补齐"编辑时导航"：
 * - 从编辑器 JSON 提取 h1~h4 标题树（与转换器层级约定一致）；
 * - 点击条目滚动定位到对应标题（ProseMirror DOM：data-level 属性查询）；
 * - 订阅 update 事件实时刷新（标题增删/改文本即时同步）。
 *
 * 定位实现说明：Tiptap heading 节点渲染为带 data-level 的 <h1~h4> DOM，
 * 按出现顺序与 JSON 树一一对应，用 index 定位比 id 注入更稳（不用改
 * heading 节点 schema，避免与 StarterKit 冲突）。
 */

import { useCallback, useEffect, useState } from 'react';
import type { Editor, JSONContent } from '@tiptap/react';
import { ListTree, Heading1, Heading2, Heading3, Heading4 } from 'lucide-react';

interface TocPanelProps {
  /** 编辑器实例（DocumentEditorPage onReady 传入） */
  editor: Editor | null;
}

/** 目录条目：层级 + 文本 + 在标题序列中的序号（定位键） */
interface TocEntry {
  level: number;
  text: string;
  index: number;
}

/** 从编辑器 JSON 顶层收集 h1~h4 标题（纯函数，顺序即文档顺序） */
function collectHeadings(doc: JSONContent | undefined): TocEntry[] {
  const entries: TocEntry[] = [];
  for (const node of doc?.content ?? []) {
    if (node.type !== 'heading') continue;
    const level = Number(node.attrs?.level ?? 0);
    if (level < 1 || level > 4) continue;
    const text = (node.content ?? [])
      .map((c) => c.text ?? '')
      .join('')
      .trim();
    entries.push({
      level,
      text: text || '（无标题文本）',
      index: entries.length,
    });
  }
  return entries;
}

export function TocPanel({ editor }: TocPanelProps) {
  const [entries, setEntries] = useState<TocEntry[]>([]);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  // 订阅编辑器更新：标题列表实时刷新
  useEffect(() => {
    if (!editor) {
      setEntries([]);
      return;
    }
    const update = () => setEntries(collectHeadings(editor.getJSON()));
    update();
    editor.on('update', update);
    editor.on('create', update);
    return () => {
      editor.off('update', update);
      editor.off('create', update);
    };
  }, [editor]);

  /** 点击条目：按序号找到第 index 个 heading DOM 并滚动定位 */
  const scrollToHeading = useCallback(
    (index: number) => {
      if (!editor) return;
      // ProseMirror 渲染域：heading 元素带 data-level。必须用 :scope > 只取
      // **顶层直接子元素**——collectHeadings 也只读 JSON 顶层，否则引用块/
      // 表格单元格里的嵌套标题会插入序列导致错位（点到错误章节）
      const dom = editor.view.dom as HTMLElement;
      const headings = dom.querySelectorAll<HTMLElement>(
        ':scope > h1[data-level], :scope > h2[data-level], :scope > h3[data-level], :scope > h4[data-level]',
      );
      const target = headings[index];
      if (!target) return;
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setActiveIndex(index);
    },
    [editor],
  );

  if (entries.length === 0) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-2 text-muted-foreground px-4 text-center">
        <ListTree className="h-8 w-8 opacity-40" />
        <p className="text-sm">文档中没有标题</p>
        <p className="text-xs opacity-70">
          用 H1~H4 标题组织章节后，这里会生成可点击跳转的目录
        </p>
      </div>
    );
  }

  const levelIcon = (level: number) => {
    const cls = 'h-3.5 w-3.5 shrink-0';
    if (level === 1) return <Heading1 className={cls} />;
    if (level === 2) return <Heading2 className={cls} />;
    if (level === 3) return <Heading3 className={cls} />;
    return <Heading4 className={cls} />;
  };

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="px-3 py-2 border-b border-border text-xs text-muted-foreground flex items-center gap-1.5">
        <ListTree className="h-3.5 w-3.5" />
        目录（{entries.length} 个标题，点击跳转）
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto py-1">
        {entries.map((entry) => (
          <button
            key={entry.index}
            onClick={() => scrollToHeading(entry.index)}
            className={`w-full text-left px-3 py-1.5 text-sm flex items-center gap-1.5 hover:bg-accent hover:text-accent-foreground transition-colors ${
              activeIndex === entry.index
                ? 'bg-accent text-accent-foreground'
                : 'text-foreground'
            }`}
            style={{ paddingLeft: `${12 + (entry.level - 1) * 16}px` }}
            title={entry.text}
          >
            {levelIcon(entry.level)}
            <span className="truncate">{entry.text}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
