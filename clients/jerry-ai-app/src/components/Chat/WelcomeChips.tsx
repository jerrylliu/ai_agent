import { FileText, BookOpen, PenLine, Lightbulb } from "lucide-react";

/**
 * WelcomeChips - 欢迎页快捷场景 chips（新模板样式）
 *
 * 居中输入模式下显示在欢迎语下方：一排预设场景 prompt，
 * 点击后直接发送对应提问（不经输入框，即点即问）。
 * 仅桌面端欢迎页（inputMode === 'center'）渲染。
 */

interface WelcomeChipsProps {
    /** 点击 chip：直接以该 prompt 发送一条消息 */
    onPick: (prompt: string) => void;
}

/** 预设场景：label 显示文案 / prompt 实际发送内容（必须是完整可发送的提问） */
const SCENE_CHIPS: { icon: React.ComponentType<{ className?: string }>; label: string; prompt: string }[] = [
    {
        icon: FileText,
        label: "总结文档",
        prompt: "请帮我总结知识库中的文档，按文档给出核心要点",
    },
    {
        icon: BookOpen,
        label: "知识库问答",
        prompt: "我想向知识库提问，请先告诉我目前可以提问的范围",
    },
    {
        icon: PenLine,
        label: "帮我写作",
        prompt: "请帮我写一段简短的产品介绍文案，主题我来补充",
    },
    {
        icon: Lightbulb,
        label: "头脑风暴",
        prompt: "我们来头脑风暴：请给我 10 个项目创意并简述亮点",
    },
];

export function WelcomeChips({ onPick }: WelcomeChipsProps) {
    return (
        <div className="flex flex-wrap items-center justify-center gap-2 mb-4 pointer-events-auto">
            {SCENE_CHIPS.map(({ icon: Icon, label, prompt }) => (
                <button
                    key={label}
                    type="button"
                    onClick={() => onPick(prompt)}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-gray-200 dark:border-slate-600 bg-white/60 dark:bg-slate-800/60 backdrop-blur-sm text-xs text-gray-600 dark:text-gray-300 hover:text-foreground hover:border-primary/50 transition-colors"
                >
                    <Icon className="h-3.5 w-3.5" />
                    {label}
                </button>
            ))}
        </div>
    );
}
