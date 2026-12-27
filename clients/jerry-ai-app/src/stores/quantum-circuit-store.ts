/**
 * 量子线路状态管理（Zustand）：三段历史栈 past / present / future
 *
 * 设计取舍（README 详述）：
 * - 撤销/重做用快照式历史栈而非命令模式：线路状态是纯数据，
 *   快照比命令更易序列化、Debug 和恢复到任意时间点；
 *   挤开/联动等复杂变更在动作内先算好完整新数组，一次提交一个快照，
 *   撤销一次即整体还原
 * - selectedGateId 不在快照里：选中态属于"视图状态"，undo 后如果
 *   选中的门已不存在，由 syncSelection 清理悬空引用
 * - run 产生的是"输出结果"而非线路变更，不进入历史栈
 */

import { create } from 'zustand';
import {
  type CircuitSnapshot,
  type GateInstance,
  type GateType,
  type RunParams,
  type RunResult,
  MAX_HISTORY,
} from '@/types/quantum';
import { resolveCollision, validatePlacement } from '@/lib/quantum/layout';
import { simulateCircuit } from '@/lib/quantum/simulate';

interface QuantumCircuitState {
  present: CircuitSnapshot;
  past: CircuitSnapshot[];
  future: CircuitSnapshot[];
  selectedGateId: string | null;
  /** 最近一次 Run 的结果（概率分布 / 态矢量 / 热力图三视图的数据源） */
  lastRun: { params: RunParams; result: RunResult } | null;

  addGate: (type: GateType, qubit: number, column: number) => void;
  /** 清空线路（AI 指令/快捷清空）：进入撤销历史，可 undo 整体还原 */
  clearCircuit: () => void;
  moveGate: (id: string, qubit: number, column: number) => void;
  deleteGate: (id: string) => void;
  selectGate: (id: string | null) => void;
  undo: () => void;
  redo: () => void;
  run: (params: RunParams) => void;
}

/** 稳定门 id：优先 crypto.randomUUID（现代浏览器/WebView 均支持），降级时间戳组合 */
function createGateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `g-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 深拷贝快照：历史栈各段之间不共享门对象引用，避免别名突变 */
function cloneSnapshot(s: CircuitSnapshot): CircuitSnapshot {
  return { gates: s.gates.map((g) => ({ ...g })) };
}

export const useQuantumCircuitStore = create<QuantumCircuitState>()(
  (set, get) => {
    /** 历史提交：旧 present 入 past（上限 MAX_HISTORY，FIFO 淘汰），future 清空 */
    const commit = (gates: GateInstance[]) => {
      const { present, past } = get();
      const nextPast = [...past, cloneSnapshot(present)];
      if (nextPast.length > MAX_HISTORY) nextPast.shift();
      set({ past: nextPast, present: { gates }, future: [] });
    };

    /** 撤销/重做后清理悬空选中：快照还原后选中的门可能已不存在 */
    const syncSelection = (snapshot: CircuitSnapshot) => {
      const { selectedGateId } = get();
      if (
        selectedGateId &&
        !snapshot.gates.some((g) => g.id === selectedGateId)
      ) {
        set({ selectedGateId: null });
      }
    };

    return {
      present: { gates: [] },
      past: [],
      future: [],
      selectedGateId: null,
      lastRun: null,

      addGate: (type, qubit, column) => {
        if (!validatePlacement(type, qubit, column)) return;
        const gate: GateInstance = { id: createGateId(), type, qubit, column };
        commit(resolveCollision(get().present.gates, gate));
        set({ selectedGateId: gate.id });
      },

      clearCircuit: () => {
        if (get().present.gates.length === 0) return;
        commit([]);
        set({ selectedGateId: null });
      },

      moveGate: (id, qubit, column) => {
        const gates = get().present.gates;
        const gate = gates.find((g) => g.id === id);
        if (!gate) return;
        // 原地放下不产生历史（拖动后没换格子 = 无意义操作）
        if (gate.qubit === qubit && gate.column === column) return;
        // CNOT 拖到无法容纳目标位的行等非法位置：忽略（画布会吸附回原位）
        if (!validatePlacement(gate.type, qubit, column)) return;
        commit(resolveCollision(gates, { ...gate, qubit, column }));
      },

      deleteGate: (id) => {
        const { present, selectedGateId } = get();
        if (!present.gates.some((g) => g.id === id)) return;
        commit(present.gates.filter((g) => g.id !== id));
        if (selectedGateId === id) set({ selectedGateId: null });
      },

      selectGate: (id) => set({ selectedGateId: id }),

      undo: () => {
        const { past, present, future } = get();
        if (past.length === 0) return;
        const prev = past[past.length - 1];
        set({
          past: past.slice(0, -1),
          present: prev,
          future: [cloneSnapshot(present), ...future],
        });
        syncSelection(prev);
      },

      redo: () => {
        const { past, present, future } = get();
        if (future.length === 0) return;
        const next = future[0];
        set({
          past: [...past, cloneSnapshot(present)],
          present: next,
          future: future.slice(1),
        });
        syncSelection(next);
      },

      run: (params) => {
        const result = simulateCircuit(get().present.gates, params);
        set({ lastRun: { params, result } });
      },
    };
  },
);
