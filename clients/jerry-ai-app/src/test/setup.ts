import '@testing-library/jest-dom';

/**
 * 在 jsdom 环境中模拟完整的 localStorage API
 * 部分 vitest/jsdom 版本中 localStorage 可能不完整或缺失方法
 */
const store: Record<string, string> = {};
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => {
      store[key] = String(value);
    },
    removeItem: (key: string) => {
      delete store[key];
    },
    clear: () => {
      Object.keys(store).forEach((k) => delete store[k]);
    },
    get length() {
      return Object.keys(store).length;
    },
    key: (i: number) => Object.keys(store)[i] ?? null,
  },
  writable: true,
  configurable: true,
});

/**
 * jsdom 未实现 matchMedia：ChatBubble 等组件经 useIsMobile → isMobileViewport
 * 调用它，缺失会在渲染 AI 消息时直接 TypeError（14 个用例崩）。提供最小 mock：
 * 默认桌面视口（不匹配任何 query），组件内逻辑走桌面分支
 */
Object.defineProperty(globalThis, 'matchMedia', {
  writable: true,
  configurable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});
