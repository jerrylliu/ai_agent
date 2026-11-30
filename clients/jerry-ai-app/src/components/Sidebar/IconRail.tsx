import React, { useEffect, useState } from "react";
import { MessageSquare, Star, Settings, Plus, Upload, LogOut, FileText, Brain, Network } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "../ui/avatar";
import MoreMenu from "../Chat/MoreMenu";
import { UserInfo } from "@/lib/api";

/**
 * IconRail - 桌面端窄轨侧栏（新模板浮岛样式）
 *
 * 约 56px 图标竖条悬浮于窗口左侧（外层留 12px 边距，圆角 + 描边 + 阴影卡片）：
 * 顶部新对话，中部 会话/收藏 面板入口 + 文档/记忆/图谱直达入口，
 * 底部 用户头像/登录、「更多」功能菜单、设置。
 * 仅桌面端渲染；点击 会话/收藏 toggles 对应浮出面板，文档/记忆/图谱
 * 直达聊天区全屏面板（面板状态由父组件管理）。
 * 移动端不渲染（继续走原有抽屉侧栏 + 顶栏）。
 *
 * 布局与显隐：
 * - 根节点为 absolute 浮层，不占用 flex 布局空间——聊天区始终以整个窗口为
 *   基准居中（否则窄轨占位会把输入框挤右，造成左右边距不对称）。
 * - 自动收起：鼠标移出左缘区域（x > 76px）后向左滑出隐藏；
 *   鼠标靠近窗口左边缘（x <= 16px 热区）时滑入重新出现。
 * - 有浮出面板（会话/收藏等）或「更多」/头像菜单打开时强制保持展开，
 *   避免鼠标进入其弹出内容时窄轨收起导致菜单位置错乱。
 */

/** 浮出面板/直达面板类型（与 ChatAgent 的 railPanel 状态对应） */
export type RailPanel = "sessions" | "favorites" | "documents" | "memory" | "kg";

interface KbFeedback {
    show: boolean;
    success: boolean;
    message: string;
}

interface IconRailProps {
    /** 当前打开的浮出面板（null = 全部关闭） */
    activePanel: RailPanel | null;
    /** 点击 会话/收藏 图标（父组件负责 toggle） */
    onTogglePanel: (panel: RailPanel) => void;
    /** 新建会话 */
    onCreateSession: () => void;
    /** 打开设置弹窗 */
    onOpenSettings: () => void;
    /** 「更多」菜单展开状态（ui-store 共享） */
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
    /** 用户头像/登录（原侧栏 UserProfile 与顶栏头像职责合并到窄轨底部） */
    knowledgeBaseStatus: {
        status: string;
        stats?: { documentCount: number; uploadedDocumentCount: number; knowledgeSourcePageCount: number };
        hasContentUpdate?: boolean;
    };
    isAuthenticated: boolean;
    user: UserInfo | null;
    avatarUploading: boolean;
    avatarInputRef: React.RefObject<HTMLInputElement | null>;
    onAvatarUpload: (e: React.ChangeEvent<HTMLInputElement>) => void;
    onLogout: () => void;
    onShowAuthDialog: () => void;
}

/** 窄轨图标按钮：统一尺寸与激活态高亮（primary 色系，主题色不变） */
function RailButton({
    icon: Icon,
    label,
    active = false,
    onClick,
}: {
    icon: React.ComponentType<{ className?: string }>;
    label: string;
    active?: boolean;
    onClick: () => void;
}) {
    return (
        <button
            type="button"
            title={label}
            aria-label={label}
            onClick={onClick}
            className={`flex items-center justify-center w-10 h-10 rounded-lg transition-colors ${
                active
                    ? "bg-primary/10 text-primary"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
            }`}
        >
            <Icon className="h-5 w-5" />
        </button>
    );
}

/** 窄轨布局常量：需与根节点 w-[68px] 及左缘热区宽度保持一致 */
/** 窄轨整体宽度（含左外边距），超过此 x 视为鼠标已离开窄轨区域 */
const RAIL_ZONE_X = 76;
/** 左缘热区宽度：鼠标靠近窗口左边缘该距离内时唤出窄轨 */
const EDGE_HOTSPOT_X = 16;

const IconRail: React.FC<IconRailProps> = ({
    activePanel,
    onTogglePanel,
    onCreateSession,
    onOpenSettings,
    showMoreMenu,
    onToggleMoreMenu,
    onClearKnowledgeBase,
    onCheckKnowledgeBaseStatus,
    onKbFeedback,
    onOpenMemorySummary,
    onOpenDocumentManager,
    onOpenKnowledgeSourceManager,
    onOpenTokenUsage,
    onOpenToolUsage,
    onOpenEvaluation,
    onOpenKgGraph,
    onRefreshAppData,
    isRecovering,
    knowledgeBaseStatus,
    isAuthenticated,
    user,
    avatarUploading,
    avatarInputRef,
    onAvatarUpload,
    onLogout,
    onShowAuthDialog,
}) => {
    // 头像下拉菜单（登录后）：更换头像 / 设置 / 退出登录
    const [showAvatarMenu, setShowAvatarMenu] = useState(false);

    // 窄轨自动收起：默认展开（首次进入可见），鼠标离开左缘区域后收起，
    // 靠近窗口左边缘热区时重新出现。面板/菜单打开期间强制保持展开。
    const [visible, setVisible] = useState(true);
    const keepVisible =
        activePanel !== null || showMoreMenu || showAvatarMenu;

    useEffect(() => {
        const onMouseMove = (e: MouseEvent) => {
            if (e.clientX <= EDGE_HOTSPOT_X) {
                // 鼠标靠近左缘：唤出窄轨
                setVisible(true);
            } else if (!keepVisible && e.clientX > RAIL_ZONE_X) {
                // 鼠标超出窄轨区域且无面板/菜单依赖：收起
                setVisible(false);
            }
        };
        window.addEventListener("mousemove", onMouseMove);
        return () => window.removeEventListener("mousemove", onMouseMove);
    }, [keepVisible]);

    const shouldShow = visible || keepVisible;

    return (
        /* 浮岛式窄轨（新模板）：根节点 absolute 浮层、不占布局空间，
           聊天区以整个窗口为基准居中（保证输入框左右边距对称）。
           relative z-50：必须压过浮出面板的全屏遮罩（z-30），
           否则面板打开时窄轨上的弹出菜单会被遮罩挡住无法点击 */
        <div className="hidden md:block absolute inset-y-0 left-0 z-50 w-[68px] pointer-events-none">
            {/* 左缘热区：鼠标靠近窗口左边缘时唤出窄轨（收起状态下依然可命中） */}
            <div
                className="absolute inset-y-0 left-0 w-4 pointer-events-auto"
                onMouseEnter={() => setVisible(true)}
            />
            {/* 收起时向左滑出窗口（-110% 略超出确保阴影也不可见）。
                pointer-events-auto：恢复命中（根容器已关闭），滑出后随之离开可视区不再拦截点击 */}
            <div
                className={`relative h-full py-3 pl-3 pointer-events-auto transition-transform duration-300 ease-out ${
                    shouldShow ? "translate-x-0" : "-translate-x-[110%]"
                }`}
            >
            <div className="flex flex-col items-center w-full h-full bg-card cyberpunk-frosted-rail border border-gray-200 dark:border-slate-600/60 rounded-2xl shadow-lg py-4 cyberpunk-border-glow overflow-visible">
                <RailButton
                    icon={Plus}
                    label="新对话"
                    onClick={onCreateSession}
                />

                <div className="w-8 h-px bg-border my-3" />

                <RailButton
                    icon={MessageSquare}
                    label="会话"
                    active={activePanel === "sessions"}
                    onClick={() => onTogglePanel("sessions")}
                />
                <RailButton
                    icon={Star}
                    label="我的收藏"
                    active={activePanel === "favorites"}
                    onClick={() => onTogglePanel("favorites")}
                />

                <div className="w-8 h-px bg-border my-3" />

                {/* 高频功能直达：文档管理 / 记忆与摘要 / 知识图谱（低频运维入口收在「更多」菜单） */}
                <RailButton
                    icon={FileText}
                    label="文档管理"
                    active={activePanel === "documents"}
                    onClick={() => onTogglePanel("documents")}
                />
                <RailButton
                    icon={Brain}
                    label="记忆与摘要"
                    active={activePanel === "memory"}
                    onClick={() => onTogglePanel("memory")}
                />
                <RailButton
                    icon={Network}
                    label="知识图谱"
                    active={activePanel === "kg"}
                    onClick={() => onTogglePanel("kg")}
                />

                <div className="flex-1" />

                {/* 用户头像/登录入口：登录后点击弹出资料菜单，未登录直接弹登录框。
                    菜单从窄轨右侧弹出（底部对齐），与「更多」菜单方向一致 */}
                <div className="relative">
                    <button
                        type="button"
                        title={isAuthenticated && user ? (user.username || user.email || "用户") : "登录/注册"}
                        onClick={() => {
                            if (isAuthenticated && user) {
                                setShowAvatarMenu(!showAvatarMenu);
                            } else {
                                onShowAuthDialog();
                            }
                        }}
                        className={`relative rounded-full focus:outline-none ${avatarUploading ? "opacity-50" : ""}`}
                    >
                        <Avatar className="h-9 w-9">
                            <AvatarImage src={user?.avatar || (isAuthenticated && user ? `https://api.dicebear.com/7.x/avataaars/svg?seed=${user.username || user.id}` : undefined)} />
                            <AvatarFallback>{isAuthenticated && user ? (user.username || user.email || "用户")[0].toUpperCase() : "?"}</AvatarFallback>
                        </Avatar>
                        {isAuthenticated && user && (
                            <div className="absolute -bottom-0.5 -right-0.5 w-3 h-3 bg-green-500 border-2 border-white dark:border-slate-800 rounded-full"></div>
                        )}
                    </button>
                    {/* 头像下拉：透明遮罩实现点击外部关闭；从窄轨右侧弹出、底部对齐 */}
                    {showAvatarMenu && isAuthenticated && user && (
                        <>
                            <div className="fixed inset-0 z-40" onClick={() => setShowAvatarMenu(false)} />
                            <div className="absolute left-full bottom-0 ml-2 w-52 bg-card cyberpunk-frosted border border-gray-200 dark:border-slate-600 rounded-lg shadow-lg z-50">
                                <div className="px-4 py-2 border-b border-gray-200 dark:border-slate-600">
                                    <p className="text-sm font-medium text-gray-900 dark:text-white truncate cyberpunk-username">{user.username || user.email || user.phone || "用户"}</p>
                                    <p className="text-xs text-gray-500 dark:text-gray-300 truncate cyberpunk-useremail">{user.email || user.phone || "在线"}</p>
                                </div>
                                <button
                                    className="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-700 flex items-center cyberpunk-menu-item"
                                    onClick={() => { setShowAvatarMenu(false); if (!avatarUploading) avatarInputRef.current?.click(); }}
                                >
                                    <Upload className="h-4 w-4 mr-2" />更换头像
                                </button>
                                <button
                                    className="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-700 flex items-center cyberpunk-menu-item"
                                    onClick={() => { setShowAvatarMenu(false); onOpenSettings(); }}
                                >
                                    <Settings className="h-4 w-4 mr-2" />设置
                                </button>
                                <button
                                    className="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-700 flex items-center cyberpunk-menu-item"
                                    onClick={() => { setShowAvatarMenu(false); onLogout(); }}
                                >
                                    <LogOut className="h-4 w-4 mr-2" />退出登录
                                </button>
                            </div>
                        </>
                    )}
                </div>

                {/* 「更多」功能菜单（原顶栏省略号入口，弹出方向：窄轨右侧） */}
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
                    onRefreshAppData={onRefreshAppData}
                    isRecovering={isRecovering}
                    showKbStatusRow
                    align="side"
                />

                <RailButton icon={Settings} label="设置" onClick={onOpenSettings} />

                {/* 头像上传隐藏 input（桌面端挂这里；移动端由抽屉内 UserProfile 渲染，共用同一 ref） */}
                <input
                    ref={avatarInputRef}
                    type="file"
                    accept="image/jpeg,image/png,image/gif,image/webp"
                    className="hidden"
                    onChange={onAvatarUpload}
                />
            </div>
            </div>
        </div>
    );
};

export default IconRail;
