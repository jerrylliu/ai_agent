/**
 * Breadcrumb - 磁盘下钻面包屑
 *
 * 层级来自 useDiskScan 的 crumbs 栈（frn 路径），点击任意层跳回该层。
 */

import { ChevronRight, HardDrive } from "lucide-react";

import { cn } from "@/utils/index";
import type { DiskCrumb } from "@/types/disk";

export interface BreadcrumbProps {
  crumbs: DiskCrumb[];
  onJump: (index: number) => void;
}

export function Breadcrumb({ crumbs, onJump }: BreadcrumbProps) {
  if (crumbs.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1 px-1 text-sm">
      <HardDrive className="text-muted-foreground h-4 w-4 shrink-0" />
      {crumbs.map((crumb, i) => (
        <span key={`${crumb.frn}-${i}`} className="flex items-center gap-1">
          {i > 0 && <ChevronRight className="text-muted-foreground h-3.5 w-3.5" />}
          <button
            type="button"
            onClick={() => onJump(i)}
            className={cn(
              "max-w-[180px] truncate rounded px-1.5 py-0.5 hover:bg-muted",
              i === crumbs.length - 1
                ? "text-foreground font-medium"
                : "text-muted-foreground",
            )}
            title={crumb.name}
          >
            {crumb.name}
          </button>
        </span>
      ))}
    </div>
  );
}
