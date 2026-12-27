/**
 * 渲染计数 Hook：局部重渲染的"现场验证工具"
 *
 * 原理：render 期间累加 ref（展示值），effect 在每次提交后输出 console.log。
 * 用法：拖动门 A 时观察门 B 的徽标数字与日志——不增长即为局部重渲染生效。
 * 注意：React StrictMode 下挂载阶段 effect 执行两次，初始计数显示 2 属正常。
 */
import { useEffect, useRef } from 'react';

export function useRenderCount(ownerId: string): { current: number } {
  const rendersRef = useRef(0);
  // 渲染计数是本 Hook 的核心目的：故意在 render 期间累加并展示（局部重渲染徽标）
  // eslint-disable-next-line react-hooks/refs
  rendersRef.current += 1;
  useEffect(() => {
    if (import.meta.env.DEV) {
      console.log(`[QuantumGate] render #${rendersRef.current} id=${ownerId}`);
    }
  });
  return rendersRef;
}
