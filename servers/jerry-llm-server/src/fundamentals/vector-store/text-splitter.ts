/**
 * 向量存储 — 文本切分器
 *
 * 提供不同文件类型的文本切分策略：
 * - 通用文本切分器（默认）
 * - 代码文件切分器（按语言识别）
 * - Markdown 切分器（按标题层级）
 * - Parent-Child 切分器（小粒度检索 + 大粒度上下文）
 *
 * 切分器本身无状态，不依赖向量存储的共享状态。
 */

import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
// sheet 结构化文本的标题/指令行正则（三方对齐：parseExcelFile 产出 / 编辑器
// table-convert / 本模块检测，单一事实来源在 document-parser，勿单侧复制）
import {
  SHEET_HEADING_RE,
  HEADER_ROW_RE,
  TOTAL_ROW_RE,
  LOOKUP_FILL_RE,
} from '../document-parser.js';

// ==================== 切分参数 ====================

/** 默认切分块大小 */
export const DEFAULT_CHUNK_SIZE = 500;

/** 默认切分块重叠大小 */
export const DEFAULT_CHUNK_OVERLAP = 50;

/** Parent-Child 切分：父块默认大小 */
export const DEFAULT_PARENT_CHUNK_SIZE = 1500;

/** Parent-Child 切分：父块默认重叠 */
export const DEFAULT_PARENT_CHUNK_OVERLAP = 200;

/** Parent-Child 切分：子块默认大小 */
export const DEFAULT_CHILD_CHUNK_SIZE = 300;

/** Parent-Child 切分：子块默认重叠 */
export const DEFAULT_CHILD_CHUNK_OVERLAP = 50;

export type AdaptiveDocumentType =
  | 'markdown'
  | 'code'
  | 'pdf'
  | 'word'
  | 'text'
  | 'default';

export interface AdaptiveChunkingProfile {
  documentType: AdaptiveDocumentType;
  chunkSize: number;
  chunkOverlap: number;
  parentChunkSize: number;
  parentChunkOverlap: number;
  childChunkSize: number;
  childChunkOverlap: number;
}

// ==================== 结构感知分块（Phase 2a，plan 4.1/4.2/4.2b） ====================

/** 清单条目结构（检测 + 条目切分共用） */
export interface ListEntry {
  /** 条目全文（多行条目为行重组后的合并文本） */
  text: string;
  /** 条目在原文中的起始行号 */
  startLine: number;
  /** 条目在原文中的结束行号（含） */
  endLine: number;
  /**
   * 条目来源类型（plan 4.4）：'table-row' = xlsx sheet 的 CSV 数据行。
   * 表格行条目在坐标侧强制整行 span（INV-4：行内字符级坐标在编辑器
   * tableRow 节点上没有意义）；清单条目不写（undefined）。
   */
  kind?: 'table-row';
}

/** 表格行条目类型（ListEntry.kind 的非空收窄，供下游元数据/坐标链路引用） */
export type TableEntryKind = NonNullable<ListEntry['kind']>;

/**
 * 子块 → 编辑器块匹配（plan 5.3 nodeId 持久化）：
 * 把切分产出的子块文本与 contentJson 提取的块列表对齐，命中唯一块时返回其
 * nodeId（写入向量库元数据 node_id，引用定位的"找块"首选坐标）。
 *
 * 匹配规则（归一化 = 去全部空白，与编辑器 normalizeAnchorText 同口径）：
 * - 归一化相等 → 命中（条目化子块 = 单块文本的典型形态）；
 * - 块归一化文本**包含**子块归一化文本且子块 ≥ 8 字 → 候选（通用切分子块
 *   可能是块内片段）；候选多于一个 → 歧义放弃（宁缺勿错，G2 不给错定位）；
 * - 无 nodeId 的块不参与匹配（存量块），跨块子块（拼接两个块）自然无命中。
 */
export function matchChildChunkToBlocks(
  childText: string,
  blocks: Array<{ nodeId: string; text: string }>,
): string | undefined {
  const norm = (s: string): string => s.replace(/\s+/g, '');
  const nc = norm(childText);
  if (!nc) return undefined;
  let hit: string | undefined;
  for (const block of blocks) {
    if (!block.nodeId) continue;
    const nb = norm(block.text);
    if (!nb) continue;
    const matched = nb === nc || (nc.length >= 8 && nb.includes(nc));
    if (!matched) continue;
    if (hit !== undefined && hit !== block.nodeId) return undefined;
    hit = block.nodeId;
  }
  return hit;
}

/** 清单检测结果 */
export interface ListDetection {
  /** 判定为清单：条目列表 */
  entries: ListEntry[];
  /** 检测依据（日志/测试断言用） */
  reason: string;
}

/** 连续清单行数下限：低于此值不按清单处理（零散 URL 是正常叙述内容） */
export const LIST_MIN_LINES = 3;
/** 含 URL 行占比下限（检测行数范围内） */
export const LIST_URL_RATIO = 0.6;
/** 单个清单条目超长上限：超过则该条目不作为独立子块（避免单条目子块过大），
 * 让位给通用切分器在条目内部再切。A4 三行条目 ≈ 300 字符，800 给足余量 */
export const LIST_MAX_ENTRY_CHARS = 800;
/** 检测扫描的行窗口上限：清单特征只看文档开头附近（链接清单通常位于开头/
 * 单独小节），全文扫描会把"正文里偶尔出现 3 个 URL"的叙述段落误判 */
const LIST_DETECT_WINDOW_LINES = 120;
/** 表格行条目数下限（plan 4.4）：低于此数不按表格结构条目化（与清单同阈值，
 * 零散逗号行是正常叙述内容） */
const TABLE_ROW_MIN_LINES = LIST_MIN_LINES;

/** URL 识别正则（http/https/www. 前缀，与前端链接识别口径一致） */
const URL_LINE_RE = /(?:https?:\/\/|www\.)\S+/i;
/** 代码围栏行 */
const FENCE_LINE_RE = /^\s*```/;

/**
 * 行重组（plan 4.2b）：把被硬换行打断的条目合并回逻辑行。
 *
 * docx/pdf 解析产物会在列宽处折行（URL 断成两半、密码单独一行），逐行检测
 * 会漏判。启发式规则（保守，只合并"几乎确定是折行"的情况）：
 * - 上一行以 URL 结尾或含 URL 且无行结尾标点，下一行以 URL 开头 → 合并；
 * - 上一行是"标题： "结尾的短行（冒号悬空），下一行含 URL/凭据 → 合并；
 * - 上一行非空、无句末标点（。！？；），且下一行以 URL 开头 → 合并。
 * 规则失败（不该合并的被合并）只影响条目边界，不影响"是否清单"的判定
 * （合并后的行仍含 URL），误合条目仍是完整文本，引用粒度退化为"两条并一条"，
 * 不产生错误定位。
 */
export function reflowBrokenEntries(lines: string[]): string[] {
  const output: string[] = [];
  for (const line of lines) {
    const prev = output[output.length - 1];
    if (
      prev &&
      prev.length > 0 &&
      line.length > 0 &&
      shouldMergeWithPrev(prev, line)
    ) {
      output[output.length - 1] =
        `${prev}${prev.endsWith('-') ? '' : ' '}${line}`;
    } else {
      output.push(line);
    }
  }
  return output;
}

/** 折行合并判定（reflowBrokenEntries 的谓词，独立导出便于测试） */
function shouldMergeWithPrev(prev: string, line: string): boolean {
  const prevTrim = prev.trim();
  const lineTrim = line.trim();
  // 前行以句末标点收尾 → 是完整行，不合并
  if (/[。！？；.!?;]$/.test(prevTrim)) return false;
  // 前行 URL 折断特征：以域名片段收尾（无路径斜杠后的内容收尾）且下一行
  // 以 "." 或 "/" 开头 → URL 中段被硬换行切断（如 "xetslk" + ".com/s/..."）
  if (
    URL_LINE_RE.test(prevTrim) &&
    /^[./]/.test(lineTrim) &&
    !URL_LINE_RE.test(lineTrim)
  ) {
    return true;
  }
  // 前行冒号悬空（"密码：" 后面断了）→ 凭据值被折到下一行。
  // 注意在 URL 折断判定之后：以 URL 开头且冒号悬空的行，下一行是凭据值
  if (
    /(?:提取码|密码|密钥|访问码|passcode|password|token|key)\s*[:：]\s*$/i.test(
      prevTrim,
    )
  ) {
    return true;
  }
  // 上面两个判定未命中且前行已含完整 URL → 已是完整条目，不再合并
  // （两个完整 URL 行相邻是清单的常态，合并会把两条并成一条）
  if (URL_LINE_RE.test(prevTrim)) return false;
  // 前行非空、无句末标点、不含 URL，当前行以 URL 开头 → 描述文字与 URL 被折开
  if (/^(?:https?:\/\/|www\.)/i.test(lineTrim)) {
    return true;
  }
  return false;
}

/**
 * 清单结构检测（plan 4.1）：
 * 行窗口内（前 120 行）连续 ≥ LIST_MIN_LINES 行含 URL（或 URL+凭据加权判定），
 * 且 URL 行占比 ≥ LIST_URL_RATIO → 判定为链接清单。
 *
 * 排除规则：
 * - 代码围栏内的行不参与（围栏里的 URL 是代码示例不是清单条目）——围栏状态机：
 *   开围栏后跳过所有行直到闭围栏；
 * - 超长不切（见 LIST_MAX_ENTRY_CHARS 单条目上限）；
 * - md 有序列表（"1. "）与无序列表（"- "）前缀在条目文本中保留（编辑器
 *   渲染需要前缀语义），检测不受前缀影响。
 *
 * 段判定规则：URL 行开启/延续段；**无 URL 的行一律断段**（包括凭据折行行——
 * 折行合并发生在条目切分阶段的 reflow，检测阶段保持"URL 行连续性"这一单一
 * 判据，避免占比虚高/虚低的边界纠缠）。凭据折行（"密码：A1" 单独一行）会把
 * URL 行段切开成多段，只要每段 ≥ LIST_MIN_LINES 仍能各自判定——条目切分时
 * reflow 会把凭据行并回所属条目，语义正确。
 *
 * @returns 检测结果；非清单返回 null（调用方走通用切分路径）
 */
export function detectListLikeStructure(text: string): ListDetection | null {
  // plan 4.2b：检测与条目切分共用同一逻辑视图——先对全窗口行做折行重组
  // （URL 断行 / 凭据悬空合并回所属条目），再在重组后的"逻辑行"上做 URL
  // 连续性判定。凭据折行（"密码：A1" 单独成行）不再切碎 URL 段
  const rawLines = text.split('\n').slice(0, LIST_DETECT_WINDOW_LINES);
  const lines = reflowBrokenEntries(rawLines);
  // 找最长连续 URL 行段（围栏内跳过、空行/非 URL 行分段）
  let best: { start: number; end: number; urlLines: number } | null = null;
  let runStart = -1;
  let urlCount = 0;
  let inFence = false;
  const flush = (endExclusive: number): void => {
    if (runStart >= 0) {
      const len = endExclusive - runStart;
      if (
        len >= LIST_MIN_LINES &&
        (best === null || urlCount > (best as { urlLines: number }).urlLines)
      ) {
        best = { start: runStart, end: endExclusive - 1, urlLines: urlCount };
      }
    }
    runStart = -1;
    urlCount = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // 围栏状态机：``` 开关（与 citation-align 的围栏处理同语义）
    if (FENCE_LINE_RE.test(line)) {
      if (inFence) {
        inFence = false; // 闭围栏
      } else {
        flush(i); // 开围栏：断段并进入跳过状态
        inFence = true;
      }
      continue;
    }
    if (inFence) continue; // 围栏内所有行不参与检测
    if (line.trim() === '') {
      flush(i);
      continue;
    }
    if (URL_LINE_RE.test(line)) {
      if (runStart < 0) runStart = i;
      urlCount++;
    } else {
      // 无 URL 行（含凭据折行行、叙述行）一律断段
      flush(i);
    }
  }
  flush(lines.length);

  if (!best) return null;
  const seg = best as { start: number; end: number; urlLines: number };
  const segLen = seg.end - seg.start + 1;
  if (segLen < LIST_MIN_LINES || seg.urlLines / segLen < LIST_URL_RATIO) {
    return null;
  }
  const reason = `连续 ${segLen} 行含 URL（占比 ${((seg.urlLines / segLen) * 100).toFixed(0)}% ≥ ${LIST_URL_RATIO * 100}%）`;

  // 条目切分：lines 已是 reflow 后的逻辑行（检测与切分共用同一视图，plan 4.2b），
  // 段范围内每一逻辑行 = 一个条目；startLine/endLine 是逻辑行号（供
  // splitParentByEntries 计算条目段外的叙述文字范围）
  const entries: ListEntry[] = [];
  for (let i = seg.start; i <= seg.end; i++) {
    const entryText = (lines[i] ?? '').trim();
    // 空行 / 无 URL 逻辑行不成条（孤立凭据行已被 reflow 并入；兜底排除）
    if (!entryText || !URL_LINE_RE.test(entryText)) continue;
    entries.push({ text: entryText, startLine: i, endLine: i });
  }
  if (entries.length < LIST_MIN_LINES) return null;
  return { entries, reason };
}

/**
 * 表格行结构检测（plan 4.4）：xlsx sheet 结构化文本中的 CSV 数据行按行条目化。
 *
 * sheet 结构化文本形态（parseExcelFile 产出）：`Sheet: 名称` 标题行 + 可选指令行
 * （HeaderRow / TotalRow / LookupFill，与数据行同处一个块内）+ CSV 数据行
 * （sheet_to_csv 产物，一行一条记录，行内格用 ',' 分隔）。
 *
 * 检测判据：
 * - 首个 `Sheet:` 标题行开启 sheet 块状态，其后的含逗号行均为 CSV 数据行候选
 *   （SheetJS 对含逗号的单元格必然加引号包裹，数据行实际必然含 ','；
 *   指令行的 `TotalRow: 3,5` 形态逗号由指令正则显式排除）；
 * - 全部候选行 ≥ TABLE_ROW_MIN_LINES 才判定为表格结构（与清单检测同一保守
 *   阈值：零散逗号行是正常叙述内容）；
 * - 单列表（数据行无逗号）不可检测，退回通用切分路径——引用定位不受影响
 *   （编辑器 highlightTableRowByText 行序贯兜底覆盖此形态）。
 *
 * docx 表格说明：docx 表格经 mammoth→HTML→纯文本提取后是"每行一行、格内文本
 * 直连"的形态（无分隔符），与叙述行不可区分，无法在分块侧检测——docx 表格
 * 引用走通用切分 + 编辑器表格行文本匹配兜底（现有通道，行为不变）。
 *
 * 误判代价分析（为什么可以放宽）：误把含逗号的叙述行判为表格行的代价只是
 * "该行成为独立子块 + 引用时整行高亮"——子块文本仍是逐字原文，编辑器对普通
 * 段落整行高亮与句级高亮视觉等价，不产生错误定位。
 *
 * @returns 表格行条目列表；非表格结构返回 null（调用方走清单/通用切分路径）
 */
export function detectTableRowsStructure(text: string): ListEntry[] | null {
  const lines = text.split('\n');
  const entries: ListEntry[] = [];
  let inSheet = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    // Sheet 标题行开启块状态（xlsx 文档 = 多个 sheet 块以空行相连，
    // 标题行之后的全部内容都属于当前或后续 sheet 块）
    if (SHEET_HEADING_RE.test(trimmed)) {
      inSheet = true;
      continue;
    }
    if (!inSheet || trimmed === '') continue;
    // 结构指令行是元数据声明不是数据行（TotalRow: 3,5 含逗号必须显式排除）
    if (
      HEADER_ROW_RE.test(trimmed) ||
      TOTAL_ROW_RE.test(trimmed) ||
      LOOKUP_FILL_RE.test(trimmed)
    ) {
      continue;
    }
    // CSV 数据行：行内含逗号分隔
    if (!trimmed.includes(',')) continue;
    entries.push({
      text: trimmed,
      startLine: i,
      endLine: i,
      kind: 'table-row',
    });
  }
  if (entries.length < TABLE_ROW_MIN_LINES) return null;
  return entries;
}

/**
 * 条目化子块切分（plan 4.1/4.2/4.4）：清单条目与表格行条目共用同一实现——
 * 父块不再走通用 RecursiveCharacterTextSplitter，每个条目直接作为一个子块
 * （引用粒度 = 条目粒度，INV：条目是引用最小单位）。
 *
 * 条目超长（> LIST_MAX_ENTRY_CHARS）时该条目交给通用切分器在条目内部再切
 * （超长条目通常是叙述性内容混入，内部再切保证检索粒度一致）。
 *
 * @param parentText 父块全文
 * @param entries 检测出的条目列表（清单条目或表格行条目，kind 区分来源）
 * @param childSize 通用切分器块大小（超长条目内部切分用）
 * @param childOverlap 通用切分器重叠
 */
/** 逐条型文档的上下文分组大小：每 N 条条目同组（上下文组装按组取邻条） */
export const ENTRY_GROUP_SIZE = 8;

/** 行首列表标记：有序 "1. " / "1、" / "1) "，无序 "- " / "* " / "+ " */
const LIST_MARKER_RE = /^\s*(?:(\d+)\s*[.)、．]|[-*+])\s+/;

/**
 * 条目文本归一化（逐条型统一文本口径）：
 * 剥掉行首列表标记（序号/项目符号）与 markdown 强调标记，得到与编辑器
 * Tiptap 块纯文本一致的口径——入库子块文本与 contentJson 块文本对齐，
 * 引用定位的 nodeId 匹配（matchChildChunkToBlocks）才能命中；同时显式
 * 序号提取为 entryNo（"第 N 条"查询的确定性召回依据）。
 *
 * 只剥成对标记（`**x**` / `__x__`），不做全局字符替换——URL 里的下划线
 * 等正常字符不能被误删。
 */
export function normalizeEntryText(raw: string): {
  text: string;
  entryNo?: number;
} {
  const trimmed = raw.trim();
  const marker = LIST_MARKER_RE.exec(trimmed);
  const entryNo = marker && marker[1] ? parseInt(marker[1], 10) : undefined;
  let text = marker ? trimmed.slice(marker[0].length) : trimmed;
  // 只剥语义上的成对强调标记；`__` 需两侧非标识符字符（URL 里的 __ 不剥）
  text = text
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[^A-Za-z0-9_])__([^_]+)__(?![A-Za-z0-9_])/g, '$1$2');
  return { text: text.trim(), entryNo };
}

/** 非条目块（标题/引用/普通段落）元素类型判定：取首个非空行判据 */
export function classifyNonEntryBlock(
  text: string,
): 'heading' | 'quote' | 'paragraph' {
  const first =
    text
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? '';
  if (/^#{1,6}\s+/.test(first)) return 'heading';
  if (/^>\s?/.test(first)) return 'quote';
  return 'paragraph';
}

export async function splitParentByEntries(
  parentText: string,
  entries: ListEntry[],
  childSize: number,
  childOverlap: number,
): Promise<
  Array<{
    text: string;
    entryIndex: number;
    entryKind?: TableEntryKind;
    entryNo?: number;
    groupIndex?: number;
    /** 子块在父块原文中的起始偏移（section 路径定位用；归一化文本可能不在原文中，故以原始条目位置为准） */
    offsetInParent: number;
  }>
> {
  const results: Array<{
    text: string;
    entryIndex: number;
    entryKind?: TableEntryKind;
    entryNo?: number;
    groupIndex?: number;
    offsetInParent: number;
  }> = [];
  const fallbackSplitter = new RecursiveCharacterTextSplitter({
    chunkSize: childSize,
    chunkOverlap: childOverlap,
  });
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const isTableRow = entry.kind === 'table-row';
    // 清单条目统一文本口径（剥离列表标记/强调符）；表格行 CSV 原文即编辑器
    // 单元格连接口径，保持不动
    const normalized = isTableRow
      ? { text: entry.text.trim(), entryNo: undefined as number | undefined }
      : normalizeEntryText(entry.text);
    const entryText = normalized.text || entry.text.trim();
    const rawOffset = Math.max(0, parentText.indexOf(entry.text));
    const groupIndex = Math.floor(i / ENTRY_GROUP_SIZE);
    if (entryText.length <= LIST_MAX_ENTRY_CHARS) {
      results.push({
        text: entryText,
        entryIndex: i,
        entryKind: entry.kind,
        entryNo: normalized.entryNo,
        groupIndex,
        offsetInParent: rawOffset,
      });
    } else {
      // 超长条目：通用切分器内部再切（全部子块共享同一 entryIndex /
      // entryKind / entryNo / groupIndex——同一条目的多个检索片段引用同一
      // 来源条目，语义正确）
      const pieces = await fallbackSplitter.splitText(entryText);
      let localOffset = 0;
      for (const piece of pieces) {
        const pieceOffset = entryText.indexOf(piece, localOffset);
        results.push({
          text: piece,
          entryIndex: i,
          entryKind: entry.kind,
          entryNo: normalized.entryNo,
          groupIndex,
          offsetInParent: rawOffset + Math.max(0, pieceOffset),
        });
        localOffset =
          (pieceOffset >= 0 ? pieceOffset : localOffset) + piece.length;
      }
    }
  }
  // 父块中条目段之外的文本（清单前的叙述文字等）：不丢失，交给通用切分。
  // 判定方式：父块按逻辑行展开后，凡内容未被任何条目覆盖的行归为叙述文字
  // （entries 的行号是 reflow 逻辑行号，与原文行不再一一对应——用内容匹配
  // 而非行号匹配，避免 reflow 合并带来的行号漂移）
  const covered = new Set(entries.map((e) => e.text));
  const nonEntryLines: string[] = [];
  for (const line of parentText.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    if (!covered.has(t)) nonEntryLines.push(line);
  }
  if (nonEntryLines.length > 0) {
    const pieces = await fallbackSplitter.splitText(nonEntryLines.join('\n'));
    let searchFrom = 0;
    for (const piece of pieces) {
      const offset = parentText.indexOf(piece, searchFrom);
      results.push({
        text: piece,
        entryIndex: -1,
        offsetInParent: offset >= 0 ? offset : searchFrom,
      });
      searchFrom = (offset >= 0 ? offset : searchFrom) + piece.length;
    }
  }
  return results;
}

// ==================== Parent-Child 切分 ====================

/**
 * Parent-Child 切分结果
 */
export interface ParentChildChunk {
  /** 父块（大粒度，提供完整上下文） */
  parent: {
    text: string;
    index: number;
  };
  /** 子块列表（小粒度，用于精准检索） */
  children: Array<{
    text: string;
    index: number;
    /** 子块在父块文本中的起始偏移 */
    offsetInParent: number;
    /**
     * 清单条目序号（Phase 2a 结构感知分块，plan 4.2）：
     * 子块由条目切分产出时为条目在检测列表中的序号（0 起）；
     * 通用切分产出的子块 / 条目段之外的叙述文字为 undefined。
     * 入库后写入向量库元数据 entry_index，引用定位可精确到条目。
     */
    entryIndex?: number;
    /**
     * 条目来源类型（plan 4.4）：'table-row' = xlsx sheet CSV 数据行。
     * 入库后写入元数据 entry_kind，坐标侧据此强制整行 span（INV-4）。
     */
    entryKind?: TableEntryKind;
    /**
     * 条目显式序号（逐条型文档）：原文行首编号（"25. " / "25、" → 25）。
     * 无显式序号的列表条目为 undefined（不按位置补号，避免与用户认知错位）。
     */
    entryNo?: number;
    /**
     * 所属上下文分组序号（逐条型文档）：每 ENTRY_GROUP_SIZE 条一组，
     * 上下文组装按同组取邻条；非条目子块 / 非逐条型文档为 undefined。
     */
    groupIndex?: number;
    /**
     * 是否可参与检索并作为引用证据（默认 true）：逐条型文档中条目段之外的
     * 标题/导语等非证据块为 false（只作上下文，不当检索结果、不当来源）。
     */
    searchable?: boolean;
    /** 元素类型（逐条型分支产出；通用切分分支不写，下游默认视为可检索文本） */
    blockType?: 'list-item' | 'table-row' | 'heading' | 'quote' | 'paragraph';
  }>;
}

/**
 * Parent-Child 切分：将文档先切成大块（Parent），再将每个大块切成小块（Child）
 *
 * 检索时用 Child 匹配（精准），命中后返回 Parent 内容（完整上下文）。
 *
 * 父块切分器会根据 documentType 选择对应类型（Markdown 按标题层级、代码按语言结构），
 * 子块统一用通用 RecursiveCharacterTextSplitter（保证检索粒度一致）。
 *
 * @param text 文档文本
 * @param options 切分参数
 * @returns Parent-Child 切分结果数组
 */
export async function parentChildSplit(
  text: string,
  options?: {
    /** 父块大小，默认 1500 */
    parentChunkSize?: number;
    /** 父块重叠，默认 200 */
    parentChunkOverlap?: number;
    /** 子块大小，默认 300 */
    childChunkSize?: number;
    /** 子块重叠，默认 50 */
    childChunkOverlap?: number;
    /** 文档类型，决定父块切分器选择；默认 'default' 走通用切分 */
    documentType?: AdaptiveDocumentType;
    /** 文件扩展名（带点或不带点均可），code 类型时用于选择语言切分器 */
    fileType?: string;
    /**
     * 表格行块列表（plan 5.3 根因修复）：调用方从 contentJson 块列表筛出的
     * table-row 块（text = CSV 行文本，与 contentText 行文本同一序列化器产出，
     * 见 content-text.ts）。提供后按行扫描做**确定性分段**：文本行与块文本
     * 逐字相等的行切为独立表格段，每行一个 table-row 条目子块——docx 表格
     * 行由此获得条目级 chunk 与 nodeId。零误判：只有字节相等的行才命中，
     * 叙述性逗号行不受影响。xlsx 不传（走 Sheet: 协议检测既有路径）。
     */
    tableRowBlocks?: Array<{ nodeId: string; text: string }>;
  },
): Promise<ParentChildChunk[]> {
  const parentSize = options?.parentChunkSize ?? DEFAULT_PARENT_CHUNK_SIZE;
  const parentOverlap =
    options?.parentChunkOverlap ?? DEFAULT_PARENT_CHUNK_OVERLAP;
  const childSize = options?.childChunkSize ?? DEFAULT_CHILD_CHUNK_SIZE;
  const childOverlap =
    options?.childChunkOverlap ?? DEFAULT_CHILD_CHUNK_OVERLAP;
  const documentType = options?.documentType ?? 'default';

  // 第一步：切成父块 —— 根据文档类型选择切分器
  // Markdown 按标题层级切，代码按语言结构切，其他类型走通用切分
  let parentSplitter: RecursiveCharacterTextSplitter;
  if (documentType === 'markdown') {
    parentSplitter = markdownSplitter(parentSize, parentOverlap);
  } else if (documentType === 'code') {
    // codeSplitter 内部会归一化扩展名并选择语言，未识别时降级为通用切分
    parentSplitter = codeSplitter(
      options?.fileType || '',
      parentSize,
      parentOverlap,
    );
  } else {
    parentSplitter = new RecursiveCharacterTextSplitter({
      chunkSize: parentSize,
      chunkOverlap: parentOverlap,
    });
  }

  // 第二步：每个父块切成子块
  // 子块统一用通用切分器，保证不同文档类型的检索粒度一致
  const childSplitter = new RecursiveCharacterTextSplitter({
    chunkSize: childSize,
    chunkOverlap: childOverlap,
  });

  const results: ParentChildChunk[] = [];

  // ==================== 表格行确定性分段（plan 5.3 根因修复） ====================
  // 背景：docx 的 contentText 由 contentJson 再生（content-text.ts），表格行
  // 是 CSV 行文本；但 Sheet: 协议检测（detectTableRowsStructure）依赖 Sheet:
  // 标题行开启块状态，docx 表格前常无 h≤3 标题 → 检测不触发，行永远进不了
  // 条目化。这里直接用块列表做字节匹配分段：命中行文本的行 → 表格段，每行
  // 一个 table-row 条目子块（nodeId 由"同一序列化器产出"构造保证）。
  const rowMap = new Map<string, string>();
  for (const block of options?.tableRowBlocks ?? []) {
    if (block.text.trim()) rowMap.set(block.text.trim(), block.nodeId);
  }

  /** 文档分段：连续命中行合并为表格段，其余为叙述段（保持原文档顺序） */
  const segments: Array<
    { kind: 'text'; text: string } | { kind: 'table'; lines: string[] }
  > = [];
  if (rowMap.size > 0) {
    let textBuf: string[] = [];
    let rowBuf: string[] = [];
    const flushText = (): void => {
      if (textBuf.length > 0) {
        segments.push({ kind: 'text', text: textBuf.join('\n') });
        textBuf = [];
      }
    };
    const flushRows = (): void => {
      if (rowBuf.length > 0) {
        segments.push({ kind: 'table', lines: rowBuf });
        rowBuf = [];
      }
    };
    for (const line of text.split('\n')) {
      if (rowMap.has(line.trim())) {
        flushText();
        rowBuf.push(line);
      } else {
        flushRows();
        textBuf.push(line);
      }
    }
    flushText();
    flushRows();
  } else {
    segments.push({ kind: 'text', text });
  }

  // 超长行内部再切用（与 splitParentByEntries 的降级切分同口径）
  const fallbackEntrySplitter = new RecursiveCharacterTextSplitter({
    chunkSize: childSize,
    chunkOverlap: childOverlap,
  });
  /** 父块全局序号：跨段连续，保证 parent_${docIdx}_${index} 唯一 */
  let parentIndex = 0;

  for (const segment of segments) {
    // 表格段：每行 = 一个 table-row 条目子块（INV-4 整行高亮的坐标来源）。
    // 段内全部是命中块列表的行 → 全部可检索，无"叙述行被排除"风险
    if (segment.kind === 'table') {
      const parentText = segment.lines.join('\n');
      const children: ParentChildChunk['children'] = [];
      let childIdx = 0;
      let searchFrom = 0;
      for (let i = 0; i < segment.lines.length; i++) {
        const line = segment.lines[i];
        const offsetInParent = Math.max(
          0,
          parentText.indexOf(line, searchFrom),
        );
        searchFrom = offsetInParent + line.length;
        const groupIndex = Math.floor(i / ENTRY_GROUP_SIZE);
        if (line.length <= LIST_MAX_ENTRY_CHARS) {
          children.push({
            text: line,
            index: childIdx++,
            offsetInParent,
            entryIndex: i,
            entryKind: 'table-row',
            groupIndex,
            blockType: 'table-row',
          });
        } else {
          // 超长行：通用切分器内部再切，碎片共享同一 entry 坐标
          const pieces = await fallbackEntrySplitter.splitText(line);
          let localOffset = 0;
          for (const piece of pieces) {
            const pieceOffset = line.indexOf(piece, localOffset);
            children.push({
              text: piece,
              index: childIdx++,
              offsetInParent: offsetInParent + Math.max(0, pieceOffset),
              entryIndex: i,
              entryKind: 'table-row',
              groupIndex,
              blockType: 'table-row',
            });
            localOffset =
              (pieceOffset >= 0 ? pieceOffset : localOffset) + piece.length;
          }
        }
      }
      results.push({
        parent: { text: parentText, index: parentIndex++ },
        children,
      });
      continue;
    }

    // 叙述段：原通用切分（清单 / Sheet: 表格行协议检测照常生效）
    const parentTexts = await parentSplitter.splitText(segment.text);
    for (const parentText of parentTexts) {
      const pIdx = parentIndex++;

      // 结构感知分块（plan 4.1/4.4）：清单条目 / 表格行条目统一按"条目 = 子块"
      // 切分（共用 splitParentByEntries 实现，仅检测入口不同）。清单优先（URL
      // 清单形态更特异）；清单未命中再检测表格行。检测失败均走原通用切分路径，
      // 行为零变化（plan 4.1 异常降级）。通用切分器会把 300 字符的多条清单条目
      // / 多行 CSV 合并进一个子块，模型引用"第 3 条"时检索命中的子块横跨多条
      // 记录，引用定位无法精确到条目
      const listDetection = detectListLikeStructure(parentText);
      const entries = listDetection
        ? listDetection.entries
        : detectTableRowsStructure(parentText);
      if (entries) {
        const entryChildren = await splitParentByEntries(
          parentText,
          entries,
          childSize,
          childOverlap,
        );
        if (entryChildren.length > 0) {
          results.push({
            parent: { text: parentText, index: pIdx },
            children: entryChildren.map((c, idx) => {
              const isEntry = c.entryIndex >= 0;
              // 条目 → 可检索证据；条目段之外的标题/导语 → 非证据块（只作上下文）
              const blockType: ParentChildChunk['children'][number]['blockType'] =
                c.entryKind === 'table-row'
                  ? 'table-row'
                  : isEntry
                    ? 'list-item'
                    : classifyNonEntryBlock(c.text);
              return {
                text: c.text,
                index: idx,
                offsetInParent: c.offsetInParent,
                entryIndex: isEntry ? c.entryIndex : undefined,
                entryKind: c.entryKind,
                entryNo: c.entryNo,
                groupIndex: c.groupIndex,
                searchable: isEntry,
                blockType,
              };
            }),
          });
          continue;
        }
      }

      const childTexts = await childSplitter.splitText(parentText);

      const children: ParentChildChunk['children'] = [];
      let currentOffset = 0;

      for (let cIdx = 0; cIdx < childTexts.length; cIdx++) {
        const childText = childTexts[cIdx];
        // 计算子块在父块中的偏移量
        const offsetInParent = parentText.indexOf(childText, currentOffset);
        children.push({
          text: childText,
          index: cIdx,
          offsetInParent: offsetInParent >= 0 ? offsetInParent : currentOffset,
        });
        currentOffset =
          (offsetInParent >= 0 ? offsetInParent : currentOffset) +
          childText.length;
      }

      results.push({
        parent: { text: parentText, index: pIdx },
        children,
      });
    }
  }

  return results;
}

// ==================== 切分器工厂 ====================

/**
 * 通用文本切分器
 * 适用于纯文本、PDF 等无结构化标记的文档
 */
export function textSplitter(
  chunkSize: number = DEFAULT_CHUNK_SIZE,
  chunkOverlap: number = DEFAULT_CHUNK_OVERLAP,
): RecursiveCharacterTextSplitter {
  return new RecursiveCharacterTextSplitter({
    chunkSize,
    chunkOverlap,
  });
}

/**
 * 代码文件切分器
 * 根据文件类型自动选择对应语言的分隔符策略
 */
export function codeSplitter(
  fileType: string,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
  chunkOverlap: number = DEFAULT_CHUNK_OVERLAP,
): RecursiveCharacterTextSplitter {
  // 文件扩展名 → LangChain 支持的语言字符串映射
  const languageMap: Record<string, string> = {
    '.js': 'js',
    '.jsx': 'js',
    '.ts': 'js', // TypeScript 使用 JS 切分器（语法结构相似）
    '.tsx': 'js',
    '.py': 'python',
    '.java': 'java',
    '.cpp': 'cpp',
    '.c': 'cpp', // C 使用 C++ 切分器
    '.cs': 'cpp', // C# 使用 C++ 切分器（语法结构相似）
    '.go': 'go',
    '.rs': 'rust',
    '.rb': 'ruby',
    '.php': 'php',
    '.swift': 'swift',
  };

  const language = languageMap[fileType];

  if (language) {
    return RecursiveCharacterTextSplitter.fromLanguage(language as any, {
      chunkSize,
      chunkOverlap,
    });
  }

  // 未识别的代码文件，降级为通用切分
  return textSplitter(chunkSize, chunkOverlap);
}

/**
 * Markdown 切分器
 * 按标题层级（#, ##, ###）切分，保持章节完整性
 */
export function markdownSplitter(
  chunkSize: number = DEFAULT_CHUNK_SIZE,
  chunkOverlap: number = DEFAULT_CHUNK_OVERLAP,
): RecursiveCharacterTextSplitter {
  return RecursiveCharacterTextSplitter.fromLanguage('markdown' as any, {
    chunkSize,
    chunkOverlap,
  });
}

/**
 * 根据文件类型自动选择合适的切分器
 *
 * @param fileType 文件扩展名（如 '.md', '.py', '.txt'）
 * @param isMarkdown 是否为 Markdown 内容（优先于文件扩展名判断）
 */
export function getSplitterByFileType(
  fileType: string,
  isMarkdown: boolean = false,
  profile?: Pick<AdaptiveChunkingProfile, 'chunkSize' | 'chunkOverlap'>,
): RecursiveCharacterTextSplitter {
  const chunkSize = profile?.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const chunkOverlap = profile?.chunkOverlap ?? DEFAULT_CHUNK_OVERLAP;

  // 归一化扩展名为带点小写，兼容数据库里存 'pdf' 或 '.pdf' 两种格式
  const rawType = (fileType || '').toLowerCase();
  const normalizedType = rawType.startsWith('.')
    ? rawType
    : rawType
      ? `.${rawType}`
      : '';

  if (isMarkdown || normalizedType === '.md') {
    return markdownSplitter(chunkSize, chunkOverlap);
  }

  // 代码文件
  const codeExtensions = [
    '.js',
    '.jsx',
    '.ts',
    '.tsx',
    '.py',
    '.java',
    '.cpp',
    '.c',
    '.cs',
    '.go',
    '.rs',
    '.rb',
    '.php',
    '.swift',
  ];
  if (codeExtensions.includes(normalizedType)) {
    return codeSplitter(normalizedType, chunkSize, chunkOverlap);
  }

  // 默认：通用文本切分
  return textSplitter(chunkSize, chunkOverlap);
}

export function getAdaptiveChunkingProfile(options: {
  fileType?: string;
  mimeType?: string;
  content?: string;
}): AdaptiveChunkingProfile {
  // 统一扩展名格式为带点小写：数据库里可能存 'pdf' 也可能存 '.pdf'，这里归一化
  const rawType = (options.fileType || '').toLowerCase();
  const fileType = rawType.startsWith('.')
    ? rawType
    : rawType
      ? `.${rawType}`
      : '';
  const mimeType = (options.mimeType || '').toLowerCase();
  const content = options.content || '';
  const isMarkdown =
    fileType === '.md' ||
    mimeType.includes('markdown') ||
    isMarkdownContent(content);

  if (isMarkdown) {
    return {
      documentType: 'markdown',
      chunkSize: 800,
      chunkOverlap: 120,
      parentChunkSize: 1800,
      parentChunkOverlap: 240,
      childChunkSize: 420,
      childChunkOverlap: 70,
    };
  }

  const codeExtensions = [
    '.js',
    '.jsx',
    '.ts',
    '.tsx',
    '.py',
    '.java',
    '.cpp',
    '.c',
    '.cs',
    '.go',
    '.rs',
    '.rb',
    '.php',
    '.swift',
  ];
  if (codeExtensions.includes(fileType) || mimeType.startsWith('text/x-')) {
    return {
      documentType: 'code',
      chunkSize: 420,
      chunkOverlap: 80,
      parentChunkSize: 1200,
      parentChunkOverlap: 180,
      childChunkSize: 260,
      childChunkOverlap: 60,
    };
  }

  if (fileType === '.pdf' || mimeType.includes('pdf')) {
    return {
      documentType: 'pdf',
      chunkSize: 900,
      chunkOverlap: 150,
      parentChunkSize: 2200,
      parentChunkOverlap: 300,
      childChunkSize: 450,
      childChunkOverlap: 80,
    };
  }

  if (
    ['.doc', '.docx'].includes(fileType) ||
    mimeType.includes('wordprocessingml') ||
    mimeType.includes('msword')
  ) {
    return {
      documentType: 'word',
      chunkSize: 850,
      chunkOverlap: 140,
      parentChunkSize: 2000,
      parentChunkOverlap: 260,
      childChunkSize: 420,
      childChunkOverlap: 70,
    };
  }

  if (fileType === '.txt' || mimeType.startsWith('text/')) {
    return {
      documentType: 'text',
      chunkSize: 650,
      chunkOverlap: 100,
      parentChunkSize: 1600,
      parentChunkOverlap: 220,
      childChunkSize: 340,
      childChunkOverlap: 60,
    };
  }

  return {
    documentType: 'default',
    chunkSize: DEFAULT_CHUNK_SIZE,
    chunkOverlap: DEFAULT_CHUNK_OVERLAP,
    parentChunkSize: DEFAULT_PARENT_CHUNK_SIZE,
    parentChunkOverlap: DEFAULT_PARENT_CHUNK_OVERLAP,
    childChunkSize: DEFAULT_CHILD_CHUNK_SIZE,
    childChunkOverlap: DEFAULT_CHILD_CHUNK_OVERLAP,
  };
}

/**
 * 判断内容是否为 Markdown 格式
 * 通过检查常见 Markdown 标记来判断
 */
export function isMarkdownContent(content: string): boolean {
  const markdownPatterns = [
    /^#{1,6}\s/m, // 标题 # ## ###
    /\*\*[^*]+\*\*/, // 粗体 **text**
    /`[^`]+`/, // 行内代码 `code`
    /^\s*[-*+]\s/m, // 无序列表 - * +
    /^\s*\d+\.\s/m, // 有序列表 1. 2.
    /^\s*>\s/m, // 引用 >
    /\[.+\]\(.+\)/, // 链接 [text](url)
  ];

  let matchCount = 0;
  for (const pattern of markdownPatterns) {
    if (pattern.test(content)) {
      matchCount++;
    }
  }

  // 至少匹配 2 种 Markdown 模式才认为是 Markdown
  return matchCount >= 2;
}
