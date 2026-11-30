import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
// @ts-ignore process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss({
    // Tailwind CSS v4 不需要配置文件路径，配置通过 CSS 中的 @config 指令指定
  })],

  resolve: {
    alias: {
      "@": "/src",
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  build: {
    // Vite 8 默认用 Lightning CSS 压缩 CSS，它有个上游 bug：当 unprefixed 的
    // backdrop-filter 写在 -webkit-backdrop-filter 之前时，前者会被静默丢弃，
    // 产物里只剩 Safari 专用的 -webkit- 前缀。WebView2/Chrome 不认这个前缀，
    // 导致线上磨砂玻璃（.cyberpunk-frosted*、.backdrop-blur*）全部失去模糊效果。
    // 切回 esbuild 压缩可绕开该 bug（已装 esbuild 作为 devDependency）。
    // 另外 esbuild 只压缩不降级，产物语义与 dev 一致，不会再出现「本地正常、线上异常」。
    // TODO: 等 Vite/Lightning CSS 修复该上游 bug 后，可删除本配置回退默认压缩；
    //       回退时注意保留 new.css 磨砂区块的「-webkit- 在前」声明顺序作为兜底。
    cssMinify: 'esbuild',
  },
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: './src/test/setup.ts',
    css: true,
  },
}));
