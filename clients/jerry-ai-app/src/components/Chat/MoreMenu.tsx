import React, { useState } from "react";
import { Button } from "../ui/button";
import { MoreHorizontal, Database, Trash2, Brain, FileText, Layers, Bell, BarChart3, Star, Wrench, RefreshCw, Network, Atom } from "lucide-react";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { useUIStore } from "../../stores/ui-store";

/**
 * MoreMenu - 「更多」功能菜单（顶栏 / 窄轨共用）
 *
 * 从 HeaderContent 抽离：聚合文档/知识源/记忆/Token/工具/评估/KG 入口与重置知识库。
 * 两种挂载形态由 align 控制：
 * - "right"：按钮下方右对齐弹出（顶栏右上角）
 * - "side" ：按钮右侧弹出、底部对齐（窄轨，避免超出窗口底部）
 * showKbStatusRow：窄轨形态下顶部追加只读知识库状态行 + 刷新入口
 * （顶栏桌面端已删除，移动端顶栏另有知识库胶囊，无需重复）。
 */

interface KbFeedback {
    show: boolean;
    success: boolean;
    message: string;
}

interface MoreMenuProps {
    knowledgeBaseStatus: {
        status: string;
        stats?: { documentCount: number; uploadedDocumentCount: number; knowledgeSourcePageCount: number };
        hasContentUpdate?: boolean;
    };
    showMoreMenu: boolean;
    onToggleMoreMenu: () => void;
    onClearKnowledgeBase: () => Promise<{ success: boolean; message: string }>;
    onCheckKnowledgeBaseStatus: () => void;
    onKbFeedback: (feedback: KbFeedback) => void;
    onOpenMemorySummary?: () => void;
    onOpenDocumentManager?: () => void;
    onOpenKnowledgeSourceManager?: () => void;
    onOpenTokenUsage?: () => void;
    onOpenToolUsage?: () => void;
    onOpenEvaluation?: () => void;
    onOpenKgGraph?: () => void;
    onRefreshAppData?: () => void;
    isRecovering?: boolean;
    /** 窄轨形态：菜单顶部显示知识库状态行 + 刷新入口 */
    showKbStatusRow?: boolean;
    /** 弹出方向：right=下方右对齐（顶栏）/ side=按钮右侧弹出、底部对齐（窄轨） */
    align?: "right" | "side";
}

const MoreMenu: React.FC<MoreMenuProps> = ({
    knowledgeBaseStatus, showMoreMenu, onToggleMoreMenu, onClearKnowledgeBase, onCheckKnowledgeBaseStatus, onKbFeedback,
    onOpenMemorySummary, onOpenDocumentManager, onOpenKnowledgeSourceManager, onOpenTokenUsage, onOpenToolUsage, onOpenEvaluation, onOpenKgGraph,
    onRefreshAppData, isRecovering, showKbStatusRow = false, align = "right",
}) => {
    // 重置知识库确认弹窗状态
    const [resetConfirmOpen, setResetConfirmOpen] = useState(false);

    const executeClearKnowledgeBase = async () => {
        setResetConfirmOpen(false);
        onToggleMoreMenu();
        try {
            const result = await onClearKnowledgeBase();
            onKbFeedback({
                show: true,
                success: result.success,
                message: result.message,
            });
            onCheckKnowledgeBaseStatus();
            setTimeout(() => onKbFeedback({ show: false, success: result.success, message: result.message }), 3000);
        } catch (error: any) {
            onKbFeedback({
                show: true,
                success: false,
                message: error.message || '重置失败',
            });
            setTimeout(() => onKbFeedback({ show: false, success: false, message: error.message || '重置失败' }), 3000);
        }
    };

    // 知识库状态文案（只读状态行）
    const kbStatusLabel =
        knowledgeBaseStatus.status === 'ready' ? `就绪 · ${knowledgeBaseStatus.stats?.documentCount ?? 0} 个文档`
        : knowledgeBaseStatus.status === 'empty' ? '空'
        : knowledgeBaseStatus.status === 'error' ? '错误'
        : '检查中...';

    // 弹出定位：顶栏=下方右对齐；窄轨=按钮右侧弹出、底部对齐（防溢出窗口底部）
    const menuPositionClass =
        align === "right"
            ? "absolute right-0 mt-2 w-48"
            : "absolute left-full bottom-0 ml-2 w-48";

    return (
        <>
            <div className="relative more-menu">
                <Button variant="ghost" size="sm" className="rounded-full" onClick={() => onToggleMoreMenu()}>
                    <MoreHorizontal className="h-5 w-5" />
                </Button>
                {showMoreMenu && (
                    // bg-card：移动端实底兜底（磨砂 CSS 仅桌面生效）；桌面端磨砂 !important 压过它
                    <div className={`${menuPositionClass} bg-card cyberpunk-frosted border border-gray-200 dark:border-slate-600 rounded-lg shadow-lg z-50`}>
                        {showKbStatusRow && (
                            <>
                                {/* 知识库状态行（只读，知识源有更新时点击跳知识源管理） */}
                                <div
                                    className={`w-full px-4 py-2 text-left text-xs text-gray-500 dark:text-gray-400 flex items-center ${knowledgeBaseStatus.hasContentUpdate ? 'cursor-pointer hover:bg-gray-100 dark:hover:bg-slate-700' : ''}`}
                                    onClick={() => {
                                        if (knowledgeBaseStatus.hasContentUpdate) {
                                            onToggleMoreMenu();
                                            onOpenKnowledgeSourceManager?.();
                                        }
                                    }}
                                >
                                    <Database className="h-4 w-4 mr-2 shrink-0" />
                                    <span className="flex-1 truncate">知识库: {kbStatusLabel}</span>
                                    {knowledgeBaseStatus.hasContentUpdate && (
                                        <Bell className="h-3 w-3 text-orange-500 animate-pulse shrink-0" />
                                    )}
                                </div>
                                {onRefreshAppData && (
                                    <button
                                        className="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-700 flex items-center cyberpunk-menu-item"
                                        onClick={() => { onToggleMoreMenu(); onRefreshAppData(); }}
                                    >
                                        <RefreshCw className={`h-4 w-4 mr-2 ${isRecovering ? 'animate-spin' : ''}`} />刷新数据
                                    </button>
                                )}
                                <div className="h-px bg-gray-200 dark:bg-slate-600 my-1" />
                            </>
                        )}
                        <button
                            className="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-700 flex items-center cyberpunk-menu-item"
                            onClick={() => { onToggleMoreMenu(); onOpenDocumentManager?.(); }}
                        >
                            <FileText className="h-4 w-4 mr-2" />文档管理
                        </button>
                        <button
                            className="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-700 flex items-center cyberpunk-menu-item"
                            onClick={() => { onToggleMoreMenu(); onOpenKnowledgeSourceManager?.(); }}
                        >
                            <Layers className="h-4 w-4 mr-2" />知识源管理
                        </button>
                        {/* 量子线路编辑器：demo 功能入口，直接驱动 ui-store
                            （不走 props 透传，窄轨/移动端顶栏两个挂载点共享同一动作） */}
                        <button
                            className="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-700 flex items-center cyberpunk-menu-item"
                            onClick={() => { onToggleMoreMenu(); useUIStore.getState().setShowQuantumEditor(true); }}
                        >
                            <Atom className="h-4 w-4 mr-2" />量子线路编辑器
                        </button>
                        <button
                            className="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-700 flex items-center cyberpunk-menu-item"
                            onClick={() => { onToggleMoreMenu(); onOpenMemorySummary?.(); }}
                        >
                            <Brain className="h-4 w-4 mr-2" />记忆与摘要
                        </button>
                        <button
                            className="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-700 flex items-center cyberpunk-menu-item"
                            onClick={() => { onToggleMoreMenu(); onOpenTokenUsage?.(); }}
                        >
                            <BarChart3 className="h-4 w-4 mr-2" />Token 用量
                        </button>
                        <button
                            className="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-700 flex items-center cyberpunk-menu-item"
                            onClick={() => { onToggleMoreMenu(); onOpenToolUsage?.(); }}
                        >
                            <Wrench className="h-4 w-4 mr-2" />工具调用
                        </button>
                        <button
                            className="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-700 flex items-center cyberpunk-menu-item"
                            onClick={() => { onToggleMoreMenu(); onOpenEvaluation?.(); }}
                        >
                            <Star className="h-4 w-4 mr-2" />准确率评估
                        </button>
                        <button
                            className="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-700 flex items-center cyberpunk-menu-item"
                            onClick={() => { onToggleMoreMenu(); onOpenKgGraph?.(); }}
                        >
                            <Network className="h-4 w-4 mr-2" />知识图谱
                        </button>
                        <button
                            className="w-full px-4 py-2 text-left text-sm text-red-500 hover:bg-red-50 dark:hover:bg-red-900/30 flex items-center"
                            onClick={() => setResetConfirmOpen(true)}
                        >
                            <Trash2 className="h-4 w-4 mr-2" />重置知识库
                        </button>
                    </div>
                )}
            </div>

            {/* 重置知识库确认弹窗 */}
            <ConfirmDialog
                open={resetConfirmOpen}
                onOpenChange={setResetConfirmOpen}
                title="确定要重置知识库吗？此操作不可恢复。"
                description={
                    '将删除以下内容：\n• 所有已上传的文档及文件\n• 知识源已同步的页面数据\n• 向量索引和搜索缓存\n\n以下内容将保留：\n• 知识源连接配置（同步后可恢复数据）\n\n重置后，知识源需手动重新同步。'
                }
                confirmLabel="确认重置"
                cancelLabel="取消"
                variant="destructive"
                onConfirm={executeClearKnowledgeBase}
            />
        </>
    );
};

export default MoreMenu;
