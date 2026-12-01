/**
 * TreemapView - 磁盘空间矩形树图
 *
 * 设计要点：
 * - ECharts treemap 渲染当前层的直接子项，面积 ∝ 聚合大小
 * - 目录点击 = 下钻（由 useDiskScan 的 frn 栈驱动重新渲染），文件点击 = 选中看详情
 * - 不用 ECharts 内置 breadcrumb/drilldown——统一由 Rust 索引按层拉取，保持数据源单一
 * - 权限不足的目录（accessError）用红虚线边框标注
 */

import { useEffect, useMemo, useRef, useState } from "react";
import ReactECharts from "echarts-for-react";
import type { EChartsOption } from "echarts";
import type { ECharts } from "echarts/core";

import { formatBytes } from "./format";
import type { DiskNode } from "@/types/disk";

export interface TreemapViewProps {
  nodes: DiskNode[];
  /** 目录点击（下钻） */
  onDrill: (node: DiskNode) => void;
  /** 节点点击（选中查看详情，文件与目录均可） */
  onSelect: (node: DiskNode) => void;
}

/** 节点色板：目录冷色、文件暖色，视觉区分层级 */
const DIR_COLORS = ["#3b82f6", "#6366f1", "#0ea5e9", "#64748b", "#4f46e5", "#2563eb"];
const FILE_COLORS = ["#f59e0b", "#d97706", "#ea580c", "#ca8a04", "#f97316", "#b45309"];

/** 零字节/不可读项灰色：亮暗两套（避免与"有占用"混淆） */
const ZERO_COLOR = { light: "#94a3b8", dark: "#64748b" } as const;
/** 分隔线颜色：白色描边在浅色背景几乎不可见，按主题切换 */
const BORDER_COLOR = { light: "rgba(15,23,42,0.35)", dark: "rgba(255,255,255,0.4)" } as const;

/**
 * 跟随 html.dark 类的开关。
 * 主题切换只改 documentElement 的 class（useTheme），不产生 React 状态，
 * 所以必须自己 MutationObserver 观察，否则色板停留在切换前的主题。
 */
function useDarkClass(): boolean {
  const [dark, setDark] = useState(
    () =>
      typeof document !== "undefined" &&
      document.documentElement.classList.contains("dark"),
  );
  useEffect(() => {
    const el = document.documentElement;
    const observer = new MutationObserver(() => {
      setDark(el.classList.contains("dark"));
    });
    observer.observe(el, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

interface TreemapDatum {
  name: string;
  value: number;
  itemStyle: {
    color: string;
    borderColor: string;
    borderWidth: number;
    borderType: "solid" | "dashed";
  };
  node: DiskNode;
}

export function TreemapView({ nodes, onDrill, onSelect }: TreemapViewProps) {
  const chartRef = useRef<ReactECharts>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const isDark = useDarkClass();
  /** 是否显示全部小块（默认全显：每一项都占用一个矩形，哪怕极小或 0 字节） */
  const [showAll, setShowAll] = useState(true);

  // 容器高度会随 ScanControl（扫描中→完成时多出统计行）与窗口布局变化，
  // 这类变化不会触发 window.resize，ECharts 会保持旧 canvas 高度导致底部被裁。
  // 用 ResizeObserver 让图表始终跟随容器尺寸。
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      try {
        chartRef.current?.getEchartsInstance().resize();
      } catch {
        // 图表尚未初始化或已销毁，忽略
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // 0 字节项（无权限系统目录 / junction / 空目录）默认不画，开启"显示全部"后按最小块显示
  const zeroCount = useMemo(() => nodes.filter((n) => n.size <= 0).length, [nodes]);

  const data = useMemo<TreemapDatum[]>(() => {
    const visible = nodes.filter((n) => n.size > 0 || showAll);
    const total = nodes.reduce((s, n) => s + Math.max(n.size, 0), 0);
    // 最小块权重：再小的项（包括 0 字节）也保证占到可见面积，
    // 否则 ECharts 会把极小矩形直接丢弃，造成"47 项只画了 12 个"的错觉。
    // 但项数很多时必须收敛：System32 这类几千个子项的目录，若每项都按 0.15%
    // 保底，虚拟权重总和会远超真实总量，把大块也压成一样大小。
    // 上限取总面积的 25%，保证"全部可见"的同时面积比例仍然可信。
    const rawMinWeight = Math.max(total * 0.0015, 1);
    const minWeight =
      visible.length > 0
        ? Math.min(rawMinWeight, Math.max(1, (total * 0.25) / visible.length))
        : 1;
    return visible.map((n, i) => ({
      name: n.name,
      value: n.size > 0 ? Math.max(n.size, minWeight) : minWeight,
      itemStyle: {
        // 0 字节/不可读项用灰色，避免与"有占用"混淆（亮暗两套）
        color:
          n.size > 0
            ? n.isDir
              ? DIR_COLORS[i % DIR_COLORS.length]
              : FILE_COLORS[i % FILE_COLORS.length]
            : ZERO_COLOR[isDark ? "dark" : "light"],
        borderColor: n.accessError
          ? "#ef4444"
          : BORDER_COLOR[isDark ? "dark" : "light"],
        borderWidth: n.accessError ? 2 : 1,
        borderType: n.accessError ? ("dashed" as const) : ("solid" as const),
      },
      node: n,
    }));
  }, [nodes, showAll]);

  const option = useMemo<EChartsOption>(
    () => ({
      tooltip: {
        formatter: (params: unknown) => {
          const p = params as { data?: TreemapDatum };
          const d = p.data;
          if (!d?.node) return "";
          // tooltip 走 ECharts 的 HTML 渲染：文件名来自磁盘（NTFS 经 \\?\ 前
          // 缀的原生路径可含 <> 等 HTML 字符），必须转义防注入
          const safeName = d.name
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
          return `${safeName}<br/>${formatBytes(d.node.size)}${d.node.size <= 0 ? "<br/>无占用或无法读取" : ""}${d.node.accessError ? "<br/>⚠ 无法完全读取" : ""}`;
        },
      },
      series: [
        {
          type: "treemap",
          data,
          // 只渲染一层：下钻由外部重新拉数据，避免 ECharts 内部树与 Rust 索引双源
          leafDepth: 1,
          // 全显模式不再折叠任何非零项；默认按像素面积折叠过小项
          visibleMin: showAll ? 0 : 80,
          // 支持滚轮缩放 / 拖拽平移：小块看不清时可放大查看（点击下钻仍然有效）
          roam: true,
          breadcrumb: { show: false },
          nodeClick: false,
          // 只用四边留白定位。不能同时设置 width/height 100%：布局区会从
          // left/top 偏移却仍按 100% 尺寸铺开，整体右下溢出容器后被裁切
          // （底部一行小块的底边就是这么被切掉的）
          top: 4,
          bottom: 4,
          left: 4,
          right: 4,
          itemStyle: { gapWidth: 2 },
          label: {
            show: true,
            overflow: "truncate",
            formatter: (params: unknown) => {
              const p = params as { data?: TreemapDatum };
              const d = p.data;
              if (!d?.node) return "";
              // 小块只显示名字，大块显示名字 + 大小
              return d.node.size > 1024 * 1024
                ? `${d.name}\n${formatBytes(d.node.size)}`
                : d.name;
            },
          },
        },
      ],
    }),
    [data, showAll, isDark],
  );

  return (
    <div ref={containerRef} className="relative h-full w-full">
      <ReactECharts
        ref={chartRef}
        option={option}
        notMerge
        // 例外：echarts-for-react 不传 style 时会给容器内联默认 height: 300px
        //（见其 core.js 渲染层），Tailwind 类无法覆盖内联样式——必须用 style
        // 覆盖回 100%，否则图表被钉死在 300px 高、下方留出大片空白。
        style={{ height: "100%", width: "100%" }}
        onEvents={{
          click: (params: unknown) => {
            const p = params as { data?: TreemapDatum };
            const node = p.data?.node;
            if (!node) return;
            // 目录：只下钻（选中态只留给当前层的文件）；文件：选中看详情。
            // 目录自身的解释走"下钻后解释当前目录"，避免选中层与视图层错配
            if (node.isDir) {
              onDrill(node);
            } else {
              onSelect(node);
            }
          },
        }}
      />
      {/* 角标兼开关：说明当前层总项数与折叠规则，可切换是否显示全部小块 */}
      <button
        type="button"
        onClick={() => setShowAll((v) => !v)}
        className="absolute right-2 top-1 z-10 rounded bg-background/75 px-1.5 py-0.5 text-[10px] text-muted-foreground backdrop-blur-sm transition-colors hover:text-foreground"
      >
        共 {nodes.length} 项{zeroCount > 0 ? `（其中 ${zeroCount} 项 0 字节）` : ""} ·{" "}
        {showAll ? "已显示全部（点击收起）" : "点击显示全部小块"}
      </button>
    </div>
  );
}

/** 供父组件重置 echarts 实例（未来需要导出图片等） */
export type { ECharts };
