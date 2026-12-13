/**
 * Aether MC AI App（以太忆核）
 * Copyright (c) 2026 jerrylliu. All Rights Reserved.
 * Source-Available, Restricted Use — 禁止商用、再分发与冒充作者，详见根目录 LICENSE。
 */
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ensureAnonymousIdentity } from "./lib/api";
import "./new.css";

/**
 * 启动前先确认匿名身份（仅未登录且本地无匿名 token 时会发一次请求）。
 *
 * 必须在首屏请求（会话列表 / 记忆 / 文档）之前完成，否则这些请求会以
 * 旧行为落到 default，导致匿名用户之间数据混在一起。
 * 3 秒超时兜底：后端不可用时照常渲染，错误由页面自身的请求态展示。
 */
async function bootstrap(): Promise<void> {
  await Promise.race([
    ensureAnonymousIdentity(),
    new Promise<void>((resolve) => setTimeout(resolve, 3000)),
  ]);
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

void bootstrap();
