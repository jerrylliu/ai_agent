import { useEffect, useState } from "react";

/**
 * 移动端判定查询：窄视口 或 主输入方式为触摸且无悬停（手机/平板）。
 * 横屏手机宽度可超 768px，若只看宽度会被误判为桌面：
 * 管理类 overlay 会走 cyberpunk-frosted-panel 磨砂分支且无压暗层，
 * 真机 WebView 磨砂失效时背景文字直接穿透，可读性崩坏。
 */
const MOBILE_QUERY =
  "(max-width: 767px), ((hover: none) and (pointer: coarse))";

/**
 * useIsMobile - 检测当前是否为移动端布局（窄视口，或主输入为触摸的设备）
 *
 * 用途：布局形态切换（侧边栏抽屉化、面板形态切换、overlay 磨砂/实底分支等），
 * 业务逻辑不应依赖此值。
 * 实现基于 matchMedia 事件监听，横竖屏旋转 / 窗口拉伸时自动更新。
 */
export function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== "undefined"
      ? window.matchMedia(MOBILE_QUERY).matches
      : false,
  );

  useEffect(() => {
    const mql = window.matchMedia(MOBILE_QUERY);
    const handleChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    // 同步一次，避免窗口在挂载后才变化导致状态陈旧
    setIsMobile(mql.matches);
    mql.addEventListener("change", handleChange);
    return () => mql.removeEventListener("change", handleChange);
  }, []);

  return isMobile;
}
