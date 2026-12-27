/**
 * 块级 nodeId 工具（plan 5.3 blockId 持久化）
 *
 * nodeId 是"编辑器块的稳定 ID"：导入链路在生成 contentJson 时同步分配
 * （contentText 与 contentJson 的共同源头约束），随编辑器保存持久化；
 * 入库分块按块对齐记录 node_id 元数据，引用定位据此实现坐标化找块
 * （nodeId → chunkIndex 缺失时的内容搜索 → 诚实降级，见 plan 5.0 机制）。
 *
 * 独立成模块的原因：markdown-to-tiptap 与 html-to-tiptap 存在既有依赖
 * （parseHtmlTable），若任一方反向引用对方会形成循环 import——三个导入
 * 路径（markdown / html / sheet）统一从本模块取工具，依赖单向。
 */

import { randomUUID } from 'crypto';
import { tableRowToCsvText } from './content-text.js';

/** 宽松节点形状（与 markdown-to-tiptap 的 TiptapNode 同构） */
type TiptapNode = Record<string, any>;

/** 需要 nodeId 的节点类型（前端 NodeId 扩展 addGlobalAttributes 同名单一事实来源） */
export const NODE_ID_ATTR_TYPES = [
  'paragraph',
  'heading',
  'blockquote',
  'codeBlock',
  'listItem',
  'taskItem',
  'tableRow',
] as const;

/** 块列表条目（入库分块 ↔ 编辑器块对齐用） */
export interface BlockNodeRef {
  /** 稳定块 ID（contentJson 节点 attr nodeId，随保存持久化） */
  nodeId: string;
  /**
   * 块文本。tableRow = CSV 行（escapeCsvCell 转义 + 逗号连接，与
   * content-text.ts 的 contentText 行序列化同一实现）——入库文本行与块文本
   * 逐字一致，nodeId 匹配（matchChildChunkToBlocks / 条目化分段）靠它。
   * 其余 = 递归 textContent。
   */
  text: string;
  /** 块来源类型：'table-row' = 表格行（分块侧按它筛出表格行条目） */
  kind?: 'table-row';
}

/**
 * 生成块级 nodeId（`n` + 12 位 hex）：服务端导入链路与前端编辑器事务层
 * 共用同一 id 空间（均为随机 id，仅要求全局唯一，无碰撞即可互认）。
 */
export function generateNodeId(): string {
  return `n${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/**
 * 为 contentJson 注入块级 nodeId（plan 5.3 核心约束：nodeId 产生在
 * contentText 与 contentJson 的共同源头——导入转换器就是那个源头）：
 * - 顶层 textblock（段落/标题/引用/代码块等）逐个赋 id；
 * - list 内 listItem/taskItem 逐项赋 id（前端 extractText 把 listItem 当
 *   独立块提取，入库子块与 listItem 一一对应）；
 * - table 内 tableRow 逐行赋 id（表格行子块 ↔ 行节点，INV-4 整行高亮的
 *   nodeId 通道）；
 * - image 跳过（图片定位走 imageIndex 通道，见 plan 5.0 机制说明）。
 * 已有 nodeId 的节点保留不动（重新转换不漂移已有 id；前端编辑器事务层
 * 生成的 id 在保存→重新导入场景下也不被覆盖）。
 */
export function assignNodeIds(json: unknown): void {
  if (
    typeof json !== 'object' ||
    json === null ||
    !Array.isArray((json as TiptapNode).content)
  ) {
    return;
  }
  const walkBlock = (node: TiptapNode): void => {
    if (!node.attrs) node.attrs = {};
    if (!node.attrs.nodeId) node.attrs.nodeId = generateNodeId();
  };
  for (const node of (json as TiptapNode).content as TiptapNode[]) {
    if (node.type === 'table') {
      for (const row of node.content ?? []) {
        if (row.type === 'tableRow') walkBlock(row);
      }
      continue;
    }
    if (node.type === 'bulletList' || node.type === 'orderedList') {
      for (const item of node.content ?? []) {
        if (item.type === 'listItem' || item.type === 'taskItem') {
          walkBlock(item);
          // 任务项内嵌套段落不单独赋 id：列表项整体已是入库/引用的最小
          // 单位，块列表与 contentText 提取保持同构
        }
      }
      continue;
    }
    if (NODE_ID_ATTR_TYPES.includes(node.type)) walkBlock(node);
  }
}

/** 递归收集节点纯文本（与前端 extractText 文本口径一致，不含块间换行） */
function collectJsonText(node: TiptapNode): string {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return String(node.text ?? '');
  const parts: string[] = [];
  for (const child of node.content ?? []) parts.push(collectJsonText(child));
  return parts.join('');
}

/**
 * 从 contentJson 提取块列表（nodeId + 块文本），供入库分块对齐
 * （vector-crud.addDocuments 的 blockNodes 参数）。
 * 文本口径与前端 buildContentText 对齐：
 * - tableRow = CSV 行（escapeCsvCell 转义 + 逗号连接，content-text.ts 同一实现，
 *   与 contentText 的表格行文本逐字同源）；
 * - listItem/taskItem 各自成块（extractText 的块级换行单位）；
 * - image 跳过（无定位语义，图片描述块走 image_source_index）。
 * 无 nodeId 的块不出现在列表中（存量块不参与 nodeId 匹配，引用定位走
 * 内容搜索兜底——存量兼容，见 plan 5.3）。
 */
export function extractBlockNodes(json: unknown): BlockNodeRef[] {
  const blocks: BlockNodeRef[] = [];
  if (
    typeof json !== 'object' ||
    json === null ||
    !Array.isArray((json as TiptapNode).content)
  ) {
    return blocks;
  }
  for (const node of (json as TiptapNode).content as TiptapNode[]) {
    // 容器节点（table/list 自身无 nodeId）不能提前跳过——它们的子块
    // （tableRow/listItem）才是 nodeId 的持有者，必须先分支再检查 id
    if (node.type === 'table') {
      for (const row of node.content ?? []) {
        if (row.type !== 'tableRow') continue;
        const rowId = row?.attrs?.nodeId;
        if (typeof rowId !== 'string' || !rowId) continue;
        // 行文本 = CSV 序列化（与 contentText 行文本同一实现，逐字同源）
        blocks.push({
          nodeId: rowId,
          text: tableRowToCsvText(row),
          kind: 'table-row',
        });
      }
      continue;
    }
    if (node.type === 'bulletList' || node.type === 'orderedList') {
      for (const item of node.content ?? []) {
        const itemId = item?.attrs?.nodeId;
        if (typeof itemId !== 'string' || !itemId) continue;
        blocks.push({ nodeId: itemId, text: collectJsonText(item) });
      }
      continue;
    }
    if (node.type === 'image') continue;
    const nodeId = node?.attrs?.nodeId;
    if (typeof nodeId !== 'string' || !nodeId) continue;
    blocks.push({ nodeId, text: collectJsonText(node) });
  }
  return blocks;
}
