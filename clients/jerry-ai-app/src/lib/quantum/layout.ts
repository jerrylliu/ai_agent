/**
 * 线路布局纯函数：逻辑坐标 ↔ 像素坐标换算、格子占用检查、冲突自动挤开
 *
 * 设计要点：
 * - store 里的门只存 (qubit, column)，像素坐标由本模块派生——
 *   撤销/重做 = 替换纯数据快照，不回放任何坐标运算
 * - 挤开（resolveCollision）在纯函数内级联完成，调用方把结果作为
 *   "一个历史快照"提交，因此撤销一次即可整体还原，不产生多步残留
 */

import {
  type GateInstance,
  type GateType,
  MAX_COLUMNS,
  NUM_QUBITS,
} from '@/types/quantum';

// ==================== 网格像素常量 ====================

/** 单格宽度（像素） */
export const CELL_W = 72;
/** 单格高度（像素），即 qubit 行距 */
export const CELL_H = 72;
/** 画布网格原点 X（左侧留出 qubit 标签区） */
export const ORIGIN_X = 96;
/** 画布网格原点 Y（顶部留出工具条间距） */
export const ORIGIN_Y = 48;
/** 网格总宽度（供 lane 背景节点使用） */
export const GRID_WIDTH = ORIGIN_X + MAX_COLUMNS * CELL_W + 24;
/** 网格总高度 */
export const GRID_HEIGHT = ORIGIN_Y + NUM_QUBITS * CELL_H + 24;

// ==================== 坐标换算 ====================

/** 逻辑坐标 → React Flow 像素坐标 */
export function qubitColumnToPos(qubit: number, column: number): { x: number; y: number } {
  return { x: ORIGIN_X + column * CELL_W, y: ORIGIN_Y + qubit * CELL_H };
}

/** 像素坐标 → 最近的逻辑坐标（越界自动钳制到网格范围内） */
export function posToQubitColumn(x: number, y: number): { qubit: number; column: number } {
  const column = clamp(Math.round((x - ORIGIN_X) / CELL_W), 0, MAX_COLUMNS - 1);
  const qubit = clamp(Math.round((y - ORIGIN_Y) / CELL_H), 0, NUM_QUBITS - 1);
  return { qubit, column };
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

// ==================== 门占据的行 ====================

/** 门占据的 qubit 行：普通门占 1 行，CNOT 占控制位与目标位 2 行 */
export function gateRows(gate: Pick<GateInstance, 'type' | 'qubit'>): number[] {
  return gate.type === 'CNOT' ? [gate.qubit, gate.qubit + 1] : [gate.qubit];
}

// ==================== 放置校验 ====================

/**
 * 放置合法性：列在网格范围内；CNOT 的目标位（qubit+1）必须存在，
 * 即 CNOT 不允许落在最后一条线（q2）上
 */
export function validatePlacement(type: GateType, qubit: number, column: number): boolean {
  if (column < 0 || column >= MAX_COLUMNS) return false;
  if (type === 'CNOT') return qubit >= 0 && qubit <= NUM_QUBITS - 2;
  return qubit >= 0 && qubit <= NUM_QUBITS - 1;
}

// ==================== 冲突自动挤开 ====================

/**
 * 从 (rows, column) 起把占住该格的门右移一格（级联）：
 * 先递归为它腾出下一格，再移动它自身；被挤出最后一列的门从线路上移除。
 * 移除是"挤开级联"的兜底边界——正常编辑（3 线 × 16 列）几乎不会触发。
 *
 * clone-on-write：只对真正被挤动（或移除）的门生成新对象，
 * 未受影响的门保持原引用——GateNode 按 id 订阅门对象，引用不变即不重渲染，
 * 这是"拖动门 A 时门 B/C 徽标不动"（局部重渲染）的 store 层前提
 */
function shiftOccupant(
  gates: GateInstance[],
  rows: number[],
  column: number,
): void {
  const idx = gates.findIndex(
    (g) => g.column === column && gateRows(g).some((r) => rows.includes(r)),
  );
  if (idx === -1) return;
  const occupant = { ...gates[idx] };
  gates[idx] = occupant;
  shiftOccupant(gates, gateRows(occupant), occupant.column + 1);
  if (occupant.column + 1 >= MAX_COLUMNS) {
    // 级联删除可能移动了数组索引，按对象身份重新定位后再移除
    gates.splice(gates.indexOf(occupant), 1);
  } else {
    occupant.column += 1;
  }
}

/**
 * 冲突自动挤开：返回包含 incoming 的完整新门数组（原数组不被修改）。
 * 规则：同 (qubit, column) 只允许一个门；新门落在已占格子时，
 * 从冲突列起把既有门依次右移，直到腾出空位。
 *
 * clone-on-write：结果数组是新数组，但其中未被挤动的门对象与入参共享引用；
 * 只有 incoming 与被挤开的门是新对象——保证一次提交只重渲染受影响的门
 */
export function resolveCollision(
  gates: GateInstance[],
  incoming: { id: string; type: GateType; qubit: number; column: number },
): GateInstance[] {
  const result = gates.filter((g) => g.id !== incoming.id);
  shiftOccupant(result, gateRows(incoming), incoming.column);
  result.push({ ...incoming });
  return result;
}
