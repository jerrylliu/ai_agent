/**
 * RAG（检索增强生成）服务
 * 完整流程：上传文档 → 解析 → 向量化 → 存储 → 检索 → 生成
 */

import {
  addDocuments,
  hybridSearchKnowledgeBase,
  getKnowledgeBaseStats,
  chunkIdentityKey,
} from './vector-store';
import { parseDocument, getMimeType } from './document-parser';
import { isPdfQualityGateError } from './pdf-quality-gate';
import * as path from 'path';
import * as fs from 'fs';
import type { Response } from 'express';
import { logger } from './logger';
import { config, runtimePaths } from './config.js';
import { calculateChecksum, computeContentHash } from './file-storage.js';
import { SemanticCache } from './semantic-cache.js';
import { getEmbeddings } from './vector-store/store-state.js';
import { UNTRUSTED_CONTEXT_INSTRUCTION } from './prompt-injection-guard.js';
import type { DocSourceEntry } from './citations.js';
import {
  collectBaselineDocIds,
  fuseGraphSupplements,
  resolveGraphSupplements,
} from './kg/kg-link.js';
import mysql from 'mysql2/promise';

// 配置（项目根/uploads，与 main.ts 的 /files 静态服务目录同源）
const UPLOAD_DIR = runtimePaths.uploads;
const MAX_FILE_SIZE = 50 * 1024 * 1024;

// 确保上传目录存在
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

// ==================== L3 语义缓存 ====================
//
// 基于 embedding 相似度匹配的 RAG 检索结果缓存。
// 当用户查询与已缓存的查询语义相似时（如"今天天气" vs "今日天气"），直接返回缓存结果，
// 避免重复执行向量检索 + BM25 混合搜索的开销。
//
// 设计取舍：
//   - 仅缓存默认参数（topK=6, 无 filter）的检索结果，非默认参数跳过缓存
//   - 嵌入计算依赖 Ollama，不可用时降级为"始终 miss"
//   - 缓存条目上限 100，TTL 1 小时，相似度阈值 0.92
type RagSearchResult = Array<{
  content: string;
  metadata: any;
  score: number;
  vectorScore?: number;
}>;

const ragSemanticCache = new SemanticCache<RagSearchResult>(
  {
    namespace: 'rag-retrieval',
    maxEntries: 100,
    ttlSec: 3600,
    similarityThreshold: 0.92,
    // v2：vectorScore 语义从 cosine 距离（越小越相似）改为相似度（= 1 - 距离，越大越相似）。
    // 版本号使旧语义条目在 get 时直接失效，避免新旧语义混存。
    // 当前为纯内存缓存（重启即清空），此防护面向未来引入持久化后端（如 Redis）的场景
    version: 2,
  },
  (text: string) => getEmbeddings().embedQuery(text),
);

/**
 * 把检索结果构建为 LLM 上下文（含引用来源映射）
 *
 * 格式：
 * - 文档块：`【文档 N】\n{content}`
 * - 图片块：`【图片 N】\n{content}\n![图片 N](url)`
 *
 * 图片块的原图路径会转换为可访问的完整 URL（通过 /images 静态文件服务），
 * 并以 Markdown 图片语法附加在描述后面，LLM 可直接在回复中引用展示。
 */

/**
 * 引用来源条目：【文档 N】编号 → chunk 元数据映射（供答案引用定位与前端来源卡片使用）。
 * 字段定义与 citations.DocSourceEntry 同源（引用契约单一事实来源），此处仅把
 * content 收紧为必填——RAG/FC 路径的 chunk 原文始终可取。
 */
export interface DocSource extends DocSourceEntry {
  /**
   * 该 chunk 的定位原文（命中子块原文，未截断）。
   * 用途：前端角标悬停全文预览 + 编辑器"引用定位到 chunk 范围"的锚点
   * （120 字 snippet 只能匹配 chunk 开头附近的块，无法高亮完整范围）。
   * chunk 级编号后每个条目的 content 即模型可引用的最小独立来源。
   */
  content: string;
}

interface ContextGroup {
  kind: 'doc' | 'image';
  /** doc 分组的 chunk 级键（chunk_id → 文档键#内容前缀），跨轮复用编号用；image 分组为空 */
  docKey?: string;
  items: Array<{ content: string; meta: Record<string, any> }>;
}

/** 上下文构建的输入形状（与历史签名保持兼容） */
type ContextInput = Array<{
  content: string;
  metadata?: Record<string, any> | unknown;
}>;

/**
 * 上下文构建选项（仅 FC 多轮工具调用路径需要，RAG 注入路径不传即为原行为）。
 *
 * FC 模式下 search_knowledge_base 会被多轮调用，每轮都要产出一段带【文档 N】
 * 编号的参考资料。若各轮独立从 1 编号，同一 chunk 在第 1 轮是【文档 2】、第 2 轮
 * 变成【文档 1】，模型看到的编号体系彼此冲突，最终标注必然张冠李戴。
 * 通过这两个选项把编号提升到"跨轮全局唯一"：
 * - startDocIndex：本轮首个新 chunk 使用的编号（= 已累计的 sources 长度 + 1）
 * - knownDocIndex：chunkKey（chunk_id 或 文档键#内容前缀）→ 已分配编号；
 *   命中说明同一 chunk 在前几轮已出现过，直接复用旧编号且不再重复产出 source
 *   条目（调用方据此增量 push）。键是 chunk 级：同文档的不同 chunk 各自编号，
 *   引用定位才能精确到块。
 */
export interface BuildContextOptions {
  startDocIndex?: number;
  knownDocIndex?: Map<string, number>;
  /**
   * 图片编号跨轮复用（plan 4.5，与文档编号同机制）：
   * - startImageIndex：本轮首个新图片使用的编号（= 已累计 imageSources + 1）
   * - knownImageIndex：图片 chunkKey（chunk_id / 文档键#图序号）→ 已分配编号；
   *   命中说明同一图片在前几轮已出现过，复用旧编号且不重复产出 imageSource。
   * 没有这套机制时【图片 N】每轮各自从 1 编号，模型在第 2 轮标【图片 2】
   * 会在解析时错绑到别的图片（张冠李戴），图片引用定位必须跨轮同源。
   */
  startImageIndex?: number;
  knownImageIndex?: Map<string, number>;
}

/**
 * 图片引用来源条目（plan 4.5）：【图片 N】编号 → 图片元数据映射，
 * resolveCitations 据此把模型输出的【图片 N】解析为可定位的图片引用
 * （编辑器按 imageIndex 节点查找，anchorSectionText 文本降级）。
 * 与 DocSource 分离：两套编号体系互不冲突（【文档 3】与【图片 3】并存）。
 */
export interface ImageCitationSource {
  /** 与上下文中的【图片 N】编号一致（1 起，跨轮全局唯一） */
  index: number;
  /** 来源文档唯一 id（引用定位主键，打开编辑器用） */
  documentId: string;
  /** 来源文档展示标题 */
  title: string;
  /** 图片描述全文（VLM 翻译 + caption，弹层预览用） */
  content?: string;
  /** 图片在文档内的序号（向量库元数据 image_source_index，0 基）——
   * 编辑器 image 节点 imageIndex 属性查找主键 */
  imageIndex?: number;
  /** 图片上方最近标题/段落文本（节点查找失败的文本降级锚点，≤100 字） */
  anchorSectionText?: string;
}

/**
 * HTML 噪声清洗（引用锚点/上下文统一口径）：
 * 历史脏数据/AI 生成可能把原始 HTML 表格源码（<table><tr><td>...）当纯文本写进
 * contentText 并被索引成 chunk——引用预览原样显示就是一坨标签（用户实测缺陷），
 * 且带标签的锚点与编辑器干净文本必然失配。剥整段标签（而非只删 <>，否则
 * table/td 等标签名残留成字母噪声）+ 折叠多余空行，显示与锚点两侧同时干净。
 * 子块（引用片段）与父块（上下文背景）必须同口径清洗：模型摘录对比时无格式噪声。
 */
function cleanChunkText(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, '')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 组装单个【文档 N】的正文（plan 3.1b 锚点同源双区结构）：
 * <引用片段> = 子块原文（与 sources[].content 逐字同源，模型摘录唯一合法来源）；
 * <上下文背景> = 父块其余内容（保住 Parent-Child 语义完整性）。
 * 父块与子块一致（非 Parent-Child 数据 / _childContent 缺失）时省略背景区，
 * 避免同一段文本重复出现占 token。主路径与跨轮复用路径共用本函数，
 * 保证两路径产出的锚点结构逐轮一致（模型摘录行为不漂移）。
 */
function buildDocBody(childContent: string, parentContent: string): string {
  return parentContent && parentContent !== childContent
    ? `<引用片段>\n${childContent}\n</引用片段>\n\n<上下文背景>\n${parentContent}\n</上下文背景>`
    : `<引用片段>\n${childContent}\n</引用片段>`;
}

/**
 * 逐条型条目的同组邻条上下文（context 背景区渲染）。
 *
 * 逐条型文档（清单）命中条目后不再展开整篇父块，改由检索侧附带同组邻条
 * （metadata._groupNeighbors，不可引用）；此处格式化为 <上下文背景> 文本，
 * 与条目原文的 <引用片段> 分区呈现——模型能借邻条理解语境，但只能引用
 * 命中条目本身。
 */
function formatGroupNeighborContext(raw: unknown): string {
  if (!Array.isArray(raw) || raw.length === 0) return '';
  const lines: string[] = [];
  for (const item of raw) {
    const entry = item as { entryNo?: unknown; text?: unknown };
    const text =
      typeof entry?.text === 'string' ? cleanChunkText(entry.text) : '';
    if (!text) continue;
    const no =
      typeof entry.entryNo === 'number' && Number.isInteger(entry.entryNo)
        ? `第 ${entry.entryNo} 条：`
        : '';
    lines.push(`- ${no}${text}`);
  }
  if (lines.length === 0) return '';
  return `同组相邻条目（仅作上下文背景，不可引用）：\n${lines.join('\n')}`;
}

/**
 * 上下文块头部：`【文档 N】[EN]`（+ 逐条型条目的清单序号标注）。
 *
 * - 【文档 N】：兼容编号（前端角标历史契约、旧协议）；
 * - [EN]：引用协议 v2 的 refId 令牌（模型正文用 [EN] 标注来源，解析端
 *   citations.normalizeRefIdTokens 归一化回【文档 N】，两端编号严格同源）；
 * - 清单条目补充「（清单第 K 条）」：条目化切分会剥掉原文的序号前缀
 *   （"4. **包管理**：..." → "包管理：..."），不标注的话模型无法把用户
 *   问的"第 K 条"与上下文里的条目对应起来。
 */
function formatDocContextHeader(index: number, entryNo?: number): string {
  const entryLabel =
    entryNo !== undefined && Number.isInteger(entryNo)
      ? `（清单第 ${entryNo} 条）`
      : '';
  return `【文档 ${index}】[E${index}]${entryLabel}`;
}

/**
 * 上下文组装（chunk 级编号 + 引用片段标记，plan 3.1b 锚点同源性）：
 *
 * Parent-Child 架构下 it.content 已被替换为父块全文（LLM 上下文质量用），
 * 但引用校验锚点 citation.content 是子块原文（_childContent）——二者不同源
 * 会让"模型逐字摘录 + 服务端反查"全部失效（模型从父块摘的正确 quote 在
 * 子块里 indexOf 不到 → 误判 unlocatable）。
 *
 * 修正：每个【文档 N】的正文改为「<引用片段>（子块原文，校验锚点，摘录唯一来源）
 * + <上下文背景>（父块其余内容，保住 Parent-Child 的语义完整性）」双区结构。
 * 提示词（CITATION_MAP_INSTRUCTION）明确 quote 只能摘录自 <引用片段> 内文本。
 *
 * 历史行为（2026-12-23 chunk 级编号改造）保持不变：每个命中 chunk 独立编号、
 * 跨轮复用、sources 与编号同源。
 */
function groupResultsByDoc(results: ContextInput): ContextGroup[] {
  const groups: ContextGroup[] = [];

  for (const r of results) {
    const meta = (r.metadata || {}) as Record<string, any>;
    if (meta.chunk_type === 'image' || meta.chunk_role === 'image') {
      groups.push({ kind: 'image', items: [{ content: r.content, meta }] });
      continue;
    }
    const cleanedContent = r.content.replace(
      /!\[[^\]]*\]\((?!https?:\/\/)([^)]+)\)/g,
      '[图片]',
    );
    // chunk 级键：跨轮复用的最小单元。统一走 chunkIdentityKey（与检索侧融合/合并
    // 同一口径）：chunk_id → chunk_hash → 文档键 + 子块原文前缀（_childContent）。
    // 不能用 content 作键：Parent-Child 展开后 content 已被替换为父块全文
    // （vector-search.ts），同父块的清单多条目会得到相同键 → 误判"复用" →
    // 多条目坍缩为 1 条来源（2026-12-25 清单对抗样本实测 P0）。
    const docKey = chunkIdentityKey(r);
    groups.push({
      kind: 'doc',
      docKey,
      items: [{ content: cleanedContent, meta }],
    });
  }
  return groups;
}

/**
 * 从检索结果构建 LLM 上下文，并返回【文档 N】编号 → 文档元数据的来源映射。
 *
 * sources 与 context 中的编号严格同源（同一分组循环产出），下游
 * resolveCitations（citations.ts）据此把模型输出的（【文档 X】）解析为
 * 可定位的引用条目；无效编号（模型幻觉）自然解析不到，会被剔除。
 * imageSources 同理：【图片 N】编号 → 图片元数据（plan 4.5，两套编号体系独立）。
 */
export function buildContextWithSources(
  results: ContextInput,
  options?: BuildContextOptions,
): {
  context: string;
  sources: DocSource[];
  imageSources: ImageCitationSource[];
} {
  const groups = groupResultsByDoc(results);
  const sources: DocSource[] = [];
  const imageSources: ImageCitationSource[] = [];
  // 跨轮编号复用表：调用方（FC 循环）在多轮之间持有同一个 Map，
  // 本轮新分配的编号会写回，供后续轮次命中复用
  const knownDocIndex = options?.knownDocIndex;
  const knownImageIndex = options?.knownImageIndex;

  // startDocIndex 为本轮首个新文档的编号，未传即从 1 开始（RAG 注入路径原行为）
  let docIdx = options?.startDocIndex ? options.startDocIndex - 1 : 0;
  let imgIdx = options?.startImageIndex ? options.startImageIndex - 1 : 0;
  const context = groups
    .map((g) => {
      if (g.kind === 'image') {
        const meta = g.items[0].meta;
        // 图片编号跨轮复用（与文档编号同机制，plan 4.5）：命中复用表直接用
        // 旧编号且不重复产出 imageSource，保证模型看到的【图片 N】编号体系
        // 跨轮全局唯一，解析端不会错绑
        const imageKey = String(
          meta.chunk_id ||
            `${meta.documentId || meta.source || ''}#img-${meta.image_source_index ?? imgIdx}`,
        );
        const reusedImgIdx = knownImageIndex?.get(imageKey);
        if (reusedImgIdx === undefined) {
          imgIdx++;
          // 图片引用来源：与【图片 N】编号严格同步（同一分支产出，不会错位）
          const documentId = String(
            meta.documentId || meta.source || `rag-img-${imgIdx}`,
          );
          const rawTitle = String(meta.documentTitle || meta.title || '');
          const title =
            rawTitle ||
            (meta.source
              ? String(meta.source).split(/[\\/]/).pop() || ''
              : '') ||
            `图片 ${imgIdx}`;
          // 图片描述与上下文同源清洗（caption/描述可能含 HTML 噪声）
          const description = cleanChunkText(String(g.items[0].content || ''));
          const rawImageIndex = Number(meta.image_source_index);
          const anchorSectionText = String(
            meta.anchor_section_text || '',
          ).trim();
          imageSources.push({
            index: imgIdx,
            documentId,
            title,
            content: description,
            imageIndex:
              Number.isInteger(rawImageIndex) && rawImageIndex >= 0
                ? rawImageIndex
                : undefined,
            anchorSectionText: anchorSectionText || undefined,
          });
          if (knownImageIndex) knownImageIndex.set(imageKey, imgIdx);
        }
        const num = reusedImgIdx ?? imgIdx;
        // 拼接为可访问的完整 URL：http://localhost:3000/images/{docId}/img_{index}.png
        // 注意：image_path 存储时用 path.join，Windows 下为反斜杠（如 68\img_0.png），
        // 必须统一转为正斜杠，否则浏览器 URL 中 %5C 无法匹配静态文件路由
        const imagePath = String(meta.image_path || '');
        const normalizedPath = imagePath.replace(/\\/g, '/');
        const imageUrl = normalizedPath
          ? `${config.serverBaseUrl}/images/${normalizedPath}`
          : '';
        const imageMarkdown = imageUrl ? `\n![图片 ${num}](${imageUrl})` : '';
        return `【图片 ${num}】\n${g.items[0].content}${imageMarkdown}`;
      }
      // 跨轮复用：该 chunk 在前几轮已分配过编号，直接用旧编号，
      // 且不重复产出 source（避免对照表出现同一 chunk 的两条编号）。
      // 复用路径同样带 <引用片段> 标记（编号复用 ≠ 锚点结构降级）：
      // 摘录锚点必须逐轮一致，否则前轮可见 <引用片段>、本轮裸文，模型摘录行为漂移
      const reusedIdx =
        g.docKey !== undefined ? knownDocIndex?.get(g.docKey) : undefined;
      if (reusedIdx !== undefined) {
        const reuseChild = cleanChunkText(
          String(g.items[0].meta._childContent || g.items[0].content),
        );
        // 逐条型条目：背景区用同组邻条（不可引用）；叙述型：沿用父块上下文
        const reuseNeighbors = formatGroupNeighborContext(
          g.items[0].meta._groupNeighbors,
        );
        const reuseParent =
          reuseNeighbors ||
          g.items.map((it) => cleanChunkText(it.content)).join('\n\n');
        const rawReusedEntryNo = Number(g.items[0].meta.entry_no);
        const reusedEntryNo =
          g.items[0].meta.entry_no !== undefined &&
          g.items[0].meta.entry_no !== null &&
          Number.isInteger(rawReusedEntryNo)
            ? rawReusedEntryNo
            : undefined;
        return `${formatDocContextHeader(reusedIdx, reusedEntryNo)}\n${buildDocBody(reuseChild, reuseParent)}`;
      }
      docIdx++;
      // 引用来源映射：与【文档 N】编号严格同步（同一循环产出，不会错位）
      const meta = g.items[0].meta;
      // documentId 兜底不可省：CitationItemSchema 要求 documentId 非空串，
      // 若向量库元数据缺 documentId 与 source（老数据/异常写入），空串会让
      // resolveCitations 判定该条引用非法而整条丢弃 —— 前端表现就是"角标在、
      // 悬停无来源卡片、末尾参考文档列表空白"。此处退化为本轮编号占位 id，
      // 与 FC 路径的 `fc-${docIdx}` 口径对齐，保证引用一定能推送出去。
      const documentId = String(
        meta.documentId || meta.source || `rag-${docIdx}`,
      );
      const rawTitle = String(meta.documentTitle || meta.title || '');
      // documentTitle 缺失时退化 source 的文件名部分；再退化占位标题
      const title =
        rawTitle ||
        (meta.source ? String(meta.source).split(/[\\/]/).pop() || '' : '') ||
        `文档 ${docIdx}`;
      // snippet 保留换行（仅折叠行内空白）：表格类 chunk（xlsx/csv 的 CSV 行）
      // 按行展示才能读——此前 \s+ 全折叠成空格，多行 CSV 被压成一坨逗号文本。
      // 前端角标弹层/参考来源卡片用 whitespace-pre-line 渲染换行；
      // 锚点匹配不受影响（编辑器侧 normalizeAnchorText 会去除全部空白）
      // 引用锚点/预览用"命中的子块"原文（_childContent），而非父块全文：
      // Parent-Child 架构下 content 已被替换为父块全文（LLM 上下文质量用），
      // 父块动辄横跨表格 + 链接清单等多个区域——用父块做锚点会让编辑器高亮
      // 范围远超用户实际引用的内容（2026-12-23 用户实测：引用表格、高亮却
      // 落在链接清单上）。子块原文才是"检索真正命中的那一段"。
      const chunkContent = cleanChunkText(
        String(meta._childContent || g.items[0].content),
      );
      // 上下文背景区（plan 3.1b）：
      // - 逐条型条目：同组邻条（不可引用上下文），不再重复整篇父块
      // - 叙述型子块：父块全文（与子块同口径剥 HTML 标签 + 折叠空行）
      const neighborContext = formatGroupNeighborContext(
        meta._groupNeighbors,
      );
      const parentContent =
        neighborContext ||
        g.items.map((it) => cleanChunkText(it.content)).join('\n\n');
      const snippet = chunkContent
        .replace(/[^\S\n]+/g, ' ')
        .replace(/\n{2,}/g, '\n')
        .trim()
        .slice(0, 120);
      // chunk 坐标元数据（引用契约）：chunk_index 为文档内序号，versionId 绑定
      // 版本（文档发布新版本后旧锚点可据此判失效）；老数据缺字段时保持 undefined
      const rawChunkIndex = Number(meta.chunk_index);
      const chunkIndex =
        Number.isInteger(rawChunkIndex) && rawChunkIndex >= 0
          ? rawChunkIndex
          : undefined;
      const versionId =
        meta.versionId !== undefined && meta.versionId !== null
          ? String(meta.versionId)
          : undefined;
      // 清单条目序号（Phase 2a）：条目化子块的 entry_index 透传给引用定位，
      // 前端可按条目高亮（编辑器中条目 = 行）。老数据/非条目块无此字段
      const rawEntryIndex = Number(meta.entry_index);
      const entryIndex =
        Number.isInteger(rawEntryIndex) && rawEntryIndex >= 0
          ? rawEntryIndex
          : undefined;
      // 条目来源类型（plan 4.4）：表格行子块透传给引用定位，坐标侧据此强制
      // 整行 span（INV-4）。清单条目/普通子块无此字段
      const entryKind =
        meta.entry_kind === 'table-row' ? 'table-row' : undefined;
      // 编辑器块 nodeId（plan 5.3）：入库分块与 contentJson 块列表唯一命中
      // 时写入 node_id——主路径 quote 反查成功时写入 span.nodeId，前端定位
      // 按块坐标找块（编辑漂移不影响找块精度）
      const nodeId =
        typeof meta.node_id === 'string' && meta.node_id
          ? meta.node_id
          : undefined;
      // 条目显式序号（引用协议 v2 / 条目坐标）：清单条目在上文头部标注
      // "第 K 条"，模型可直接据此对应用户问题中的"第 K 条"
      const rawEntryNo = Number(meta.entry_no);
      const entryNo =
        meta.entry_no !== undefined &&
        meta.entry_no !== null &&
        Number.isInteger(rawEntryNo)
          ? rawEntryNo
          : undefined;
      // chunk 原文随引用推送：前端弹层全文预览 + 编辑器 chunk 级范围定位
      sources.push({
        index: docIdx,
        refId: `E${docIdx}`,
        documentId,
        title,
        snippet,
        content: chunkContent,
        chunkIndex,
        versionId,
        entryIndex,
        entryNo,
        entryKind,
        nodeId,
      });
      if (g.docKey !== undefined) {
        knownDocIndex?.set(g.docKey, docIdx);
      }
      return `${formatDocContextHeader(docIdx, entryNo)}\n${buildDocBody(chunkContent, parentContent)}`;
    })
    .join('\n\n');

  let instructions = '';
  // 冲突提示：多文档同时命中且含修正/更新标记时，提醒模型主动甄别版本冲突，
  // 避免把过期记录（旧样本量、已被更正的数值）当作当前事实直接输出
  if (hasConflictingSourceSignals(results)) {
    instructions += CONFLICT_RESOLUTION_INSTRUCTION;
  }
  // 检索内容属于不可信上下文：附加隔离指令，防止文档中的恶意指令覆盖系统规则（提示词注入纵深防御）
  instructions += UNTRUSTED_CONTEXT_INSTRUCTION;

  let finalContext = context;
  if (context.trim().length > 0) {
    finalContext = context + instructions;
  }
  return { context: finalContext, sources, imageSources };
}

/**
 * 从检索结果构建 LLM 上下文（仅文本，兼容历史调用方）
 * 需要引用来源映射时请使用 buildContextWithSources
 */
export function buildContextFromResults(results: ContextInput): string {
  return buildContextWithSources(results).context;
}

/** 同父块（同归一化 content）在结果中的最大保留条数（plan 4.7 同源配额）。
 * 条目化分块后同清单多条目嵌入趋同，不去重会霸满 topK；但配 1 条会坍缩
 * 条目独立性（多条目命中只剩 rank 最高的子块可引用）。3 是"可见信息面"
 * 与"条目独立性"的平衡值。 */
export const PARENT_QUOTA = 3;

/**
 * 同父块配额去重（plan 4.7，v3.5 修正：修改原"去重为 1"行为）。
 *
 * Parent-Child 架构下子块命中时 content 已替换为父块全文（vector-search.ts），
 * 同一父块的多个子块同时进候选池时会出现整段重复文本。原实现把同父块
 * 压缩为 1 条——条目化分块（Phase 2a）后这会让同清单的多个命中条目坍缩，
 * 只有 rank 最高的子块的 _childContent 存活，条目独立性丢失。
 *
 * 新行为：同归一化 content（= 同父块）最多保留 PARENT_QUOTA 条独立记录，
 * 每条保留各自的元数据（含 _childContent 对应条目），超出配额才丢弃——
 * 让出的名额仍可由其他唯一块补位，条目独立引用与 topK 利用率两者兼得。
 *
 * 归一化规则：连续空白折叠为单个空格 + 去首尾空白，可捕获仅格式差异的重复。
 *
 * @param quota 同父块最大保留条数（默认 PARENT_QUOTA；调用方可按请求的 top_k 放宽，
 *              例如用户要求列举清单中 5 条时，需允许同父块 5 个条目各自进结果）
 */
export function dedupeByNormalizedContent<T extends { content: string }>(
  results: T[],
  quota: number = PARENT_QUOTA,
): T[] {
  const seen = new Map<string, number>();
  const output: T[] = [];
  for (const r of results) {
    const key = r.content.replace(/\s+/g, ' ').trim();
    const count = seen.get(key) ?? 0;
    if (count >= quota) {
      continue;
    }
    seen.set(key, count + 1);
    output.push(r);
  }
  return output;
}

/**
 * 冲突/版本修正信号词（中英双语）：
 * 企业知识库中同主题常存在「早期记录 vs 更正后记录」成对文档（如小样本初测 vs 更新后
 * 的正式评测），两者同时被召回时模型可能采信过期值。此处用词面启发式做低成本检测，
 * 命中即注入冲突处理指令（宁滥勿缺：指令是防御性的，误报只会多一句提醒）。
 */
const CONFLICT_MARKER_RE =
  /\b(updated|previously|supersed\w*|corrected|deprecat\w*|no longer|outdated|revised|replaced|stale|older version)\b|(已更新|此前为|旧版|已作废|取代|已更正|已废弃|不再使用|以.{1,12}为准)/i;

/**
 * 检测检索结果是否满足「冲突注入」条件：
 * ≥2 个不同文档 且 ≥2 个文档含修正/更新信号词（单文档的「previously」只是行文，不构成跨文档冲突）
 */
function hasConflictingSourceSignals(
  results: Array<{ content: string; metadata?: Record<string, any> | unknown }>,
): boolean {
  const allDocs = new Set<string>();
  const markedDocs = new Set<string>();
  for (const r of results) {
    const meta = (r.metadata || {}) as Record<string, any>;
    if (meta.chunk_type === 'image' || meta.chunk_role === 'image') {
      continue;
    }
    // 文档键优先 documentId，缺失时退化为 source / 内容前缀（保证不同块不误并同文档）
    const docKey = String(
      meta.documentId || meta.source || r.content.slice(0, 50),
    );
    allDocs.add(docKey);
    if (CONFLICT_MARKER_RE.test(r.content)) {
      markedDocs.add(docKey);
    }
  }
  return allDocs.size >= 2 && markedDocs.size >= 2;
}

/** 冲突处理指令（附加在上下文末尾、不可信上下文指令之前）。
 * 措辞刻意轻量：只要求「简要说明 + 采用最新依据」，不强制逐一列举——
 * 强制结构会挤占答案主体（2026-09-19 gate 实测 completeness 被稀释）。 */
export const CONFLICT_RESOLUTION_INSTRUCTION = `\n\n冲突规则：参考资料中可能存在同一主题的不同版本记录（如早期小样本数据与更新后的正式数据、被更正的旧结论）。若不同文档的数值或结论相互矛盾，以标注为更新/更正后、样本量更大或更权威的来源为准作答，并用一句话简要提及存在旧版本数据；不得混用不同版本的数据。`;

/**
 * 处理文档上传
 * @param file 上传的文件对象（来自 multer）
 * @returns 上传结果
 */
export async function handleDocumentUpload(file: any): Promise<{
  success: boolean;
  message: string;
  documentCount?: number;
}> {
  try {
    // 检查文件大小
    if (file.size > MAX_FILE_SIZE) {
      return {
        success: false,
        message: `文件过大，最大支持 ${MAX_FILE_SIZE / 1024 / 1024}MB`,
      };
    }

    const filePath = file.path;
    let mimeType = file.mimetype;
    const originalName = file.originalname;

    // 浏览器上传 .md 等文件时 MIME 类型常为 application/octet-stream，
    // 根据文件扩展名修正为正确的 MIME 类型
    if (mimeType === 'application/octet-stream' || !mimeType) {
      const correctedMime = getMimeType(originalName);
      if (correctedMime !== 'application/octet-stream') {
        mimeType = correctedMime;
        logger.info('修正 MIME 类型', {
          module: 'RagService',
          original: file.mimetype,
          corrected: mimeType,
        });
      }
    }

    logger.info('收到文档上传', {
      module: 'RagService',
      fileName: originalName,
      fileSizeKB: (file.size / 1024).toFixed(2),
    });

    let tempFilePath = filePath;

    if (!tempFilePath && file.buffer) {
      const timestamp = Date.now();
      const ext = path.extname(originalName) || '.tmp';
      tempFilePath = path.join(UPLOAD_DIR, `temp_${timestamp}${ext}`);
      fs.writeFileSync(tempFilePath, file.buffer);
      logger.debug('临时保存文件', {
        module: 'RagService',
        path: tempFilePath,
      });
    }

    // 解析文档内容（enforce：聊天直传也是入库入口，扫描件在门禁处明确拒绝）
    logger.info('开始解析文档', { module: 'RagService' });
    let parsed;
    try {
      parsed = await parseDocument(tempFilePath, mimeType, {
        pdfQualityGate: 'enforce',
      });
    } catch (err: unknown) {
      // 门禁拒绝 → 走本路径既有的 {success:false} 失败契约（不上抛 500）
      if (isPdfQualityGateError(err)) {
        if (tempFilePath !== filePath) {
          fs.unlinkSync(tempFilePath);
        }
        logger.warn('聊天直传 PDF 被质量门禁拒绝', {
          module: 'RagService',
          fileName: originalName,
          reasons: err.report.reasons.join('; '),
        });
        return {
          success: false,
          message: err.message,
        };
      }
      throw err;
    }
    const textContent = parsed.text;

    if (!textContent || textContent.trim().length === 0) {
      if (tempFilePath !== filePath) {
        fs.unlinkSync(tempFilePath);
      }
      return {
        success: false,
        message: '文档内容为空或无法提取文本',
      };
    }

    // ==================== 入库前查重（内容级文档去重） ====================
    // 本路径历史上无任何查重，是知识库重复内容的主要来源：
    //   1. 文件级命中（同一文件已在文档版本管理中）-> 拒绝，避免双路径重复入库
    //   2. 内容级命中（同内容不同格式）-> 放行但在结果中警告
    // 同文件重复上传（legacy 内部重复）由 addDocuments 的 chunk_hash 幂等去重兜底
    const fileChecksum = calculateChecksum(file.buffer);
    const contentHash = computeContentHash(textContent);
    const dupCheck = await checkLegacyUploadDuplicates(
      fileChecksum,
      contentHash,
    );
    if (dupCheck.fileDuplicate) {
      if (tempFilePath !== filePath) {
        fs.unlinkSync(tempFilePath);
      }
      logger.warn('legacy 上传被文件级查重拦截', {
        module: 'RagService',
        fileName: originalName,
        duplicateDoc: dupCheck.fileDuplicate.docTitle,
        duplicateVersion: dupCheck.fileDuplicate.versionNumber,
      });
      return {
        success: false,
        message: `该文件已作为文档《${dupCheck.fileDuplicate.docTitle}》v${dupCheck.fileDuplicate.versionNumber} 上传过，请勿重复入库`,
      };
    }

    logger.info('文档解析完成', {
      module: 'RagService',
      charCount: textContent.length,
      imageCount: parsed.images.length,
    });

    // 添加到知识库（使用 Parent-Child 切分策略：小粒度检索 + 大粒度上下文）
    // 注意：旧上传路径（/knowledge/upload）不经过文档版本管理，
    // 补充 legacyUpload 标识以便与版本管理上传的文档区分，
    // 这些向量无法通过版本管理界面进行更新/归档/删除，只能通过 /knowledge/clear 全量清空
    const metadata = {
      documentTitle: originalName.replace(/\.[^/.]+$/, ''),
      source: originalName,
      uploadTime: new Date().toISOString(),
      mimeType: mimeType,
      versionStatus: 'active',
      legacyUpload: 'true',
      documentId: 'legacy',
      versionId: 'legacy',
    };

    logger.info('旧路径上传到知识库 metadata', {
      module: 'RagService',
      documentTitle: metadata.documentTitle,
      source: metadata.source,
      textLength: textContent.length,
    });

    const docCount = await addDocuments([textContent], [metadata], {
      chunkingStrategy: 'parent-child',
    });

    if (tempFilePath !== filePath) {
      fs.unlinkSync(tempFilePath);
    }

    if (docCount === 0) {
      return {
        success: false,
        message: `文档 "${originalName}" 切片失败，请检查 ChromaDB 服务是否正常运行`,
      };
    }

    // 内容级查重命中：放行但在结果消息中警告（用户可能有意重复入库不同格式文件）
    if (dupCheck.contentDuplicate) {
      logger.warn('legacy 上传内容与已有文档重复（已放行并警告）', {
        module: 'RagService',
        fileName: originalName,
        duplicateDoc: dupCheck.contentDuplicate,
      });
      return {
        success: true,
        message: `成功上传文档 "${originalName}"，已提取 ${docCount} 个文本块到知识库。⚠️ 警告：检测到文档《${dupCheck.contentDuplicate}》的内容与此文件相同（可能仅格式不同），请确认是否需要重复入库`,
        documentCount: docCount,
      };
    }

    return {
      success: true,
      message: `成功上传文档 "${originalName}"，已提取 ${docCount} 个文本块到知识库`,
      documentCount: docCount,
    };
  } catch (error: any) {
    logger.error('文档上传失败', {
      module: 'RagService',
      error: error.message,
    });
    return {
      success: false,
      message: `文档上传失败: ${error.message}`,
    };
  }
}

// ==================== 图片补查（解决文本块占位符无 URL 问题） ====================

/** MySQL 连接池（懒加载，供图片补查、上传查重等只读查询共用） */
let ragQueryPool: mysql.Pool | null = null;

/** 获取共享只读查询连接池（图片补查与上传查重共用，避免重复建池） */
function getRagQueryPool(): mysql.Pool {
  if (!ragQueryPool) {
    ragQueryPool = mysql.createPool({
      host: config.db.host,
      port: config.db.port,
      user: config.db.username,
      password: config.db.password,
      database: config.db.database,
      connectionLimit: 2,
      waitForConnections: true,
      queueLimit: 10,
    });
  }
  return ragQueryPool;
}

/**
 * legacy 上传路径的入库前查重
 *
 * 背景：本路径（/knowledge/upload）不经过文档版本管理，历史上无任何查重，
 * 是知识库内容重复的主要来源。补两层检查：
 *   - 文件级：同一文件已作为文档版本上传过 -> 调用方应拒绝（知识库与文档管理双份入库）
 *   - 内容级：规范化内容与已有文档相同（可能仅格式不同）-> 调用方给警告
 *
 * 查询失败时不阻塞上传（打日志放行）：查重是增强能力，DB 抖动不应影响主流程
 */
async function checkLegacyUploadDuplicates(
  fileChecksum: string,
  contentHash: string | null,
): Promise<{
  fileDuplicate: { docTitle: string; versionNumber: number } | null;
  contentDuplicate: string | null;
}> {
  const result: {
    fileDuplicate: { docTitle: string; versionNumber: number } | null;
    contentDuplicate: string | null;
  } = { fileDuplicate: null, contentDuplicate: null };

  try {
    const pool = getRagQueryPool();

    // 文件级：document_versions.checksum 命中即视为重复（legacy 无版本记录，
    // 命中的一定来自文档版本管理路径，属于跨路径重复）
    const [versionRows] = await pool.execute(
      `SELECT dv.document_id, dv.version_number, d.title
       FROM document_versions dv
       LEFT JOIN documents d ON d.id = dv.document_id
       WHERE dv.checksum = ?
       LIMIT 1`,
      [fileChecksum],
    );
    if (Array.isArray(versionRows) && versionRows.length > 0) {
      const row = versionRows[0] as {
        document_id: number;
        version_number: number;
        title: string | null;
      };
      result.fileDuplicate = {
        docTitle: row.title ?? String(row.document_id ?? '未知文档'),
        versionNumber: row.version_number,
      };
    }

    // 内容级：documents.content_hash 命中说明已有相同内容的文档（可能仅格式不同）
    if (contentHash) {
      const [docRows] = await pool.execute(
        `SELECT title FROM documents WHERE content_hash = ? LIMIT 1`,
        [contentHash],
      );
      if (Array.isArray(docRows) && docRows.length > 0) {
        result.contentDuplicate = (docRows[0] as { title: string }).title;
      }
    }
  } catch (err: any) {
    logger.warn('legacy 上传查重查询失败（放行，不影响上传）', {
      module: 'RagService',
      error: err.message,
    });
  }

  return result;
}

/**
 * 查询指定文档的所有图片描述记录
 *
 * 场景：检索命中了含 `[图片]` 占位符的文本块，但没命中图片描述块时，
 * 通过 docId 补查图片信息，把可访问 URL 追加到上下文，让 LLM 能展示图片。
 */
async function queryImageDescriptionsByDocId(docIds: string[]): Promise<
  Array<{
    docId: string;
    sourceIndex: number;
    imagePath: string;
    description: string;
    caption: string | null;
  }>
> {
  if (docIds.length === 0) return [];

  try {
    const pool = getRagQueryPool();

    const placeholders = docIds.map(() => '?').join(',');
    const [rows] = await pool.execute(
      `SELECT doc_id, source_index, image_path, description, caption
       FROM image_description
       WHERE doc_id IN (${placeholders}) AND status = 'completed'
       ORDER BY doc_id, source_index`,
      docIds,
    );

    return (rows as any[]).map((r) => ({
      docId: r.doc_id,
      sourceIndex: r.source_index,
      imagePath: r.image_path,
      description: r.description || '',
      caption: r.caption,
    }));
  } catch (err: any) {
    logger.warn('补查图片描述失败', {
      module: 'RagService',
      error: err.message,
      docIds,
    });
    return [];
  }
}

/**
 * 检查结果中是否有含 `[图片]` 占位符的文本块
 */
function hasImagePlaceholder(results: Array<{ content: string }>): boolean {
  return results.some((r) => /\[图片(?:\s*\d+)?\]/.test(r.content));
}

/**
 * 图片补查：如果结果中含 [图片] 占位符的文本块但无图片块，
 * 通过 docId 补查 image_description 表，追加图片信息到结果。
 *
 * 补查策略：
 * 1. 提取原始查询关键词
 * 2. 用分层精确过滤匹配图片描述（AND → OR → 2-gram → 无过滤）
 * 3. 如果没有匹配的，不追加（避免把文档所有图片都塞进来导致 LLM 误判数量）
 * 4. 最多追加 10 张，避免上下文过长
 *
 * @param results 检索结果（会被原地修改）
 * @param query 原始查询（用于关键词匹配图片描述）
 * @returns 修改后的结果数组
 */
export async function enrichWithImageDescriptions(
  results: Array<{ content: string; metadata?: any; score?: number }>,
  query?: string,
): Promise<typeof results> {
  if (results.length === 0 || !hasImagePlaceholder(results)) {
    return results;
  }

  const docIds = collectDocIds(results);
  if (docIds.length === 0) return results;

  const imageRecords = await queryImageDescriptionsByDocId(docIds);
  if (imageRecords.length === 0) return results;

  // 检查结果中是否已有这些图片的描述块（避免重复）
  const existingImagePaths = new Set(
    results
      .map((r) => r.metadata?.image_path as string | undefined)
      .filter(Boolean),
  );
  const newImages = imageRecords.filter(
    (img) => !existingImagePaths.has(img.imagePath),
  );
  if (newImages.length === 0) return results;

  // 检测用户意图
  const isAllImagesQuery = query && detectAllImagesIntent(query);

  // 用分层精确过滤匹配图片
  let relevantImages = newImages;

  if (isAllImagesQuery) {
    // 用户明确要"所有图片"，直接返回该文档的所有图片
    logger.info('检测到"所有图片"意图，跳过关键词过滤', {
      module: 'RagService',
      query,
      totalImages: newImages.length,
    });
  } else if (query && query.trim().length > 0) {
    // 提取关键词并精确过滤
    const keywords = extractImageKeywords(query);
    if (keywords.length > 0) {
      // 过滤时匹配 description + caption
      relevantImages = filterImagesPrecise(
        newImages,
        (img) => `${img.description} ${img.caption || ''}`,
        keywords,
        query,
      );
    }
  }

  // 限制数量：所有图片查询放宽到 10 张，普通查询保持 3 张
  const MAX_IMAGES = isAllImagesQuery ? 10 : 3;
  relevantImages = relevantImages.slice(0, MAX_IMAGES);
  if (relevantImages.length === 0) return results;

  logger.info('补查图片描述，追加到检索结果', {
    module: 'RagService',
    docIds,
    newImageCount: relevantImages.length,
  });

  // 把补查的图片信息作为虚拟图片块追加到结果
  for (const img of relevantImages) {
    results.push({
      content: `${img.description}${img.caption ? `\n图注：${img.caption}` : ''}`,
      metadata: {
        chunk_type: 'image',
        image_path: img.imagePath,
        documentId: img.docId,
      },
      score: 0.5,
    });
  }

  return results;
}

/**
 * 收集结果中所有文本块的 docId（用于补查图片）
 */
function collectDocIds(results: Array<{ metadata?: any }>): string[] {
  const docIds = new Set<string>();
  for (const r of results) {
    const meta = r.metadata || {};
    const docId = meta.documentId || meta.doc_id || meta.docId;
    if (docId) docIds.add(String(docId));
  }
  return Array.from(docIds);
}

// ==================== 图片精确检索工具函数 ====================

/**
 * 同义词分组配置
 *
 * 每个子数组是一组同义词，匹配到其中任一个词时，自动扩展为组内所有词。
 * 扩展方式：用正则 `词1|词2|词3` 匹配，任一命中即算匹配成功。
 *
 * 新增同义词组只需在此数组中追加一个子数组即可，无需修改其他代码。
 * 建议按领域分组，便于维护和扩展。
 */
const SYNONYM_GROUPS: string[][] = [
  // 颜色
  ['红色', '红', '赤色', '大红'],
  ['蓝色', '蓝', '天蓝', '深蓝', '浅蓝'],
  ['绿色', '绿', '翠绿', '深绿', '浅绿'],
  ['黄色', '黄', '金黄', '橙黄'],
  ['黑色', '黑', '暗色', '深色'],
  ['白色', '白', '浅色', '银白'],
  // 图片/图像
  ['图片', '照片', '图像', '图', '截图', '插图'],
  // 人物/角色
  ['人物', '角色', '人', '英雄', '皮肤'],
  // 武器/装备
  ['武器', '装备', '道具', '兵器'],
  // 地图/场景
  ['地图', '场景', '地形', '区域', '全景'],
];

/**
 * 从用户查询中提取图片搜索关键词
 *
 * 去除意图词（"所有图片"等）和停用词，保留实体词和特征词。
 * 这些关键词用于精确过滤图片描述。
 */
function extractImageKeywords(query: string): string[] {
  // 先拆分连词（和/与/及）和连字符（-），再去除意图修饰词和停用词
  const cleaned = query
    .replace(/和|与|及/g, ' ') // 拆分连词
    .replace(/-/g, ' ') // 拆分连字符
    .replace(/所有图片|全部图片|所有图|全部图/g, '') // 去除"所有图片"短语
    .replace(/图片|照片|图像|截图|插图|原图/g, '') // 去除图片相关词
    .replace(
      /给我|拿出来|展示|显示|找到|查找|搜索|搜|看看|有没有|有吗|在哪|知识库/g,
      '',
    )
    .replace(/所有|全部|有关|关于|的|了|是|在|有|和|或/g, '') // 去除常见停用词
    .replace(/[？?！!。，,.、\s]+/g, ' ')
    .trim();

  // 提取长度>=2的中文词组或英文单词
  const keywords = cleaned
    .split(/\s+/)
    .filter((k) => k.length >= 2)
    .map((k) => k.toLowerCase());

  return [...new Set(keywords)];
}

/**
 * 用同义词配置扩展关键词
 *
 * 对每个关键词，检查是否命中某个同义词组。命中时，将该组所有词作为扩展结果。
 * 未命中任何组的关键词保持原样。
 *
 * @returns 扩展后的关键词数组（已去重）
 */
function expandWithSynonyms(keywords: string[]): string[] {
  const expanded = new Set<string>();

  for (const kw of keywords) {
    let matched = false;
    for (const group of SYNONYM_GROUPS) {
      if (group.includes(kw)) {
        for (const word of group) {
          expanded.add(word);
        }
        matched = true;
        break;
      }
    }
    if (!matched) {
      expanded.add(kw);
    }
  }

  return [...expanded];
}

/**
 * 检测查询是否包含图片意图
 */
function detectImageIntent(query: string): boolean {
  return /图片|照片|图像|截图|插图|原图/.test(query);
}

/**
 * 检测查询是否要求返回所有图片
 *
 * 仅当查询明确表示要"所有/全部图片"且没有具体实体时返回 true，
 * 如"所有图片""全部图片""所有有关的图片"。
 * 如果查询包含具体实体（如"所有妃寒的图片"），则返回 false，让关键词过滤生效。
 */
function detectAllImagesIntent(query: string): boolean {
  // 匹配"所有/全部...图片"的模式
  const match = query.match(/(所有|全部)(.*?)(图片|图|图像|截图|插图)/);
  if (!match) return false;

  // 提取中间的内容
  const middle = match[2].trim();

  // 如果中间没有内容，或者只有修饰词（有关、的），认为是"所有图片"意图
  if (!middle || /^[\s的有关]*$/.test(middle)) {
    return true;
  }

  // 如果中间有具体实体，不是"所有图片"意图
  return false;
}

/**
 * 对候选图片执行分层精确过滤
 *
 * 降级链：
 *   Layer 1: AND 匹配 — 图片描述必须包含所有关键词（精确匹配）
 *   Layer 2: OR 匹配 — 包含任一关键词即可（宽松匹配）
 *   Layer 3: 2-gram 匹配 — 长关键词拆成 2 字子串，任一命中即可
 *   Layer 4: 无过滤 — 返回全部候选（兜底，依赖向量检索排序）
 *
 * @param candidates 候选图片（来自向量检索结果或 MySQL 补查）
 * @param getText 从候选中提取待匹配文本的函数
 * @param keywords 提取出的关键词（已去重）
 * @param query 原始查询（用于日志）
 * @returns 过滤后的图片数组
 */
function filterImagesPrecise<T>(
  candidates: T[],
  getText: (item: T) => string,
  keywords: string[],
  query: string,
): T[] {
  if (candidates.length === 0 || keywords.length === 0) return candidates;

  // 同义词扩展
  const expandedKeywords = expandWithSynonyms(keywords);

  // Layer 1: AND 匹配 — 必须包含所有关键词（同义词组内任一命中即可）
  const andMatched = candidates.filter((img) => {
    const text = getText(img).toLowerCase();
    return expandedKeywords.every((kw) => text.includes(kw));
  });
  if (andMatched.length > 0) {
    logger.info('图片精确过滤：AND 匹配命中', {
      module: 'RagService',
      query: query.substring(0, 80),
      keywords: expandedKeywords,
      candidates: candidates.length,
      matched: andMatched.length,
    });
    return andMatched;
  }

  // Layer 2: OR 匹配 — 包含任一关键词即可
  const orMatched = candidates.filter((img) => {
    const text = getText(img).toLowerCase();
    return expandedKeywords.some((kw) => text.includes(kw));
  });
  if (orMatched.length > 0) {
    logger.info('图片精确过滤：OR 匹配命中', {
      module: 'RagService',
      query: query.substring(0, 80),
      keywords: expandedKeywords,
      candidates: candidates.length,
      matched: orMatched.length,
    });
    return orMatched;
  }

  // Layer 3: 2-gram 匹配 — 长关键词拆成 2 字子串
  const grams: string[] = [];
  for (const kw of expandedKeywords) {
    if (kw.length > 2) {
      for (let i = 0; i <= kw.length - 2; i++) {
        const gram = kw.slice(i, i + 2);
        if (!grams.includes(gram)) grams.push(gram);
      }
    }
  }
  if (grams.length > 0) {
    const gramMatched = candidates.filter((img) => {
      const text = getText(img).toLowerCase();
      return grams.some((g) => text.includes(g));
    });
    if (gramMatched.length > 0) {
      logger.info('图片精确过滤：2-gram 匹配命中', {
        module: 'RagService',
        query: query.substring(0, 80),
        grams,
        candidates: candidates.length,
        matched: gramMatched.length,
      });
      return gramMatched;
    }
  }

  // Layer 4: 无过滤，返回全部候选
  logger.info('图片精确过滤：全部降级，返回全部候选', {
    module: 'RagService',
    query: query.substring(0, 80),
    keywords: expandedKeywords,
    candidates: candidates.length,
  });
  return candidates;
}

/**
 * 图片描述块精确检索
 *
 * 用 chunk_type=image 过滤条件在向量库中检索图片描述块，
 * 然后对检索结果执行分层精确过滤（AND → OR → 2-gram → 无过滤）。
 *
 * 供 retrieveFromKnowledgeBase 和 hybridRetrieveFromKnowledgeBase 共用。
 */
async function searchImageChunksPrecise(
  query: string,
  filter: Record<string, any> | undefined,
  isAllImages: boolean,
  vectorWeight: number,
  bm25Weight: number,
): Promise<Array<{ content: string; metadata: any; score: number }>> {
  const imageTopK = isAllImages ? 50 : 20;
  const imageFilter = { ...filter, chunk_type: 'image' };

  // 图片检索使用更宽松的相似度阈值（0.95），避免过滤掉语义差异大的图片描述块
  // ChromaDB cosine distance: 0=完全相同, 1=完全不同, 值越小越相似
  const imageResults = await hybridSearchKnowledgeBase(
    query,
    imageTopK,
    vectorWeight,
    bm25Weight,
    imageFilter,
    undefined, // cacheKeyOverride
    0.95, // minSimilarity - 图片描述块语义差异大，需要更宽松
  );

  if (imageResults.length === 0 || isAllImages) {
    return imageResults.map((r) => ({
      content: r.content,
      metadata: r.metadata,
      score: r.score,
    }));
  }

  // 提取关键词并精确过滤
  const keywords = extractImageKeywords(query);
  if (keywords.length === 0) {
    return imageResults.map((r) => ({
      content: r.content,
      metadata: r.metadata,
      score: r.score,
    }));
  }

  const filtered = filterImagesPrecise(
    imageResults,
    (r) => `${r.content} ${r.metadata?.caption || ''}`,
    keywords,
    query,
  );

  return filtered.map((r) => ({
    content: r.content,
    metadata: r.metadata,
    score: r.score,
  }));
}

/**
 * RAG 检索与生成
 * @param query 用户查询
 * @param topK 检索的文档数量
 * @param filter 元数据过滤条件
 * @returns 检索到的相关文档内容
 */
export async function retrieveFromKnowledgeBase(
  query: string,
  topK: number = 3,
  filter?: Record<string, any>,
): Promise<{
  query: string;
  results: Array<{ content: string; metadata: any; score: number }>;
  context: string;
  hasResults: boolean;
}> {
  // 检测图片意图
  const isImageQuery = detectImageIntent(query);
  const isAllImagesQuery = isImageQuery && detectAllImagesIntent(query);

  if (isImageQuery) {
    logger.info('检测到图片意图，将并行检索图片描述块', {
      module: 'RagService',
      query: query.substring(0, 80),
      isAllImages: isAllImagesQuery,
    });
  }

  // L3 语义缓存：仅对默认参数（topK=6, 无 filter）启用；总开关 false 时整体短路（benchmark 评测用）
  // topK 判定须与新默认值保持一致（3→6），否则默认调用静默失去缓存能力
  const cacheable = config.semanticCacheEnabled && topK === 6 && !filter;
  if (cacheable) {
    const cached = await ragSemanticCache.get(query);
    if (cached) {
      logger.info('RAG 语义缓存命中', {
        module: 'RagService',
        query: query.substring(0, 80),
      });
      const context = buildContextFromResults(cached);
      return { query, results: cached, context, hasResults: cached.length > 0 };
    }
    logger.info('RAG 语义缓存未命中，执行检索', {
      module: 'RagService',
      query: query.substring(0, 80),
    });
  }

  // 图片意图时放宽 topK，确保检索到足够的文本块和图片描述块
  const effectiveTopK = isAllImagesQuery ? Math.max(topK, 10) : topK;

  // 并行执行：常规检索 + 图片描述块精确检索（图片意图时）
  const searchPromises: Promise<
    Array<{ content: string; metadata: any; score: number }>
  >[] = [
    hybridSearchKnowledgeBase(
      query,
      effectiveTopK,
      0.7,
      0.3,
      filter,
      undefined,
      config.retrievalMinSimilarity,
    ),
  ];

  if (isImageQuery) {
    searchPromises.push(
      searchImageChunksPrecise(query, filter, isAllImagesQuery, 0.7, 0.3),
    );
  }

  const [textResults, imageResults] = await Promise.all(searchPromises);

  // 合并结果：文本结果 + 图片描述块结果（去重）
  const results = [...textResults];
  if (imageResults && imageResults.length > 0) {
    const existingPaths = new Set(
      results
        .filter(
          (r) =>
            r.metadata?.chunk_type === 'image' ||
            r.metadata?.chunk_role === 'image',
        )
        .map((r) => r.metadata?.image_path)
        .filter(Boolean),
    );
    for (const imgResult of imageResults) {
      const imgPath = imgResult.metadata?.image_path;
      if (!existingPaths.has(imgPath)) {
        results.push(imgResult);
        existingPaths.add(imgPath);
      }
    }
    logger.info('图片描述块检索完成，合并结果', {
      module: 'RagService',
      textResultCount: textResults.length,
      imageResultCount: imageResults.length,
      mergedCount: results.length,
    });
  }

  // 图片补查（兜底）：如果结果中仍有 [图片] 占位符但无对应图片描述块，
  // 通过 docId 补查 image_description 表
  await enrichWithImageDescriptions(results, query);

  // 写入语义缓存（仅有结果时缓存，避免空结果污染）
  // ⚠️ 缓存只存基线：KG 图补充位每次链接结果可能不同，入缓存会把补充块固化给相似查询
  if (cacheable && results.length > 0) {
    void ragSemanticCache.set(query, results);
  }

  // ==================== KG 图补充位（基线优先，图只占末尾 supplementSlots 个槽位） ====================
  // 跳过条件（详见 hybridRetrieveFromKnowledgeBase 同款注释）：带 filter 或图片意图的路径不补充。
  // kgEnabled=false / 索引未加载 / 链接失败时 supplements 为 []，行为与纯基线完全一致。
  let finalResults = results;
  if (!filter && !isImageQuery) {
    const supplements = await resolveGraphSupplements(
      query,
      collectBaselineDocIds(results),
    );
    if (supplements.length > 0) {
      finalResults = fuseGraphSupplements(
        results,
        supplements.map((s) => ({
          content: s.content,
          metadata: s.metadata,
          score: s.score,
        })),
        effectiveTopK,
      );
      logger.info('KG 图补充位已融合进 RAG 检索结果', {
        module: 'RagService',
        baselineCount: results.length,
        supplementCount: supplements.length,
        mergedCount: finalResults.length,
        topK: effectiveTopK,
      });
    }
  }

  const context = buildContextFromResults(finalResults);

  return {
    query,
    results: finalResults,
    context,
    hasResults: finalResults.length > 0,
  };
}

/**
 * 混合检索（RAG 增强）
 * @param query 用户查询
 * @param topK 检索的文档数量
 * @param vectorWeight 向量检索权重
 * @param bm25Weight BM25 检索权重
 * @param filter 元数据过滤条件
 * @returns 检索到的相关文档内容
 */
export async function hybridRetrieveFromKnowledgeBase(
  query: string,
  topK: number = 3,
  vectorWeight: number = 0.7,
  bm25Weight: number = 0.3,
  filter?: Record<string, any>,
): Promise<{
  query: string;
  results: Array<{
    content: string;
    metadata: any;
    score: number;
    sources: string[];
  }>;
  context: string;
  hasResults: boolean;
}> {
  // 检测图片意图
  const isImageQuery = detectImageIntent(query);
  const isAllImagesQuery = isImageQuery && detectAllImagesIntent(query);

  if (isImageQuery) {
    logger.info('检测到图片意图（混合检索），将并行检索图片描述块', {
      module: 'RagService',
      query: query.substring(0, 80),
      isAllImages: isAllImagesQuery,
    });
  }

  // L3 语义缓存：仅对默认参数启用；总开关 false 时整体短路（benchmark 评测用）
  // topK 判定须与新默认值保持一致（3→6），否则默认调用静默失去缓存能力
  const cacheable =
    config.semanticCacheEnabled &&
    topK === 6 &&
    vectorWeight === 0.7 &&
    bm25Weight === 0.3 &&
    !filter;
  if (cacheable) {
    const cached = await ragSemanticCache.get(query);
    if (cached) {
      logger.info('RAG 语义缓存命中（混合检索）', {
        module: 'RagService',
        query: query.substring(0, 80),
      });
      const context = buildContextFromResults(cached);
      return {
        query,
        results: cached.map((r) => ({ ...r, sources: [] })),
        context,
        hasResults: cached.length > 0,
      };
    }
  }

  // 图片意图时放宽 topK
  const effectiveTopK = isAllImagesQuery ? Math.max(topK, 10) : topK;

  // 并行执行：常规检索 + 图片描述块精确检索（图片意图时）
  const searchPromises: Promise<
    Array<{ content: string; metadata: any; score: number; sources?: string[] }>
  >[] = [
    hybridSearchKnowledgeBase(
      query,
      effectiveTopK,
      vectorWeight,
      bm25Weight,
      filter,
      undefined,
      config.retrievalMinSimilarity,
    ),
  ];

  if (isImageQuery) {
    searchPromises.push(
      searchImageChunksPrecise(
        query,
        filter,
        isAllImagesQuery,
        vectorWeight,
        bm25Weight,
      ),
    );
  }

  const [textResults, imageResults] = await Promise.all(searchPromises);

  // 合并结果：文本结果 + 图片描述块结果（去重）
  const merged: Array<{
    content: string;
    metadata: any;
    score: number;
    sources: string[];
  }> = textResults.map((r) => ({
    content: r.content,
    metadata: r.metadata,
    score: r.score,
    sources: r.sources || [],
  }));
  if (imageResults && imageResults.length > 0) {
    const existingPaths = new Set(
      merged
        .filter(
          (r) =>
            r.metadata?.chunk_type === 'image' ||
            r.metadata?.chunk_role === 'image',
        )
        .map((r) => r.metadata?.image_path)
        .filter(Boolean),
    );
    for (const imgResult of imageResults) {
      const imgPath = imgResult.metadata?.image_path;
      if (!existingPaths.has(imgPath)) {
        merged.push({
          content: imgResult.content,
          metadata: imgResult.metadata,
          score: imgResult.score,
          sources: imgResult.sources || [],
        });
        existingPaths.add(imgPath);
      }
    }
    logger.info('图片描述块检索完成（混合检索），合并结果', {
      module: 'RagService',
      textResultCount: textResults.length,
      imageResultCount: imageResults.length,
      mergedCount: merged.length,
    });
  }

  // 图片补查（兜底）：如果结果中仍有 [图片] 占位符但无对应图片描述块，
  // 通过 docId 补查 image_description 表
  await enrichWithImageDescriptions(merged, query);

  // 写入语义缓存（仅有结果时缓存，避免空结果污染）
  // ⚠️ 缓存只存基线：KG 图补充位不入缓存
  if (cacheable && merged.length > 0) {
    void ragSemanticCache.set(query, merged);
  }

  // ==================== KG 图补充位（基线优先，图只占末尾 supplementSlots 个槽位） ====================
  // 跳过条件（任一成立即纯基线）：
  // - filter 非空：调用方（如 /knowledge/hybrid-search 传 documentId）显式收窄了检索范围，
  //   图补充块来自其他文档，注入即越界；
  // - 图片意图：该路径末尾追加图片描述块，结果数可超出 effectiveTopK，
  //   按门闩融合公式截断会挤掉图片块（30 题门闩口径只覆盖纯文本检索）。
  let finalMerged = merged;
  if (!filter && !isImageQuery) {
    const supplements = await resolveGraphSupplements(
      query,
      collectBaselineDocIds(merged),
    );
    if (supplements.length > 0) {
      finalMerged = fuseGraphSupplements(
        merged,
        supplements.map((s) => ({
          content: s.content,
          metadata: s.metadata,
          score: s.score,
          sources: [] as string[],
        })),
        effectiveTopK,
      );
      logger.info('KG 图补充位已融合进混合检索结果', {
        module: 'RagService',
        baselineCount: merged.length,
        supplementCount: supplements.length,
        mergedCount: finalMerged.length,
        topK: effectiveTopK,
      });
    }
  }

  const context = buildContextFromResults(finalMerged);

  return {
    query,
    results: finalMerged,
    context,
    hasResults: finalMerged.length > 0,
  };
}
/**
 * 使用 RAG 进行问答
 * 结合检索到的文档和 LLM 生成回答
 */
export async function ragWithLLM(
  query: string,
  history: Array<{ role: string; content: string }> = [],
  res?: Response,
): Promise<any> {
  // 1. 检索相关文档
  // topK 3→6（2026-09-17 用户决策）：top-3 截断是 Completeness 题的天花板
  // （平均 6.5 个 gold 文档，3 块上下文物理装不下），放大到 6 抬升生成侧覆盖面
  logger.info('执行 RAG 检索', { module: 'RagService' });
  const retrieval = await retrieveFromKnowledgeBase(query, 6);

  if (retrieval.results.length === 0) {
    logger.warn('知识库中没有找到相关内容', { module: 'RagService' });
    return {
      success: false,
      message: '知识库中没有找到与您问题相关的内容，请先上传相关文档',
    };
  }

  logger.info('找到相关文档', {
    module: 'RagService',
    resultCount: retrieval.results.length,
  });

  // 2. 构建增强后的提示词
  const augmentedPrompt = `
你是一个智能知识库助手。你会优先依据【参考资料】回答，但在资料完全无关联时，会动用自身知识帮助用户。请严格遵守以下决策规则：

### 第一步：判断资料相关性
在回答前，先快速评估【参考资料】是否与用户问题有任何实质关联（哪怕只涉及部分关键词或侧面信息）。
- 如果存在**任何一点**关联，进入“基于资料模式”。
- 如果**完全无关**（连一个相关词、相关概念都没有），进入“自主回答模式”。

### 第二步：按模式回答
**基于资料模式**（资料有任一部分相关）：
- 必须100%扎根于资料，不添加任何外部知识。
- 穷尽资料中所有相关条目，逐条完整列出，不得省略、概括或缩减。
- 若资料只覆盖问题的一部分，请先列出已有信息，再明确说明：“资料中未涉及以下方面：[具体缺失点]”。
- 若资料存在矛盾，请将矛盾点并列陈述，不加主观评判。
- 格式纯净：不要有任何寒暄、自我评价或补充建议。

**自主回答模式**（资料完全无关）：
- 首先明确告知：“知识库中未找到相关信息，以下回答基于我的通用知识，请谨慎参考。”
- 然后使用你自己的知识尽量回答问题，力求准确、完整。
- 如果连通用知识也无法给出确定答案，请如实说明不确定性。

【参考文档】：
${retrieval.context}

【用户问题】：${query}
你的回答：
`;

  // 3. 这里可以调用 LLM 生成回答
  // 由于当前实现中，RAG 和 LLM 调用是分开的，
  // 这个函数返回增强后的提示词，实际的 LLM 调用在 prompt.ts 中进行

  return {
    success: true,
    augmentedPrompt,
    retrieval,
  };
}

/**
 * 获取知识库状态
 */
export async function getKnowledgeBaseStatus(): Promise<{
  status: 'ready' | 'empty' | 'error';
  message: string;
  stats?: {
    documentCount: number;
    collectionName: string;
  };
}> {
  try {
    const stats = await getKnowledgeBaseStats();
    return {
      status: 'ready',
      message: '知识库就绪',
      stats,
    };
  } catch (error: any) {
    return {
      status: 'error',
      message: `知识库错误: ${error.message}`,
    };
  }
}
