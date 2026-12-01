/**
 * IdentityCard - AI 识别出的软件/游戏身份卡片
 *
 * 展示顺序遵循"先事实、后命名"：
 *   1. 内容类型（来自客户端确定性分类，如视频/软件/游戏）
 *   2. 具体名称（仅有证据时才有）
 *   3. 判定依据（必须能在工具返回中追溯）
 *
 * 内容类型为 media / documents / empty 时，标题一律不展示名称——文件夹名
 * 可能是用户自己起的（"使命召唤ol"里放视频），不能当作识别结论。
 */

import { FileText, FolderOpen, Gamepad2, Layers, Monitor, Video } from "lucide-react";

import { HighlightedText } from "./HighlightedText";
import type { DiskContentType, DiskIdentity } from "@/types/disk";

/** 置信度徽章 */
const CONFIDENCE_STYLE: Record<
  DiskIdentity["confidence"],
  { label: string; className: string }
> = {
  high: {
    label: "高置信",
    className: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  },
  medium: {
    label: "中等置信",
    className: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  },
  low: {
    label: "证据不足",
    className: "bg-zinc-500/10 text-zinc-600 dark:text-zinc-400",
  },
};

/** 内容类型的展示信息 */
const CONTENT_TYPE_META: Record<
  DiskContentType,
  { label: string; icon: typeof Gamepad2 }
> = {
  game: { label: "游戏", icon: Gamepad2 },
  software: { label: "软件", icon: Monitor },
  media: { label: "视频 / 音频 / 图片", icon: Video },
  documents: { label: "文档", icon: FileText },
  mixed: { label: "混合内容", icon: Layers },
  empty: { label: "空目录", icon: FolderOpen },
};

/** 名称仅在"软件/游戏"类内容下有意义 */
function isWritable(type: DiskContentType): boolean {
  return type === "game" || type === "software";
}

export interface IdentityCardProps {
  identity: DiskIdentity;
}

export function IdentityCard({ identity }: IdentityCardProps) {
  const confidence = CONFIDENCE_STYLE[identity.confidence];
  const meta = CONTENT_TYPE_META[identity.contentType];
  const Icon = meta.icon;
  const writable = isWritable(identity.contentType);
  const showTitle = writable && Boolean(identity.title);

  return (
    <div className="space-y-2 rounded-lg border p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-muted-foreground flex items-center gap-1 text-[10px]">
            <Icon className="h-3 w-3" />
            内容类型：{meta.label}
          </div>
          <div
            className="text-foreground mt-0.5 truncate text-sm font-semibold"
            title={showTitle ? (identity.title ?? undefined) : undefined}
          >
            {showTitle
              ? identity.title
              : writable
                ? "未能确认具体名称"
                : "不是软件或游戏目录"}
          </div>
          {identity.publisher && (
            <div className="text-muted-foreground mt-0.5 truncate text-[11px]">
              发行商：{identity.publisher}
            </div>
          )}
        </div>
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${confidence.className}`}
        >
          {confidence.label}
        </span>
      </div>

      {identity.platform && (
        <span className="bg-muted text-foreground inline-flex rounded px-1.5 py-0.5 text-[10px] font-medium">
          {identity.platform}
        </span>
      )}

      {identity.evidence.length > 0 && (
        <div className="bg-muted/50 rounded p-2">
          <div className="text-foreground text-[11px] font-medium">判定依据</div>
          <ul className="mt-1 space-y-0.5">
            {identity.evidence.map((item, index) => (
              <li
                key={index}
                className="text-muted-foreground text-[11px] leading-relaxed break-all"
              >
                · <HighlightedText text={item} />
              </li>
            ))}
          </ul>
        </div>
      )}

      {!writable && (
        <p className="text-muted-foreground text-[11px] leading-relaxed">
          目录里的内容与软件/游戏无关（以{meta.label}为主）。文件夹名由用户命名，
          可能是素材来源或用途备注，不代表目录里装的是什么。
        </p>
      )}

      {writable && !identity.title && (
        <p className="text-muted-foreground text-[11px] leading-relaxed">
          没有找到可追溯的版本资源或平台特征，因此不给具体名称。
        </p>
      )}

      <p className="text-muted-foreground/70 text-[10px]">
        ⚠️ 结论基于目录内实际内容构成与版本资源，仅供参考
      </p>
    </div>
  );
}
