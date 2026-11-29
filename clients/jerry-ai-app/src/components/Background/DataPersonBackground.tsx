/**
 * DataPersonBackground.tsx - 数据人聊天背景板
 *
 * 纯展示层容器：接收对话阶段与消息脉冲键，
 * Three.js 场景由 useDataPersonScene 全权管理。
 *
 * 设计要点：
 * - pointer-events-none：不拦截任何聊天 UI 事件，鼠标互动通过 window 级监听实现
 * - aria-hidden：纯装饰元素，对屏幕阅读器不可见
 * - 构建期间显示加载进度（模型下载 / 体素扫描百分比）
 * - fallback：WebGL 不可用/模型失败时降级为原图静态展示并显示错误原因
 */

import personImgUrl from '../../assets/data-person-front.jpg';
import { useDataPersonScene } from '../../hooks/useDataPersonScene';
import type { DataPersonPhase } from '../../lib/data-person/states';
import type { ThemeMode } from '../../hooks/useTheme';

interface DataPersonBackgroundProps {
  /** 对话阶段：idle=空闲呼吸 / active=AI 生成中（默认 idle） */
  phase?: DataPersonPhase;
  /** 消息数变化键：新增消息时触发粒子汇聚脉冲 */
  pulseKey?: number;
  /** 应用主题：3D 场景跟随切换（白天浅色 / 夜间深色 / 赛博地面缝线更亮） */
  theme?: ThemeMode;
}

export function DataPersonBackground({
  phase = 'idle',
  pulseKey = 0,
  theme,
}: DataPersonBackgroundProps) {
  const { containerRef, fallback, status, error } = useDataPersonScene({
    phase,
    pulseKey,
    theme,
  });

  return (
    <div
      ref={containerRef}
      aria-hidden
      className="pointer-events-none absolute inset-0 overflow-hidden bg-[#050510]"
    >
      {fallback && (
        <img
          src={personImgUrl}
          alt=""
          className="h-full w-full object-cover opacity-40"
        />
      )}

      {/* 构建进度浮层：底部居中，不遮挡聊天操作 */}
      {status && (
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-2 rounded-full bg-black/60 px-4 py-1.5 text-xs text-cyan-300/80 border border-cyan-500/20">
          <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-cyan-400/40 border-t-cyan-300" />
          {status.stage === 'loading'
            ? `正在加载数字人模型${status.percent !== null ? ` ${Math.round(status.percent * 100)}%` : '...'}`
            : `体素扫描中${status.detail ? ` · ${status.detail}` : ''}${status.percent !== null ? ` ${status.percent}%` : ''}`}
        </div>
      )}

      {/* 构建失败原因（降级静态图时展示，便于诊断） */}
      {fallback && error && (
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full bg-black/60 px-4 py-1.5 text-xs text-red-400/80 border border-red-500/20 max-w-[80%] truncate">
          数字人构建失败：{error}
        </div>
      )}
    </div>
  );
}
