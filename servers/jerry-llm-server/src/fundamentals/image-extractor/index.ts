/**
 * 图片提取器统一出口与类型定义
 *
 * 各文档类型的图片提取器放在同目录下：
 * - pdf-mineru.ts: MinerU 路径（直接从 SDK 返回的 images 数组提取）
 * - pdf-pdfjs.ts: pdfjs 降级路径（Slice 4 引入）
 * - word.ts: Word 文档（Slice 4 引入）
 * - excel.ts: Excel 文档（暂未实现，后续按需引入）
 *
 * 每个提取器返回统一的 ImageAsset 数组，供 vision-translator 消费。
 */

/**
 * 从文档中提取的图片资源
 *
 * 设计原则：
 * - buffer 携带二进制内容，用于 VLM 调用和落盘
 * - surroundingText 由调用方在解析阶段填充（从原文上下文提取）
 * - caption / page / section 尽量提取，缺失则为 null
 */
export interface ImageAsset {
  /** 图片二进制内容 */
  buffer: Buffer;

  /** 图片在文档中的索引（0-based，用于落盘文件名和元数据） */
  sourceIndex: number;

  /** 原文图注（如"图1：系统架构图"），缺失则为 null */
  caption: string | null;

  /** 所在页码（PDF 才有意义），缺失则为 null */
  page: number | null;

  /** 所在章节（如"3.2 系统设计"），缺失则为 null */
  section: string | null;

  /** 前后文摘要（最多 500 字，用于 VLM Prompt 和反查） */
  surroundingText: string;

  /** 原始图片在 ZIP/markdown 中的路径（MinerU 返回的 path 字段） */
  originalPath: string;

  /** 图片来源类型：内嵌图片 or 扫描件渲染页 */
  sourceType: 'embedded' | 'scanned_page';
}

/**
 * 解析后的文档
 *
 * parseDocument 的返回值，包含纯文本和图片资源列表。
 * 各解析器（PDF/Word/Excel）都返回此结构，无图片的文档 images 为空数组。
 */
export interface ParsedDocument {
  /** 提取的纯文本内容（含 Markdown 标记，供切分器使用） */
  text: string;

  /** 提取的图片资源列表（可能为空） */
  images: ImageAsset[];

  /**
   * PDF 解析质量报告（可选，仅 PDF 路径填充）：
   * 门禁拒绝（verdict='reject'）时 parseDocument 直接抛 PdfQualityGateError，
   * 能走到返回值说明至少是 low 及以上；上游据此做"低质量标记"与日志。
   */
  pdfQuality?: import('../pdf-quality-gate.js').PdfQualityReport;

  /**
   * 来源格式标识（可选）。目前仅 Excel 解析器填充 'xlsx'：
   * 前端编辑器据此把 sheet 结构化文本二次转换为网格表格；
   * 其他解析器不填（undefined），前端按普通文档渲染，零回归。
   */
  sourceFormat?: 'xlsx';

  /** Excel 各 sheet 名称（仅 sourceFormat='xlsx' 时有值，供前端展示/校验） */
  sheetNames?: string[];

  /**
   * 图片占位符与 ImageAsset 的配对表（可选，按占位符出现顺序）。
   *
   * 为什么需要：占位符编号 N = 正文中第 N 个图片引用的出现顺序，而 images
   * 数组顺序 = 提取器遍历顺序（MinerU 是 API 返回顺序）——两者不一定一致，
   * 按 N-1 直接索引 images 会图错位。此数组的第 N-1 项是第 N 个占位符对应
   * 图片的 originalPath，消费方用它精确匹配 images（见 image-placeholder.ts）。
   * Word 路径占位符无编号，按顺序对应本数组顺序（DOM 顺序，天然一致）。
   */
  imageRefPaths?: string[];

  /**
   * 结构化 HTML（可选，仅 Word 路径填充）：mammoth 语义 HTML，图片引用为
   * <img data-asset-index="N">。存在时编辑器 contentJson 优先走
   * html-to-tiptap 直转（表格/标题/列表/加粗完整保留），markdown 路径仅作
   * 其他格式的转换器。
   */
  html?: string;
}
