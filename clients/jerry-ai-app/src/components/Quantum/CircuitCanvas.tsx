/**
 * CircuitCanvas - 拖拽式线路画布（React Flow 受控封装）
 *
 * 核心设计：
 * 1. 逻辑坐标 (qubit, column) 是唯一真相源；RF 节点 position 只是派生投影，
 *    拖动结束后吸附取整回格子（onNodeDragStop → store）
 * 2. 节点对象按 id 缓存：store 变更时只重建受影响门的节点对象，
 *    未变更的门保持对象引用不变 → React.memo 跳过重渲染（局部重渲染）
 * 3. 拖拽中的视觉预览走 NodeChangeset.applyTo（v13 受控模式），
 *    未变更节点引用不变；selection 真相源是 store，undo/redo 由 syncNodes 校正
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type React from 'react';
import {
  Background,
  ReactFlow,
  type Edge,
  type Node,
  type NodeChangeset,
  type NodeTypes,
  useReactFlow,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useQuantumCircuitStore } from '@/stores/quantum-circuit-store';
import {
  GATE_TYPES,
  GATE_DND_MIME,
  NUM_QUBITS,
  type GateInstance,
  type GateType,
} from '@/types/quantum';
import {
  CELL_H,
  GRID_WIDTH,
  ORIGIN_X,
  ORIGIN_Y,
  posToQubitColumn,
  qubitColumnToPos,
} from '@/lib/quantum/layout';
import { GateNode, type GateNodeData } from './nodes/GateNode';
import { CnotControlNode, CnotTargetNode } from './nodes/CnotNodes';
import { LaneLabelNode, LaneRowNode } from './nodes/LaneNodes';

const nodeTypes: NodeTypes = {
  gate: GateNode,
  cnotControl: CnotControlNode,
  cnotTarget: CnotTargetNode,
  laneRow: LaneRowNode,
  laneLabel: LaneLabelNode,
};

/** CNOT 的一个门实例派生出两个节点（控制点/目标点），node id 带 ::c/::t 后缀 */
interface NodeSpec {
  nodeId: string;
  nodeType: 'gate' | 'cnotControl' | 'cnotTarget';
  qubit: number;
  column: number;
  gateId: string;
}

function gateToNodeSpecs(g: GateInstance): NodeSpec[] {
  if (g.type === 'CNOT') {
    return [
      { nodeId: `${g.id}::c`, nodeType: 'cnotControl', qubit: g.qubit, column: g.column, gateId: g.id },
      { nodeId: `${g.id}::t`, nodeType: 'cnotTarget', qubit: g.qubit + 1, column: g.column, gateId: g.id },
    ];
  }
  return [
    { nodeId: g.id, nodeType: 'gate', qubit: g.qubit, column: g.column, gateId: g.id },
  ];
}

/** 静态背景节点（qubit 线 + 行标签）模块级缓存：引用永远稳定 */
const STATIC_NODES: Node[] = (() => {
  const nodes: Node[] = [];
  for (let q = 0; q < NUM_QUBITS; q++) {
    nodes.push({
      id: `lane-row-${q}`,
      type: 'laneRow',
      position: { x: 0, y: ORIGIN_Y + q * CELL_H },
      data: {},
      draggable: false,
      selectable: false,
      deletable: false,
      style: { width: GRID_WIDTH, height: CELL_H },
    });
    nodes.push({
      id: `lane-label-${q}`,
      type: 'laneLabel',
      // +28 = (CELL_H - 标签高度) / 2，与门节点一致的格内垂直居中
      position: { x: ORIGIN_X - 64, y: ORIGIN_Y + q * CELL_H + 28 },
      data: { label: `q${q}` },
      draggable: false,
      selectable: false,
      deletable: false,
    });
  }
  return nodes;
})();

function getGateId(node: Node): string {
  return (node.data as GateNodeData).gateId;
}

export function CircuitCanvas() {
  const gates = useQuantumCircuitStore((s) => s.present.gates);
  const selectedGateId = useQuantumCircuitStore((s) => s.selectedGateId);
  const addGate = useQuantumCircuitStore((s) => s.addGate);
  const moveGate = useQuantumCircuitStore((s) => s.moveGate);
  const selectGate = useQuantumCircuitStore((s) => s.selectGate);
  const deleteGate = useQuantumCircuitStore((s) => s.deleteGate);
  const { screenToFlowPosition } = useReactFlow();

  const nodeCacheRef = useRef(new Map<string, Node>());
  const [nodes, setNodes] = useState<Node[]>(STATIC_NODES);
  const [menu, setMenu] = useState<{ x: number; y: number; gateId: string } | null>(
    null,
  );

  /** 从 store 同步节点（按 id 缓存，未变更的门保持对象引用稳定） */
  const syncNodes = useCallback(() => {
    const { present, selectedGateId: selected } = useQuantumCircuitStore.getState();
    setNodes(() => {
      const cache = nodeCacheRef.current;
      const liveIds = new Set<string>();
      const dynNodes = present.gates.flatMap((g): Node[] => {
        return gateToNodeSpecs(g).map((spec) => {
          liveIds.add(spec.nodeId);
          const pos = qubitColumnToPos(spec.qubit, spec.column);
          const isSelected = spec.gateId === selected;
          const cached = cache.get(spec.nodeId);
          if (
            cached &&
            cached.position.x === pos.x &&
            cached.position.y === pos.y &&
            cached.selected === isSelected
          ) {
            return cached;
          }
          const node: Node = {
            id: spec.nodeId,
            type: spec.nodeType,
            position: pos,
            selected: isSelected,
            draggable: true,
            deletable: false,
            data: { gateId: spec.gateId },
          };
          cache.set(spec.nodeId, node);
          return node;
        });
      });
      for (const id of [...cache.keys()]) {
        if (!liveIds.has(id)) cache.delete(id);
      }
      return [...STATIC_NODES, ...dynNodes];
    });
  }, []);

  useEffect(() => {
    syncNodes();
  }, [gates, selectedGateId, syncNodes]);

  /** CNOT 内部连线：控制点 → 目标点（不可选中/删除，随节点派生） */
  const edges = useMemo<Edge[]>(
    () =>
      gates
        .filter((g) => g.type === 'CNOT')
        .map((g) => ({
          id: `e-${g.id}`,
          source: `${g.id}::c`,
          sourceHandle: 'c',
          target: `${g.id}::t`,
          targetHandle: 't',
          type: 'straight',
          selectable: false,
          deletable: false,
          style: { stroke: '#8b5cf6', strokeWidth: 2 },
        })),
    [gates],
  );

  /**
   * 拖拽预览（v13 受控模式）：把 RF 产生的变更套用到本地 nodes。
   * applyTo 保持未变更节点对象引用不变 → 其他门的 React.memo 跳过重渲染；
   * selection/dimension 变化一并应用无害——选中真相源仍是 store，undo/redo
   * 时由 syncNodes 重建校正
   *
   * 变更后的节点对象必须写回缓存：RF 量测会给节点写入 width/height，
   * 若缓存仍是无尺寸的旧对象，下次 syncNodes 会把内部尺寸重置为 0 →
   * RF 重新量测 → 全场重渲染死循环（0↔72 震荡）
   */
  const onNodesChange = useCallback((changes: NodeChangeset<Node>) => {
    setNodes((nds) => {
      const next = changes.applyTo(nds);
      const cache = nodeCacheRef.current;
      for (const n of next) {
        if (cache.has(n.id)) cache.set(n.id, n);
      }
      return next;
    });
  }, []);

  /** 拖动结束：吸附取整回逻辑格子并提交历史；无变更时强制吸附回原位 */
  const onNodeDragStop = useCallback(
    (_event: unknown, node: Node) => {
      const { qubit, column } = posToQubitColumn(
        node.position.x,
        node.position.y,
      );
      moveGate(getGateId(node), qubit, column);
      syncNodes();
    },
    [moveGate, syncNodes],
  );

  const onNodeClick = useCallback(
    (_event: unknown, node: Node) => {
      selectGate(getGateId(node));
    },
    [selectGate],
  );

  const onPaneClick = useCallback(() => {
    selectGate(null);
    setMenu(null);
  }, [selectGate]);

  /** 右键菜单：选中该门并弹出"删除" */
  const onNodeContextMenu = useCallback(
    (event: React.MouseEvent, node: Node) => {
      event.preventDefault();
      const gateId = getGateId(node);
      selectGate(gateId);
      setMenu({ x: event.clientX, y: event.clientY, gateId });
    },
    [selectGate],
  );

  /**
   * 拖放入线（HTML5 DnD）：挂在捕获阶段监听。
   * 不能用 ReactFlow 的 onDrop/onDragOver props——React Flow 内部节点层会
   * 拦截冒泡阶段的 dragover/drop，导致"拖到已占格子"时 drop 永远不触发，
   * 自动挤开失效。capture listener 最先执行，任何内部元素都拦不住。
   */
  const wrapperRef = useRef<HTMLDivElement>(null);
  const dropStateRef = useRef({ addGate, screenToFlowPosition });
  // render 期间同步最新回调进 ref：capture listener 闭包只挂一次，
  // 通过 ref 读取实时回调，避免 effect 反复重挂（与 useRenderCount 同理是设计本体）
  // eslint-disable-next-line react-hooks/refs
  dropStateRef.current = { addGate, screenToFlowPosition };

  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;
    const onDragOverCapture = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };
    const onDropCapture = (e: DragEvent) => {
      e.preventDefault();
      const raw = e.dataTransfer?.getData(GATE_DND_MIME);
      if (!raw || !(GATE_TYPES as string[]).includes(raw)) return;
      const type = raw as GateType;
      const pos = dropStateRef.current.screenToFlowPosition({
        x: e.clientX,
        y: e.clientY,
      });
      const { qubit, column } = posToQubitColumn(pos.x, pos.y);
      // CNOT 拖到底线时向上钳制一行，保证目标位（qubit+1）存在
      const q = type === 'CNOT' ? Math.min(qubit, NUM_QUBITS - 2) : qubit;
      dropStateRef.current.addGate(type, q, column);
    };
    el.addEventListener('dragover', onDragOverCapture, true);
    el.addEventListener('drop', onDropCapture, true);
    return () => {
      el.removeEventListener('dragover', onDragOverCapture, true);
      el.removeEventListener('drop', onDropCapture, true);
    };
  }, []);

  return (
    <div ref={wrapperRef} className="relative h-full w-full">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onNodeDragStop={onNodeDragStop}
        onNodeClick={onNodeClick}
        onNodeContextMenu={onNodeContextMenu}
        onPaneClick={onPaneClick}
        nodesConnectable={false}
        deleteKeyCode={null}
        fitView
        fitViewOptions={{ padding: 0.15 }}
        minZoom={0.2}
        maxZoom={1.5}
      >
        <Background gap={16} />
      </ReactFlow>

      {menu && (
        <>
          {/* 全屏透明遮罩：点击/右键任意处关闭菜单 */}
          <div
            className="fixed inset-0 z-40"
            onClick={() => setMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu(null);
            }}
          />
          <div
            className="fixed z-50 rounded-md border border-slate-200 bg-card py-1 shadow-lg dark:border-slate-600"
            style={{ left: menu.x, top: menu.y }}
          >
            <button
              type="button"
              className="block w-full px-4 py-1.5 text-left text-sm text-red-600 hover:bg-muted dark:text-red-400"
              onClick={() => {
                deleteGate(menu.gateId);
                setMenu(null);
              }}
            >
              删除
            </button>
          </div>
        </>
      )}
    </div>
  );
}
