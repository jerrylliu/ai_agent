import React from "react";
import { Button } from "../ui/button";
import { Database, Bell, RefreshCw, Menu } from "lucide-react";
import MoreMenu from "./MoreMenu";

/**
 * HeaderContent - 聊天区顶栏
 *
 * 新模板（桌面端）：顶栏只保留标题，右侧清空——「更多」功能菜单与
 * 用户头像/登录入口已下沉到左侧窄轨（IconRail）。
 * 移动端：保持原有完整顶栏（汉堡按钮 + 知识库胶囊 + 刷新 + 更多菜单）。
 */

interface KbFeedback {
    show: boolean;
    success: boolean;
    message: string;
}

interface HeaderContentProps {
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
    /** 移动端：打开侧边栏抽屉（md 以下显示汉堡按钮） */
    onOpenSidebar?: () => void;
    /** 是否移动端：移动端保留完整顶栏（知识库胶囊/刷新/更多）；桌面端仅标题 */
    isMobile: boolean;
}

const HeaderContent: React.FC<HeaderContentProps> = (props) => {
    const {
        knowledgeBaseStatus, showMoreMenu, onToggleMoreMenu, onClearKnowledgeBase, onCheckKnowledgeBaseStatus, onKbFeedback,
        onOpenMemorySummary, onOpenDocumentManager, onOpenKnowledgeSourceManager, onOpenTokenUsage, onOpenToolUsage, onOpenEvaluation, onOpenKgGraph,
        onRefreshAppData, isRecovering, onOpenSidebar, isMobile,
    } = props;

    return (
        <div className="bg-card  py-2 px-4 max-md:px-3 dark:border-slate-600">
            <div className="flex items-center justify-between max-md:gap-2">
                {/* 左侧：移动端汉堡按钮 + AI助手信息（shrink-0 防止标题被挤换行） */}
                <div className="flex items-center space-x-3 max-md:space-x-2 shrink-0">
                    {onOpenSidebar && (
                        <Button
                            variant="ghost"
                            size="icon"
                            className="md:hidden rounded-full h-9 w-9 text-gray-500 dark:text-gray-300"
                            title="打开会话列表"
                            onClick={onOpenSidebar}
                        >
                            <Menu className="h-5 w-5" />
                        </Button>
                    )}
                    <div>
                        <h2 className="text-lg max-md:text-base font-semibold text-gray-900 dark:text-white whitespace-nowrap cyberpunk-unauth">Aether MC</h2>
                        <p className="text-sm max-md:text-xs text-gray-500 dark:text-gray-300 whitespace-nowrap cyberpunk-header-online">在线</p>
                    </div>
                </div>
                {/* 右侧：移动端保留完整顶栏（知识库胶囊/刷新/更多）；桌面端清空（功能入口已移入窄轨） */}
                <div className="flex items-center space-x-2 max-md:space-x-1 min-w-0">
                    {isMobile ? (
                        <>
                            {/* 知识库状态指示器（移动端：隐藏"知识库:"文字标签和知识源页数后缀，只留图标+文档数，避免拥挤） */}
                            <div className="flex items-center space-x-1 px-3 max-md:px-2 py-1 rounded-full bg-gray-100 dark:bg-slate-700 min-w-0">
                                <Database className="h-4 w-4 shrink-0 text-gray-500 dark:text-gray-300 cyberpunk-header-kb-label" />
                                <span className="text-xs text-gray-600 dark:text-gray-300 cyberpunk-header-kb-label max-md:hidden">知识库:</span>
                                {knowledgeBaseStatus.status === 'ready' && knowledgeBaseStatus.stats && (
                                    <span className="text-xs font-medium text-green-600 dark:text-green-400 whitespace-nowrap cyberpunk-header-kb-count">
                                        {knowledgeBaseStatus.stats.documentCount} 个文档
                                        {knowledgeBaseStatus.stats.knowledgeSourcePageCount > 0 && (
                                            <span className="text-gray-400 dark:text-gray-500 font-normal max-md:hidden">
                                                {' '}(含{knowledgeBaseStatus.stats.knowledgeSourcePageCount}页知识源)
                                            </span>
                                        )}
                                    </span>
                                )}
                                {knowledgeBaseStatus.status === 'empty' && (
                                    <span className="text-xs text-yellow-600 dark:text-yellow-400">空</span>
                                )}
                                {knowledgeBaseStatus.status === 'error' && (
                                    <span className="text-xs text-red-600 dark:text-red-400">错误</span>
                                )}
                                {knowledgeBaseStatus.status === 'unknown' && (
                                    <span className="text-xs text-gray-500 dark:text-gray-300">检查中...</span>
                                )}
                                {knowledgeBaseStatus.hasContentUpdate && (
                                    <button
                                        className="ml-1 flex items-center justify-center w-5 h-5 rounded-full bg-orange-100 dark:bg-orange-900/40 hover:bg-orange-200 dark:hover:bg-orange-800/50 transition-colors cyberpunk-update-badge"
                                        title="知识源内容有更新，点击查看"
                                        onClick={() => onOpenKnowledgeSourceManager?.()}
                                    >
                                        <Bell className="h-3 w-3 text-orange-600 dark:text-orange-400 animate-pulse cyberpunk-update-icon" />
                                    </button>
                                )}
                            </div>
                            {onRefreshAppData && (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    className="rounded-full"
                                    title="刷新页面数据"
                                    disabled={isRecovering}
                                    onClick={onRefreshAppData}
                                >
                                    <RefreshCw className={`h-4 w-4 ${isRecovering ? 'animate-spin' : ''}`} />
                                </Button>
                            )}
                            <MoreMenu
                                knowledgeBaseStatus={knowledgeBaseStatus}
                                showMoreMenu={showMoreMenu}
                                onToggleMoreMenu={onToggleMoreMenu}
                                onClearKnowledgeBase={onClearKnowledgeBase}
                                onCheckKnowledgeBaseStatus={onCheckKnowledgeBaseStatus}
                                onKbFeedback={onKbFeedback}
                                onOpenMemorySummary={onOpenMemorySummary}
                                onOpenDocumentManager={onOpenDocumentManager}
                                onOpenKnowledgeSourceManager={onOpenKnowledgeSourceManager}
                                onOpenTokenUsage={onOpenTokenUsage}
                                onOpenToolUsage={onOpenToolUsage}
                                onOpenEvaluation={onOpenEvaluation}
                                onOpenKgGraph={onOpenKgGraph}
                                align="right"
                            />
                        </>
                    ) : null}
                </div>
            </div>
        </div>
    );
};

export default HeaderContent;
