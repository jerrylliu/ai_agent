/**
 * useDiskChat - 目录对话（带客户端工具）的流式编排
 *
 * 链路：
 *   POST /api/disk/chat (SSE)
 *     → disk_activity   进度文案
 *     → disk_tool_call  后端要求客户端执行工具 → invoke Rust → 回传 tool-result
 *     → disk_final      最终回答 + 结构化身份结论
 *     → disk_error      失败（含"当前模型不支持工具调用"，此时降级为普通追问）
 *
 * 生命周期：本 Hook 与节点一一对应（由 NodeChatPanel 以 frn 作为 key 挂载），
 * 切换节点时组件重建、卸载时中断在途流，因此不需要在这里做"节点变更重置"。
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { startDiskChat, submitDiskToolResult } from "@/lib/api";
import { createUuid, getClientId } from "@/lib/client-id";
import { executeDiskTool } from "@/lib/disk-tools";
import { parseSSEFrames } from "@/lib/sse-parser";
import type {
  DiskChatContext,
  DiskFinalEvent,
  DiskIdentity,
  DiskToolCallEvent,
} from "@/types/disk";

/** 对话消息（只含用户与 AI 的自然语言，工具进度单独放在 steps） */
export interface DiskChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
}

/** 工具进度步骤 */
export interface DiskChatStep {
  id: string;
  text: string;
  status: "running" | "done" | "failed";
}

export interface UseDiskChatResult {
  messages: DiskChatMessage[];
  steps: DiskChatStep[];
  /** 最近一次识别出的软件/游戏身份 */
  identity: DiskIdentity | null;
  loading: boolean;
  error: string | null;
  /** 降级提示（模型不支持工具调用，已退回普通问答） */
  notice: string | null;
  /** 发送提问（history 由 Hook 维护） */
  send: (question: string) => Promise<void>;
}

let idSeed = 0;
function nextId(prefix: string): string {
  idSeed += 1;
  return `${prefix}_${Date.now().toString(36)}_${idSeed}`;
}

/** 安全解析 SSE data 载荷 */
function parseEventData<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** 模型能力不足（不支持工具调用）时后端下发的错误码，命中则只提示不报错 */
const UNSUPPORTED_CODES = new Set(["model_unsupported", "tool_bind_failed"]);

/** SSE 非 2xx 时尽量读出后端可读原因 */
async function readErrorResponse(res: Response): Promise<string> {
  const data = (await res.json().catch(() => null)) as { message?: unknown } | null;
  if (data && typeof data.message === "string" && data.message) return data.message;
  return `AI 分析失败（HTTP ${res.status}）`;
}

/**
 * @param context 当前节点上下文；null 表示无可对话节点（send 会被忽略）
 */
export function useDiskChat(context: DiskChatContext | null): UseDiskChatResult {
  const [messages, setMessages] = useState<DiskChatMessage[]>([]);
  const [steps, setSteps] = useState<DiskChatStep[]>([]);
  const [identity, setIdentity] = useState<DiskIdentity | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const loadingRef = useRef(false);
  const messagesRef = useRef<DiskChatMessage[]>([]);
  const identityRef = useRef<DiskIdentity | null>(null);
  /** 会话 id：同节点面板内多轮追问共用（首次发送时生成） */
  const sessionIdRef = useRef<string | null>(null);

  // 卸载时中断连接，防止后端继续推理（含切换节点导致的重建）
  useEffect(
    () => () => {
      seqRef.current += 1;
      abortRef.current?.abort();
    },
    [],
  );

  const send = useCallback(
    async (raw: string) => {
      const question = raw.trim();
      if (!question || !context || loadingRef.current) return;

      const seq = ++seqRef.current;
      if (!sessionIdRef.current) sessionIdRef.current = createUuid();
      const sessionId = sessionIdRef.current;

      // 历史必须在追加本轮问题之前截取（后端把它当"前几轮"上下文）
      const history = messagesRef.current
        .slice(-12)
        .map((m) => ({ role: m.role, content: m.content }));

      const pushMessage = (msg: DiskChatMessage) => {
        messagesRef.current = [...messagesRef.current, msg];
        setMessages(messagesRef.current);
      };
      const pushStep = (text: string) => {
        setSteps((prev) => [
          ...prev.map((s) =>
            s.status === "running" ? { ...s, status: "done" as const } : s,
          ),
          { id: nextId("step"), text, status: "running" as const },
        ]);
      };
      const finishSteps = () => {
        setSteps((prev) =>
          prev.map((s) => (s.status === "running" ? { ...s, status: "done" as const } : s)),
        );
      };
      const failLastStep = () => {
        setSteps((prev) => {
          const next = [...prev];
          for (let i = next.length - 1; i >= 0; i -= 1) {
            if (next[i].status === "running") {
              next[i] = { ...next[i], status: "failed" };
              break;
            }
          }
          return next;
        });
      };
      /** 身份结论：只在有证据、或此前无结论时覆盖，避免追问把已识别结果冲掉 */
      const applyIdentity = (next: DiskIdentity | null) => {
        if (!next) return;
        if (next.evidence.length === 0 && identityRef.current !== null) return;
        identityRef.current = next;
        setIdentity(next);
      };

      pushMessage({ id: nextId("u"), role: "user", content: question });
      setSteps([]);
      setError(null);
      setNotice(null);
      loadingRef.current = true;
      setLoading(true);

      const controller = new AbortController();
      abortRef.current = controller;

      let answered = false;
      /** 已给出"模型不支持工具调用"的可读提示（不再额外发请求，符合验收 #3） */
      let unsupportedNotified = false;

      try {
        const res = await startDiskChat(
          { sessionId, clientId: getClientId(), context, history, question },
          controller.signal,
        );
        if (seq !== seqRef.current) return;
        if (!res.ok) throw new Error(await readErrorResponse(res));
        if (!res.body) throw new Error("服务端未返回流式响应");

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const { events, remainingBuffer } = parseSSEFrames(buffer);
          buffer = remainingBuffer;

          for (const ev of events) {
            if (seq !== seqRef.current) {
              void reader.cancel().catch(() => undefined);
              return;
            }

            if (ev.eventType === "disk_activity") {
              const data = parseEventData<{ text: string }>(ev.eventData);
              if (data?.text) pushStep(data.text);
              continue;
            }

            if (ev.eventType === "disk_tool_call") {
              const call = parseEventData<DiskToolCallEvent>(ev.eventData);
              if (!call) continue;
              const outcome = await executeDiskTool(call.name, call.args);
              if (!outcome.ok) failLastStep();
              if (seq !== seqRef.current) return;
              // 回传失败不影响用户提问：后端会等超时后自行降级
              await submitDiskToolResult({
                sessionId,
                toolCallId: call.toolCallId,
                ok: outcome.ok,
                ...(outcome.ok ? { data: outcome.data } : { error: outcome.error }),
              }).catch((err: unknown) => {
                console.warn("[useDiskChat] 回传工具结果失败", err);
              });
              continue;
            }

            if (ev.eventType === "disk_final") {
              const data = parseEventData<DiskFinalEvent>(ev.eventData);
              if (!data) continue;
              pushMessage({ id: nextId("a"), role: "assistant", content: data.answer });
              applyIdentity(data.identity);
              finishSteps();
              answered = true;
              continue;
            }

            if (ev.eventType === "disk_error") {
              const data = parseEventData<{ message?: string; code?: string }>(ev.eventData);
              const message = data?.message ?? "AI 分析失败，请重试";
              // 依据结构化错误码判断，而不是匹配中文文案（文案改动不应影响分支）
              if (data?.code && UNSUPPORTED_CODES.has(data.code)) {
                setNotice(message);
                unsupportedNotified = true;
                continue;
              }
              throw new Error(message);
            }
          }
        }

        if (!answered && !unsupportedNotified && seq === seqRef.current) {
          setError("AI 未返回结果，请重试");
        }
        if (unsupportedNotified) finishSteps();
      } catch (err) {
        if (seq !== seqRef.current) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(err instanceof Error ? err.message : "对话失败，请重试");
        finishSteps();
      } finally {
        if (seq === seqRef.current) {
          loadingRef.current = false;
          setLoading(false);
          abortRef.current = null;
        }
      }
    },
    [context],
  );

  return { messages, steps, identity, loading, error, notice, send };
}
