/**
 * DiskChatPanel - 节点对话面板（当前目录 / 选中节点共用）
 *
 * 展示：身份卡 → 降级提示 → 工具进度 → 对话消息 → 输入框。
 * 状态与流式编排全部在 useDiskChat，本组件只负责渲染与输入。
 */

import { useEffect, useRef, useState } from "react";
import { Loader2, Send, Sparkles } from "lucide-react";

import { Button } from "@/components/ui/button";
import { HighlightedText } from "./HighlightedText";
import { IdentityCard } from "./IdentityCard";
import { ToolActivity } from "./ToolActivity";
import { useDiskChat, type UseDiskChatResult } from "@/hooks/useDiskChat";
import type { DiskChatContext } from "@/types/disk";

export interface DiskChatPanelProps {
  chat: UseDiskChatResult;
  /** 面板标题（如 "AI 识别此目录"） */
  title: string;
  placeholder: string;
}

export function DiskChatPanel({ chat, title, placeholder }: DiskChatPanelProps) {
  const [question, setQuestion] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);

  // 新消息/新步骤出现后滚到底部
  useEffect(() => {
    if (chat.messages.length === 0 && chat.steps.length === 0) return;
    requestAnimationFrame(() => {
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
    });
  }, [chat.messages.length, chat.steps.length]);

  const submit = () => {
    const q = question.trim();
    if (!q || chat.loading) return;
    setQuestion("");
    void chat.send(q);
  };

  const waitingForAnswer =
    chat.loading && chat.messages[chat.messages.length - 1]?.role === "user";

  return (
    <div className="space-y-2">
      <div className="text-muted-foreground flex items-center gap-1 text-xs font-medium">
        <Sparkles className="h-3.5 w-3.5" />
        {title}
      </div>

      {chat.identity && <IdentityCard identity={chat.identity} />}

      {chat.notice && (
        <p className="rounded bg-amber-500/10 px-2 py-1 text-[11px] leading-relaxed text-amber-700 dark:text-amber-400">
          {chat.notice}
        </p>
      )}

      <ToolActivity steps={chat.steps} />

      {chat.messages.length > 0 && (
        <div ref={scrollRef} className="max-h-64 space-y-2 overflow-y-auto">
          {chat.messages.map((m) => (
            <div
              key={m.id}
              className={
                m.role === "user"
                  ? "bg-primary/10 ml-6 rounded-lg p-2 text-xs"
                  : "bg-muted/50 mr-2 rounded-lg p-2 text-xs"
              }
            >
              <div className="text-muted-foreground mb-0.5 text-[10px]">
                {m.role === "user" ? "我" : "AI"}
              </div>
              <p className="text-foreground leading-relaxed whitespace-pre-wrap">
                {m.role === "user" ? m.content : <HighlightedText text={m.content} />}
              </p>
            </div>
          ))}
          {waitingForAnswer && (
            <div className="text-muted-foreground flex items-center gap-1 text-[11px]">
              <Loader2 className="h-3 w-3 animate-spin" />
              AI 分析中…
            </div>
          )}
        </div>
      )}

      {chat.error && <p className="text-xs text-red-500">{chat.error}</p>}

      <div className="flex gap-1.5">
        <input
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              submit();
            }
          }}
          maxLength={1000}
          placeholder={placeholder}
          className="bg-background focus:ring-primary h-8 min-w-0 flex-1 rounded-md border px-2 text-xs outline-none focus:ring-1"
        />
        <Button
          size="sm"
          variant="outline"
          onClick={submit}
          disabled={chat.loading || !question.trim()}
        >
          {chat.loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Send className="h-3.5 w-3.5" />
          )}
        </Button>
      </div>
      <p className="text-muted-foreground/70 text-[10px]">
        AI 只读分析：只读取文件名与可执行文件的版本资源，不会修改或删除任何文件
      </p>
    </div>
  );
}

export interface NodeChatPanelProps {
  context: DiskChatContext | null;
  title: string;
  placeholder: string;
}

/**
 * 单节点对话入口：内部持有 useDiskChat。
 *
 * 父组件必须传 key（含 frn），frn 变化时组件重建：
 * 旧对话自动清空、在途 SSE 在卸载时中断——不同节点之间不会串话。
 */
export function NodeChatPanel({ context, title, placeholder }: NodeChatPanelProps) {
  const chat = useDiskChat(context);
  return <DiskChatPanel chat={chat} title={title} placeholder={placeholder} />;
}
