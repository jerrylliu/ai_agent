/**
 * layout 纯函数测试：坐标换算、放置校验、冲突自动挤开（含 CNOT 双行与边界级联）
 */
import { describe, expect, it } from 'vitest';
import {
  type GateInstance,
  MAX_COLUMNS,
  NUM_QUBITS,
} from '@/types/quantum';
import {
  gateRows,
  posToQubitColumn,
  qubitColumnToPos,
  resolveCollision,
  validatePlacement,
} from './layout';

function gate(
  id: string,
  type: GateInstance['type'],
  qubit: number,
  column: number,
): GateInstance {
  return { id, type, qubit, column };
}

describe('坐标换算', () => {
  it('qubitColumnToPos / posToQubitColumn 往返一致', () => {
    for (let q = 0; q < NUM_QUBITS; q++) {
      for (let c = 0; c < MAX_COLUMNS; c++) {
        const pos = qubitColumnToPos(q, c);
        expect(posToQubitColumn(pos.x, pos.y)).toEqual({ qubit: q, column: c });
      }
    }
  });

  it('posToQubitColumn 越界坐标钳制到网格范围内', () => {
    expect(posToQubitColumn(-9999, -9999)).toEqual({ qubit: 0, column: 0 });
    const far = qubitColumnToPos(NUM_QUBITS - 1, MAX_COLUMNS - 1);
    expect(posToQubitColumn(far.x + 9999, far.y + 9999)).toEqual({
      qubit: NUM_QUBITS - 1,
      column: MAX_COLUMNS - 1,
    });
  });

  it('自由拖动的坐标吸附到最近格子', () => {
    const pos = qubitColumnToPos(1, 3);
    // 偏移半格以内仍吸附到 (1, 3)
    expect(posToQubitColumn(pos.x + 20, pos.y - 20)).toEqual({
      qubit: 1,
      column: 3,
    });
  });
});

describe('gateRows', () => {
  it('普通门占 1 行，CNOT 占控制位与目标位 2 行', () => {
    expect(gateRows({ type: 'H', qubit: 1 })).toEqual([1]);
    expect(gateRows({ type: 'CNOT', qubit: 0 })).toEqual([0, 1]);
  });
});

describe('validatePlacement', () => {
  it('CNOT 落在最后一条线（无目标位）非法', () => {
    expect(validatePlacement('CNOT', NUM_QUBITS - 1, 0)).toBe(false);
    expect(validatePlacement('CNOT', NUM_QUBITS - 2, 0)).toBe(true);
  });

  it('普通门允许任意合法行，列越界非法', () => {
    expect(validatePlacement('H', NUM_QUBITS - 1, 0)).toBe(true);
    expect(validatePlacement('H', 0, -1)).toBe(false);
    expect(validatePlacement('H', 0, MAX_COLUMNS)).toBe(false);
  });
});

describe('resolveCollision（冲突自动挤开）', () => {
  it('目标格空闲时既有门不动', () => {
    const result = resolveCollision([gate('a', 'H', 0, 0)], {
      id: 'b',
      type: 'X',
      qubit: 0,
      column: 2,
    });
    expect(result.map((g) => g.column)).toEqual([0, 2]);
  });

  it('目标格被占时既有门右移一格，新门落在目标格', () => {
    const result = resolveCollision([gate('a', 'H', 0, 2)], {
      id: 'b',
      type: 'X',
      qubit: 0,
      column: 2,
    });
    const a = result.find((g) => g.id === 'a')!;
    const b = result.find((g) => g.id === 'b')!;
    expect(b.column).toBe(2);
    expect(a.column).toBe(3);
  });

  it('连续占用级联挤开：一串门依次右移', () => {
    const result = resolveCollision(
      [gate('a', 'H', 0, 2), gate('b', 'X', 0, 3), gate('c', 'Y', 0, 4)],
      { id: 'n', type: 'Z', qubit: 0, column: 2 },
    );
    expect(result.find((g) => g.id === 'a')!.column).toBe(3);
    expect(result.find((g) => g.id === 'b')!.column).toBe(4);
    expect(result.find((g) => g.id === 'c')!.column).toBe(5);
    expect(result.find((g) => g.id === 'n')!.column).toBe(2);
  });

  it('CNOT 占两行：单比特门放在其目标位行也会把 CNOT 挤开', () => {
    const cnot = gate('cn', 'CNOT', 0, 1); // 占 q0/q1 两行
    const result = resolveCollision([cnot], {
      id: 'h',
      type: 'H',
      qubit: 1, // CNOT 的目标位行
      column: 1,
    });
    expect(result.find((g) => g.id === 'cn')!.column).toBe(2);
    expect(result.find((g) => g.id === 'h')!.column).toBe(1);
  });

  it('挤开与移动共用同一函数：移动门到被占格时同样挤开且原门不含自身', () => {
    // 移动 a 到 b 的格子：b 被挤开，a 落位（a 的旧位置不会残留）
    const result = resolveCollision(
      [gate('a', 'H', 0, 0), gate('b', 'X', 0, 2)],
      { id: 'a', type: 'H', qubit: 0, column: 2 },
    );
    expect(result).toHaveLength(2);
    expect(result.find((g) => g.id === 'a')!.column).toBe(2);
    expect(result.find((g) => g.id === 'b')!.column).toBe(3);
  });

  it('边界：挤开级联超出最后一列的门被移除', () => {
    const last = MAX_COLUMNS - 1;
    const result = resolveCollision(
      [gate('a', 'H', 0, last)],
      { id: 'n', type: 'X', qubit: 0, column: last },
    );
    // a 被挤出最后一列移除，n 落位
    expect(result.map((g) => g.id)).toEqual(['n']);
  });

  it('原数组不被修改（纯函数）', () => {
    const original = [gate('a', 'H', 0, 2)];
    const frozen = JSON.parse(JSON.stringify(original)) as GateInstance[];
    resolveCollision(original, { id: 'n', type: 'X', qubit: 0, column: 2 });
    expect(original).toEqual(frozen);
  });
});
