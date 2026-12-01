/**
 * 关键字高亮组件
 *
 * 用法：把 AI 返回的长段解释/建议包一层即可，关键字自动着色。
 * 仅做展示层着色，原文一个字都不会改。
 */

import { useMemo } from "react";

import { highlightParts, type HighlightKind } from "./highlight";

/** 各类型片段的配色（亮/暗双主题） */
const KIND_STYLES: Record<HighlightKind, string> = {
  text: "",
  path: "rounded bg-sky-500/10 px-0.5 font-mono text-[0.95em] text-sky-700 dark:text-sky-300",
  file: "rounded bg-blue-500/10 px-0.5 font-mono text-[0.95em] text-blue-700 dark:text-blue-300",
  size: "font-semibold tabular-nums text-violet-700 dark:text-violet-300",
  danger:
    "rounded bg-red-500/10 px-0.5 font-semibold text-red-600 dark:text-red-400",
  safe: "rounded bg-emerald-500/10 px-0.5 font-semibold text-emerald-600 dark:text-emerald-400",
  clean:
    "rounded bg-amber-500/10 px-0.5 font-semibold text-amber-600 dark:text-amber-400",
  bracket: "rounded bg-muted px-0.5 font-medium text-foreground",
};

interface HighlightedTextProps {
  text: string;
  className?: string;
}

/**
 * 关键字高亮文本
 *
 * @param text 原始文本（可为多行，外层建议配 whitespace-pre-wrap）
 * @param className 外层样式
 */
export function HighlightedText({ text, className }: HighlightedTextProps) {
  const parts = useMemo(() => highlightParts(text), [text]);

  return (
    <span className={className}>
      {parts.map((part, index) =>
        part.kind === "text" ? (
          <span key={index}>{part.text}</span>
        ) : (
          <span key={index} className={KIND_STYLES[part.kind]}>
            {part.text}
          </span>
        ),
      )}
    </span>
  );
}
