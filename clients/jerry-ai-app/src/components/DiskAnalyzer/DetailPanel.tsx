/**
 * DetailPanel - 节点详情 + AI 解释 + 节点对话面板
 *
 * 视图：
 * - 当前目录视图（selected=null）：解释当前目录 + 整盘报告 + 目录对话
 * - 文件详情视图（点击文件）：单块解释 + 节点对话
 *
 * 目录在 Treemap 里单击即下钻，所以目录解释统一走"当前目录视图"——
 * 这样传给 AI 的 childNames 一定是该目录自己的子项，不会错配成兄弟节点。
 * 对话面板按节点 frn 独立挂载（每个子目录都有自己的对话上下文）。
 * API 调用集中在 useDiskInsight / useDiskChat（含竞态丢弃），组件只负责渲染。
 */

import { useCallback, useEffect, useRef } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileText,
  FolderOpen,
  Loader2,
  ShieldAlert,
  Sparkles,
  XCircle,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { NodeChatPanel } from "./DiskChatPanel";
import { formatBytes, sizePercent } from "./format";
import { HighlightedText } from "./HighlightedText";
import { executeDiskTool } from "@/lib/disk-tools";
import { useDiskInsight } from "@/hooks/useDiskInsight";
import { useSettingsStore } from "@/stores/settings-store";
import type {
  DiskChatContext,
  DiskContentType,
  DiskCrumb,
  DiskInterpretResult,
  DiskNode,
  DiskReportResult,
} from "@/types/disk";

export interface DetailPanelProps {
  /** 当前选中的节点（null = 当前目录视图） */
  selected: DiskNode | null;
  /** 当前层子项（目录解释的子项名 / 整盘报告的 top 列表） */
  currentChildren: DiskNode[];
  /** 当前层子项是否正在加载（下钻瞬间 children 已被清空，需禁用解释避免发送空数据） */
  childrenLoading: boolean;
  /** 当前面包屑（首项为盘符根，用于拼绝对路径） */
  crumbs: DiskCrumb[];
  /** 取节点相对路径（相对卷根，"/" 分隔） */
  getNodePath: (frn: number) => Promise<string>;
  /** 扫描会话序号：frn 每次扫描都会重新分配，变化时必须废弃按 frn 缓存的路径 */
  scanId: number;
  /** 扫描会话令牌：后端缓存的边界，每次扫描都不同（保证"新扫描一定重新分析"） */
  scanToken: string;
  /** 关闭选中（回到当前目录视图） */
  onClose: () => void;
}

/** 风险等级徽章配置 */
const RISK_BADGE: Record<
  DiskInterpretResult["riskLevel"],
  { label: string; icon: typeof ShieldAlert; className: string }
> = {
  safe: {
    label: "系统/数据 · 建议保留",
    icon: CheckCircle2,
    className: "text-emerald-600 bg-emerald-50 dark:bg-emerald-950/40 dark:text-emerald-400",
  },
  caution: {
    label: "可清理 · 需确认",
    icon: AlertTriangle,
    className: "text-amber-600 bg-amber-50 dark:bg-amber-950/40 dark:text-amber-400",
  },
  danger: {
    label: "请勿删除",
    icon: XCircle,
    className: "text-red-600 bg-red-50 dark:bg-red-950/40 dark:text-red-400",
  },
};

export function DetailPanel({
  selected,
  currentChildren,
  childrenLoading,
  crumbs,
  getNodePath,
  scanId,
  scanToken,
  onClose,
}: DetailPanelProps) {
  const insight = useDiskInsight();
  // 设置里可关闭深度识别（关闭后退回单次解释，成本回到现状）
  const diskDeepIdentifyEnabled = useSettingsStore((s) => s.diskDeepIdentifyEnabled);

  const isRootView = selected === null;
  const currentDir = crumbs[crumbs.length - 1] ?? null;
  const isVolumeRoot = crumbs.length === 1;
  /** 当前目录的绝对路径（面包屑首项自带盘符，如 C:\Users\xxx） */
  const currentDirPath = crumbs.map((c) => c.name).join("\\");
  const currentDirSize = currentChildren.reduce((acc, n) => acc + n.size, 0);
  const rootLabel = crumbs[0]?.name ?? "";

  // 每个节点一套独立对话上下文：切换节点即换新会话（frn 是工具定位的唯一依据）
  const dirContext: DiskChatContext | null = currentDir
    ? {
        volume: rootLabel,
        scanToken,
        frn: currentDir.frn,
        path: currentDirPath,
        name: currentDir.name,
        sizeBytes: currentDirSize,
        isDir: true,
        breadcrumb: crumbs.map((c) => c.name),
      }
    : null;
  const selectedContext: DiskChatContext | null =
    selected !== null
      ? {
          volume: rootLabel,
          scanToken,
          frn: selected.frn,
          path: `${currentDirPath}\\${selected.name}`,
          name: selected.name,
          sizeBytes: selected.size,
          isDir: selected.isDir,
          breadcrumb: [...crumbs.map((c) => c.name), selected.name],
        }
      : null;

  /** 相对路径 → 带盘符的绝对路径（AI 判断需要完整位置） */
  const pathCacheRef = useRef<Map<number, string>>(new Map());

  // 重新扫描后 frn 会重新分配，旧的 frn→路径 映射必须一起废弃，
  // 否则会把上一个会话里同号节点的路径当成当前节点的路径发给 AI
  useEffect(() => {
    pathCacheRef.current.clear();
  }, [rootLabel, scanId]);

  // 切换目录或选中节点时清空解释/报告面板并丢弃在途请求
  const stateKey = `${currentDir?.frn ?? -1}|${selected?.frn ?? -1}`;
  useEffect(() => {
    insight.reset();
  }, [stateKey, insight.reset]);

  const resolveAbsPath = useCallback(
    async (node: DiskNode): Promise<string> => {
      const cached = pathCacheRef.current.get(node.frn);
      if (cached) return cached;
      const rel = await getNodePath(node.frn).catch(() => "");
      const root = crumbs[0]?.name ?? "";
      // 还原失败（rel 为空）时不写缓存：失败结果缓存会让同一 frn 的所有
      // 后续解释/报告永久拿到错误路径；不缓存则下次调用可自然重试
      if (!rel) return root;
      const abs = `${root}\\${rel.split("/").join("\\")}`;
      pathCacheRef.current.set(node.frn, abs);
      return abs;
    },
    [getNodePath, crumbs],
  );

  /**
   * 读取节点的内容指纹，转成解释/报告需要的内容事实。
   *
   * 与目录对话用的是同一个客户端确定性分类器（Rust disk_profile_dir）：
   * 只在已建好的扫描索引里聚合，不额外读盘。名称是用户起的，
   * 不带内容事实时模型只能靠名字猜（"使命召唤ol"里放视频就会被说成游戏）。
   */
  const resolveContentFacts = useCallback(
    async (
      frn: number,
    ): Promise<{ contentType?: DiskContentType; contentBasis?: string[] }> => {
      const outcome = await executeDiskTool("disk_profile_dir", { frn });
      if (!outcome.ok || !("contentType" in outcome.data)) return {};
      return {
        contentType: outcome.data.contentType,
        contentBasis: outcome.data.basis.slice(0, 3),
      };
    },
    [],
  );

  /** 解释当前目录：childNames 即该目录自己的直接子项（截断 20 条） */
  const explainCurrentDir = async () => {
    if (!currentDir) return;
    const facts = await resolveContentFacts(currentDir.frn);
    void insight.explain({
      ...facts,
      scanToken,
      path: currentDirPath,
      name: currentDir.name,
      sizeBytes: currentDirSize,
      isDir: true,
      childNames:
        currentChildren.length > 0
          ? currentChildren
              .slice(0, 20)
              .map((c) => `${c.name}（${formatBytes(c.size)}）`)
          : undefined,
    });
  };

  const explainSelected = async () => {
    if (!selected) return;
    const path = await resolveAbsPath(selected);
    // 文件没有内容分类（扩展名已经是事实），只在目录上补指纹
    const facts = selected.isDir ? await resolveContentFacts(selected.frn) : {};
    void insight.explain({
      ...facts,
      scanToken,
      path,
      name: selected.name,
      sizeBytes: selected.size,
      isDir: selected.isDir,
    });
  };

  /** 整盘报告：只在盘符根目录生成，避免用子目录清单冒充整盘分析 */
  const doReport = async () => {
    if (!isVolumeRoot) return;
    const topItems = await Promise.all(
      currentChildren.slice(0, 15).map(async (c) => ({
        name: c.name,
        sizeBytes: c.size,
        isDir: c.isDir,
        path: await resolveAbsPath(c).catch(() => c.name),
        // 目录必须带内容事实，否则模型只能凭文件夹名猜类型
        ...(c.isDir ? await resolveContentFacts(c.frn) : {}),
      })),
    );
    void insight.generateReport({
      volume: crumbs[0]?.name ?? "C:",
      scanToken,
      topItems,
    });
  };

  return (
    <div className="flex h-full flex-col border-l">
      <div className="flex items-center justify-between border-b px-3 py-2">
        <h3 className="text-sm font-medium">
          {isRootView ? (currentDir?.name ?? "当前目录") : selected.name}
        </h3>
        {!isRootView && (
          <button
            type="button"
            onClick={onClose}
            className="text-muted-foreground hover:text-foreground rounded px-1 text-xs"
          >
            关闭
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {/* 基础信息：根视图显示当前目录总占用，选中时显示文件大小与同层占比 */}
        {isRootView ? (
          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between">
              <span className="text-lg font-semibold text-primary">
                {childrenLoading ? "读取中…" : formatBytes(currentDirSize)}
              </span>
              <span className="text-muted-foreground text-xs">
                {childrenLoading ? "加载子项" : `${currentChildren.length} 个直接子项`}
              </span>
            </div>
            <p className="text-muted-foreground text-[10px] break-all">{currentDirPath}</p>
          </div>
        ) : (
          selected && (
            <div className="space-y-1.5">
              <div className="flex items-baseline justify-between">
                <span className="text-lg font-semibold text-primary">
                  {formatBytes(selected.size)}
                </span>
                <span className="text-muted-foreground text-xs">
                  {selected.isDir ? "目录" : "文件"}
                </span>
              </div>
              <NodeSizeBar node={selected} siblings={currentChildren} />
            </div>
          )
        )}

        {/* 根视图：解释当前目录 + 整盘报告 */}
        {isRootView && (
          <div className="space-y-2">
            <Button
              size="sm"
              className="w-full"
              variant="outline"
              onClick={explainCurrentDir}
              disabled={insight.interpretLoading || childrenLoading}
            >
              {insight.interpretLoading ? (
                <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
              ) : (
                <FolderOpen className="mr-1 h-3.5 w-3.5" />
              )}
              {insight.interpretLoading ? "AI 分析中..." : "AI 解释当前目录"}
            </Button>
            {insight.error && <p className="text-xs text-red-500">{insight.error}</p>}
            {insight.interpret && <InterpretCard data={insight.interpret} />}

            <div className="pt-2">
              {isVolumeRoot ? (
                <Button
                  size="sm"
                  className="w-full"
                  onClick={doReport}
                  disabled={insight.reportLoading || currentChildren.length === 0 || childrenLoading}
                >
                  {insight.reportLoading ? (
                    <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="mr-1 h-3.5 w-3.5" />
                  )}
                  {insight.reportLoading ? "AI 分析中..." : "生成整体分析报告"}
                </Button>
              ) : (
                <p className="text-muted-foreground/70 text-[10px]">
                  返回盘符根目录可生成整盘分析报告
                </p>
              )}
            </div>
            {insight.reportError && <p className="text-xs text-red-500">{insight.reportError}</p>}
            {insight.report && <ReportView report={insight.report} />}

            {/* 每个目录都有独立对话：可识别该目录对应的软件/游戏并继续追问 */}
            {diskDeepIdentifyEnabled && (
              <div className="pt-2">
                <NodeChatPanel
                  key={`dir-${rootLabel}-${scanId}-${currentDir?.frn ?? 0}`}
                  context={dirContext}
                  title="AI 识别当前目录"
                  placeholder="例：这是哪个游戏？能删吗？"
                />
              </div>
            )}
          </div>
        )}

        {/* 文件详情：AI 解释 + 节点对话 */}
        {!isRootView && selected && (
          <div className="space-y-2">
            <Button
              size="sm"
              className="w-full"
              variant="outline"
              onClick={() => void explainSelected()}
              disabled={insight.interpretLoading}
            >
              {insight.interpretLoading ? (
                <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="mr-1 h-3.5 w-3.5" />
              )}
              {insight.interpretLoading ? "AI 分析中..." : "AI 解释这是什么"}
            </Button>

            {insight.error && <p className="text-xs text-red-500">{insight.error}</p>}
            {insight.interpret && <InterpretCard data={insight.interpret} />}

            {diskDeepIdentifyEnabled && (
              <div className="pt-2">
                <NodeChatPanel
                  key={`sel-${rootLabel}-${scanId}-${selected.frn}`}
                  context={selectedContext}
                  title={selected.isDir ? "AI 识别此目录" : "AI 识别此文件"}
                  placeholder="例：这是哪个软件？能删吗？"
                />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** 风险徽章 */
function RiskBadge({ level }: { level: DiskInterpretResult["riskLevel"] }) {
  const badge = RISK_BADGE[level];
  const Icon = badge.icon;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${badge.className}`}
    >
      <Icon className="h-3 w-3" />
      {badge.label}
    </span>
  );
}

/** 单块解释结果卡片（根视图与文件详情共用） */
function InterpretCard({ data }: { data: DiskInterpretResult }) {
  return (
    <div className="space-y-2 rounded-lg border p-3">
      <RiskBadge level={data.riskLevel} />
      <div>
        <div className="text-foreground text-sm font-medium">
          <HighlightedText text={data.summary} />
        </div>
        <p className="text-muted-foreground mt-1 text-xs leading-relaxed whitespace-pre-wrap">
          <HighlightedText text={data.purpose} />
        </p>
      </div>
      <div className="bg-muted/50 rounded p-2">
        <div className="text-foreground text-xs font-medium">建议</div>
        <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed whitespace-pre-wrap">
          <HighlightedText text={data.advice} />
        </p>
      </div>
      <p className="text-muted-foreground/70 text-[10px]">
        ⚠️ AI 判断仅供参考，删除前请自行确认
      </p>
    </div>
  );
}

/** 节点大小条：占同级兄弟的比例可视化 */
function NodeSizeBar({ node, siblings }: { node: DiskNode; siblings: DiskNode[] }) {
  const total = siblings.reduce((acc, n) => acc + n.size, 0);
  const percent = sizePercent(node.size, total);
  return (
    <div>
      <div className="bg-muted h-1.5 overflow-hidden rounded-full">
        <div className="bg-primary h-full" style={{ width: `${percent}%` }} />
      </div>
      <div className="text-muted-foreground mt-1 text-[10px]">
        占当前目录总量 {percent.toFixed(1)}%
      </div>
    </div>
  );
}

/** 整体报告渲染（简易 markdown：标题/列表/引用） */
function ReportView({ report }: { report: DiskReportResult }) {
  return (
    <div className="space-y-3">
      {report.cleanupSuggestions.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-foreground flex items-center gap-1 text-sm font-medium">
            <FileText className="h-3.5 w-3.5" />
            可清理项（{report.cleanupSuggestions.length}）
          </div>
          {report.cleanupSuggestions.map((s, i) => (
            <div key={i} className="rounded-lg border p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-foreground truncate text-xs font-medium" title={s.name}>
                  {s.name}
                </span>
                <span className="text-muted-foreground shrink-0 text-xs">
                  {formatBytes(s.sizeBytes)}
                </span>
              </div>
              <p className="text-muted-foreground mt-1 text-[11px] leading-relaxed">{s.reason}</p>
              <RiskBadge level={s.riskLevel} />
            </div>
          ))}
        </div>
      )}
      <div className="bg-muted/30 rounded-lg p-3">
        <pre className="text-muted-foreground text-[11px] leading-relaxed whitespace-pre-wrap font-sans">
          {report.report}
        </pre>
      </div>
    </div>
  );
}
