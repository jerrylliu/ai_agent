import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

/**
 * 会话分组 store（前端本地持久化）
 *
 * 会话数据来自后端（GET /chat/sessions），分组关系仅保存在本地
 * localStorage（key: session-groups）——纯显示层聚合，不侵入
 * useChat 的会话 CRUD 与后端接口。
 */

/** 单个分组 */
export interface SessionGroup {
  /** 分组 ID（nanoid 风格随机串） */
  id: string;
  /** 分组名（用户自定义，可重命名） */
  name: string;
  /** 创建时间（毫秒时间戳，用于组排序） */
  createdAt: number;
}

interface SessionGroupState {
  /** 用户创建的所有分组 */
  groups: SessionGroup[];
  /** 会话 → 分组映射（未出现在 map 中的会话 = 未分组） */
  sessionGroupMap: Record<string, string>;
  /** 新建分组（返回生成 id，供移入会话用） */
  createGroup: (name: string) => string;
  /** 重命名分组 */
  renameGroup: (groupId: string, name: string) => void;
  /** 删除分组：组内会话自动回到"未分组" */
  deleteGroup: (groupId: string) => void;
  /** 把会话移入分组 */
  moveSessionToGroup: (sessionId: string, groupId: string) => void;
  /** 把会话移出分组（回到未分组） */
  removeSessionFromGroup: (sessionId: string) => void;
}/** 生成短随机 id（crypto 随机，避免引入额外依赖） */
function genGroupId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('');
}

export const useSessionGroupStore = create<SessionGroupState>()(
  persist(
    (set) => ({
      groups: [],
      sessionGroupMap: {},

      createGroup: (name) => {
        const id = genGroupId();
        set((s) => ({
          groups: [...s.groups, { id, name, createdAt: Date.now() }],
        }));
        return id;
      },

      renameGroup: (groupId, name) =>
        set((s) => ({
          groups: s.groups.map((g) => (g.id === groupId ? { ...g, name } : g)),
        })),

      deleteGroup: (groupId) =>
        set((s) => {
          const nextMap = { ...s.sessionGroupMap };
          for (const [sid, gid] of Object.entries(nextMap)) {
            if (gid === groupId) delete nextMap[sid];
          }
          return {
            groups: s.groups.filter((g) => g.id !== groupId),
            sessionGroupMap: nextMap,
          };
        }),

      moveSessionToGroup: (sessionId, groupId) =>
        set((s) => ({ sessionGroupMap: { ...s.sessionGroupMap, [sessionId]: groupId } })),

      removeSessionFromGroup: (sessionId) =>
        set((s) => {
          const nextMap = { ...s.sessionGroupMap };
          delete nextMap[sessionId];
          return { sessionGroupMap: nextMap };
        }),
    }),
    {
      name: 'session-groups',
      storage: createJSONStorage(() => localStorage),
    }
  )
);
