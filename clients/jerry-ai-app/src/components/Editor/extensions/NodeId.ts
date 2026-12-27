/**
 * NodeId - 块级节点稳定 ID 扩展（plan 5.3 blockId 持久化）
 *
 * 目标：让引用定位变成纯坐标查找（nodeId + 块内偏移），文本搜索退役为
 * 跨版本兜底。编辑器块的 nodeId 是"找块"的首选坐标——文档编辑（块增删）
 * 不影响其他块的 id，定位与"内容是否逐字相等""序号是否漂移"彻底解耦。
 *
 * 职责一：schema attrs 声明（plan 5.3 第 6 条）
 *   ProseMirror 默认丢弃未声明的 attr——不在 schema 里声明 nodeId，
 *   服务端导入链路写入 contentJson 的 nodeId 会在 setContent 时被全部
 *   剥掉，"注入 attr 能持久化"就无从谈起。用 addGlobalAttributes 给
 *   段落/标题/引用/代码块/列表项/表格行统一声明（与服务端
 *   block-nodes.NODE_ID_ATTR_TYPES 同名单一事实来源）。
 *
 * 职责二：ProseMirror 编辑操作的 nodeId 继承规则（plan 5.3 第 5 条）
 *   - split（回车拆块）→ 原块保留 nodeId，拆出的新块生成新 id；
 *   - join（删除合并）→ 保留被保留块（前块）的 nodeId（ProseMirror 默认
 *     行为即如此，无需干预；被删块的 id 随块消失）；
 *   - 粘贴/替换块级片段 → 粘贴进来的副本生成新 id；
 *   - 纯文本输入/行内粘贴 → 不触碰（无新块产生）。
 *   附带收益：加载存量文档（setContent 全量替换）时全量补发 id——用户
 *   编辑保存后存量文档自动获得 nodeId，下次发布入库即生效（plan"存量
 *   兼容"的零成本迁移路径）。
 *
 * 实现说明（为什么按"全文档对账"而不是按 step 类型分支）：
 *   当前 prosemirror-transform 的 SplitStep 在运行时并不输出 stepType='split'
 *   （1.12 里 split 被实现为带 structure 标记的 ReplaceStep），且拆块/粘贴
 *   的 copy 会**保留原节点的 attrs**——即拆出的后半块、粘贴的副本都天然带有
 *   原块的 nodeId，仅按"缺 id 才补发"会出现同文档两个块共用一个 id（定位
 *   必错）。因此继承规则统一表达为一条更强的不变量：
 *     每次文档变化后，所有目标块都必须有 nodeId 且全文档唯一。
 *   实现说明（为什么按"全文档对账"而不是按 step 类型分支）：
 *   当前 prosemirror-transform 的 SplitStep 在运行时并不输出 stepType='split'
 *   （1.12 里 split 被实现为带 structure 标记的 ReplaceStep），且拆块/粘贴
 *   的 copy 会**保留原节点的 attrs**——即拆出的后半块、粘贴的副本都天然带有
 *   原块的 nodeId，仅按"缺 id 才补发"会出现同文档两个块共用一个 id（定位
 *   必错）。因此继承规则统一表达为一条更强的不变量：
 *     每次文档变化后，所有目标块都必须有 nodeId 且全文档唯一。
 *
 *   重复 id 的归属裁决（谁保留、谁换号）以**旧文档**为参照，而不是"文档序
 *   首次出现"：把（可能改过内容的）副本粘贴到原块上方时，文档序首次出现的
 *   是副本，按文档序裁决会让副本顶替原 id、原块反被换号——已有引用指向的
 *   nodeId 就会解析到改过的副本上（错块高亮）。以"块内容与旧文档中该 id 的
 *   内容一致"判定原块才与 plan 5.3"粘贴 → 副本拿新 id"的语义一致：
 *     - 重复组内有块内容 === 旧内容 → 该块保留 id，其余换新号；
 *     - 无一匹配（如拆块后两半都只是原块的片段）→ 组内首块保留，其余换新号
 *       （与"split 原块保留"的预期一致：前块即原块的延续）；
 *     - 旧文档中无该 id（加载含重复 id 的坏数据）→ 组内首块保留，其余换新号；
 *     - 内容完全相同的副本（未修改即粘贴）无法消歧 → 首块保留，但两块内容
 *       一致，引用落在哪一块都命中相同文本，无定位歧义。
 *   缺失 id 的块（新插入/存量加载）直接发新号。纯文本输入无缺失无重复 →
 *   不产生事务。
 */

import { Extension } from '@tiptap/react';
import { Plugin } from '@tiptap/pm/state';
import type { Node as PMNode } from '@tiptap/pm/model';

/** nodeId 参与定位的块级节点类型（与服务端 NODE_ID_ATTR_TYPES 同名单一事实来源） */
const NODE_ID_ATTR_TYPES = [
  'paragraph',
  'heading',
  'blockquote',
  'codeBlock',
  'listItem',
  'taskItem',
  'tableRow',
];

/** 生成块级 nodeId（与服务端 block-nodes.generateNodeId 同格式，共用 id 空间） */
function generateNodeId(): string {
  return `n${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export const NodeId = Extension.create({
  name: 'nodeId',

  addGlobalAttributes() {
    return [
      {
        types: NODE_ID_ATTR_TYPES,
        attributes: {
          nodeId: {
            default: null,
            parseHTML: (element: HTMLElement) =>
              element.getAttribute('data-node-id'),
            renderHTML: (attributes: Record<string, unknown>) =>
              typeof attributes.nodeId === 'string' && attributes.nodeId
                ? { 'data-node-id': attributes.nodeId }
                : {},
          },
        },
      },
    ];
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction(transactions, oldState, newState) {
          // 只处理真实文档变化（selection/ui 事务跳过）
          if (!transactions.some((t) => t.docChanged)) return;

          /** 同一 nodeId 的节点组（按文档序收集，组内多于一个即为重复） */
          const groups = new Map<string, Array<{ pos: number; node: PMNode }>>();
          /** 缺失 id 的目标块（新插入块/存量块） */
          const missing: Array<{ pos: number; node: PMNode }> = [];

          newState.doc.descendants((node: PMNode, pos: number) => {
            if (!NODE_ID_ATTR_TYPES.includes(node.type.name)) return true;
            const nodeId = node.attrs.nodeId;
            if (typeof nodeId === 'string' && nodeId) {
              const group = groups.get(nodeId);
              if (group) group.push({ pos, node });
              else groups.set(nodeId, [{ pos, node }]);
            } else {
              missing.push({ pos, node });
            }
            return true;
          });

          const duplicated = [...groups.entries()].filter(
            ([, group]) => group.length > 1,
          );
          if (missing.length === 0 && duplicated.length === 0) return;

          // 消歧参照：旧文档中该 id 原块的内容。仅存在重复 id 时才遍历旧文档，
          // 纯文本输入等常规编辑零额外开销
          const oldContentById = new Map<string, string>();
          if (duplicated.length > 0) {
            const dupIds = new Set(duplicated.map(([id]) => id));
            oldState.doc.descendants((node: PMNode) => {
              if (!NODE_ID_ATTR_TYPES.includes(node.type.name)) return true;
              const id = node.attrs.nodeId;
              if (
                typeof id === 'string' &&
                dupIds.has(id) &&
                !oldContentById.has(id)
              ) {
                oldContentById.set(id, node.textContent);
              }
              return true;
            });
          }

          const tr = newState.tr;
          // 缺失 id（新插入块/存量块）→ 发新号
          for (const { pos, node } of missing) {
            tr.setNodeMarkup(pos, undefined, {
              ...node.attrs,
              nodeId: generateNodeId(),
            });
          }
          // 重复组消歧：内容与旧文档一致的首个节点视为原块保留 id，其余换新号；
          // 无一匹配（拆块两半都只是片段）或旧文档无该 id（坏数据）→ 组内首块
          // 保留。setNodeMarkup 不改变文档大小，批量赋值位置不漂移
          for (const [id, group] of duplicated) {
            const oldContent = oldContentById.get(id);
            const matchedIndex =
              oldContent === undefined
                ? -1
                : group.findIndex((g) => g.node.textContent === oldContent);
            const keepIndex = matchedIndex >= 0 ? matchedIndex : 0;
            group.forEach((entry, index) => {
              if (index === keepIndex) return;
              tr.setNodeMarkup(entry.pos, undefined, {
                ...entry.node.attrs,
                nodeId: generateNodeId(),
              });
            });
          }
          return tr;
        },
      }),
    ];
  },
});
