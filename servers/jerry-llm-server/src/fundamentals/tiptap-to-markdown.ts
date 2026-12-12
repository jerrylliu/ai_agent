/**
 * Tiptap JSONContent → markdown 反序列化器（纯函数，零依赖）
 *
 * 为什么存在：编辑器导出 docx 走 exportVersion → markdownToDocx，但服务端
 * 只有 contentText（编辑器 extractText 产物，标题已压成普通文字行）——
 * 直接喂给 markdownToDocx 会丢失标题层级，withToc 静态目录也会是空的
 * （2026-12-01 复查发现）。document.contentJson 保存了完整结构化内容，
 * 导出时用它反序列化回 markdown（标题 #/列表嵌套/表格/图片/mark 标记），
 * 无 contentJson 的旧文档回退 contentText 原路径。
 *
 * 与 markdown-to-tiptap 的转换互为逆过程（往返保真以编辑器节点模型为准）：
 * 标题 1~4 级 → #~####；bulletList/orderedList → -/1.（2 空格一层缩进，
 * 与生成侧嵌套约定一致）；blockquote → >；codeBlock → ``` 围栏；
 * image → ![alt](src)；table → GFM 管道表格（tableHeader 行 + 分隔行）；
 * bold/italic/code/link → 加粗、斜体、行内代码与链接标记。
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TiptapNode = Record<string, any>;

/** 单元格/行内文本里的管道符转义（防破坏表格列） */
function escapePipe(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/** 行内节点 → markdown 文本（marks 组装，嵌套 mark 按加粗>斜体>代码包裹） */
function inlineToMarkdown(node: TiptapNode): string {
  // 硬换行输出为"行尾两空格 + 换行"（CommonMark 语义），不能用裸 \n——
  // 裸换行在渲染时是软换行（合并成空格），Shift+Enter 的强制换行会丢失
  if (node.type === 'hardBreak') return '  \n';
  if (node.type === 'image') {
    const alt = String(node.attrs?.alt ?? '');
    const src = String(node.attrs?.src ?? '');
    return `![${alt}](${src})`;
  }
  if (node.type !== 'text') {
    // 未知行内节点：递归取子内容（不丢字）
    return (node.content ?? []).map(inlineToMarkdown).join('');
  }
  let text = node.text ?? '';
  // 表格单元格内换行会破坏行结构，压成空格
  text = text.replace(/\r?\n/g, ' ');
  const marks: TiptapNode[] = node.marks ?? [];
  const has = (t: string) => marks.some((m) => m.type === t);
  if (has('code')) {
    return `\`${text}\``;
  }
  if (has('link')) {
    const href = marks.find((m) => m.type === 'link')?.attrs?.href ?? '';
    return `[${text}](${href})`;
  }
  if (has('bold')) text = `**${text}**`;
  if (has('italic')) text = `*${text}*`;
  return text;
}

/** 节点数组 → 行内 markdown 串 */
function inlineJoin(nodes: TiptapNode[] | undefined): string {
  return (nodes ?? []).map(inlineToMarkdown).join('').trim();
}

/**
 * 列表项的块级内容 → markdown 行数组（listItem 内 paragraph + 嵌套 list）
 *
 * @param indent 本层列表标记前的空格数（顶层为 0）。嵌套层的缩进由**父项
 *        的内容列**决定（父标记宽度 + 1 个空格）：`- ` 是 2 列，`1. ` 是 3 列。
 *        此前统一按"每层 2 空格"输出，导致有序列表（内容列 3）下的子列表
 *        缩进不足，被 CommonMark 解析成同级列表——实测真实文档 9 个 `<ol>`
 *        往返后变成 17 个，子列表整体被提到顶层。
 * @param start 有序列表起始序号（Tiptap orderedList 的 start 属性）
 */
function listItemsToMarkdown(
  items: TiptapNode[],
  ordered: boolean,
  indent: number,
  lines: string[],
  start = 1,
): void {
  let seq = start;
  for (const item of items) {
    const marker = ordered ? `${seq++}.` : '-';
    const pad = ' '.repeat(indent);
    /** 内容列：嵌套 list / 续段 / 围栏都必须对齐到这里 */
    const contentPad = ' '.repeat(indent + marker.length + 1);
    // listItem 首段为文本；嵌套 list 在父行落行后再递归（保序：递归直接
    // 写 lines，若在遍历子内容时先行递归会插到父行之前）
    const parts: string[] = [];
    const nested: TiptapNode[] = [];
    const codeBlocks: TiptapNode[] = [];
    for (const child of item.content ?? []) {
      if (child.type === 'paragraph') {
        parts.push(inlineJoin(child.content));
      } else if (child.type === 'bulletList' || child.type === 'orderedList') {
        nested.push(child);
      } else if (child.type === 'image') {
        parts.push(inlineToMarkdown(child));
      } else if (child.type === 'codeBlock') {
        codeBlocks.push(child);
      }
    }
    const first = parts.shift() ?? '';
    lines.push(`${pad}${marker} ${first}`.trimEnd());
    // 首段之外的后续段落继续作为列表行输出（罕见，保内容）
    for (const extra of parts) {
      lines.push(`${contentPad}${extra}`.trimEnd());
    }
    for (const cb of codeBlocks) {
      lines.push(`${contentPad}\`\`\``);
      for (const codeLine of String(cb.content?.[0]?.text ?? '').split('\n')) {
        lines.push(codeLine ? `${contentPad}${codeLine}` : '');
      }
      lines.push(`${contentPad}\`\`\``);
    }
    for (const sub of nested) {
      listItemsToMarkdown(
        sub.content ?? [],
        sub.type === 'orderedList',
        indent + marker.length + 1,
        lines,
        Number(sub.attrs?.start ?? 1) || 1,
      );
    }
  }
}

/** table 节点 → GFM 管道表格行 */
function tableToMarkdown(table: TiptapNode, lines: string[]): void {
  const rows: TiptapNode[] = (table.content ?? []).filter(
    (r: TiptapNode) => r.type === 'tableRow',
  );
  if (rows.length === 0) return;
  const rowText = (row: TiptapNode): string => {
    const cells = (row.content ?? []).filter(
      (c: TiptapNode) => c.type === 'tableCell' || c.type === 'tableHeader',
    );
    const texts = cells.map((c: TiptapNode) =>
      escapePipe(
        (c.content ?? [])
          .filter((p: TiptapNode) => p.type === 'paragraph')
          .map((p: TiptapNode) => inlineJoin(p.content))
          .join(' '),
      ),
    );
    return `| ${texts.join(' | ')} |`;
  };
  lines.push(rowText(rows[0]));
  // 分隔行：列数与表头对齐（tableHeader 或首行）
  const headerCells = (rows[0].content ?? []).filter(
    (c: TiptapNode) => c.type === 'tableCell' || c.type === 'tableHeader',
  );
  lines.push(`| ${headerCells.map(() => '---').join(' | ')} |`);
  for (let i = 1; i < rows.length; i++) lines.push(rowText(rows[i]));
}

/**
 * Tiptap doc JSON → markdown 文本（主入口）。
 * @returns markdown 字符串；空内容返回 null（调用方回退 contentText）
 */
export function tiptapToMarkdown(doc: TiptapNode): string | null {
  const lines: string[] = [];
  for (const node of doc.content ?? []) {
    switch (node.type) {
      case 'heading': {
        const level = Math.min(Number(node.attrs?.level ?? 1), 6);
        lines.push(`${'#'.repeat(level)} ${inlineJoin(node.content)}`);
        lines.push('');
        break;
      }
      case 'paragraph': {
        const text = inlineJoin(node.content);
        if (text) lines.push(text);
        lines.push('');
        break;
      }
      case 'image': {
        lines.push(inlineToMarkdown(node));
        lines.push('');
        break;
      }
      case 'bulletList':
      case 'orderedList':
        listItemsToMarkdown(
          node.content ?? [],
          node.type === 'orderedList',
          0,
          lines,
          Number(node.attrs?.start ?? 1) || 1,
        );
        lines.push('');
        break;
      case 'blockquote': {
        // 段落之间必须输出裸 `>` 行：CommonMark 里连续的 `> 文本` 行是同一个
        // 段落的软换行，不补空引用行的话多段落引用会被合并成一个段落
        let emitted = 0;
        for (const child of node.content ?? []) {
          let text = '';
          if (child.type === 'paragraph') {
            text = inlineJoin(child.content);
          } else if (child.type === 'image') {
            text = inlineToMarkdown(child);
          } else if (child.type === 'heading') {
            const level = Math.min(Number(child.attrs?.level ?? 1), 6);
            text = `${'#'.repeat(level)} ${inlineJoin(child.content)}`;
          } else {
            continue;
          }
          if (!text.trim()) continue;
          if (emitted > 0) lines.push('>');
          lines.push(`> ${text}`);
          emitted++;
        }
        lines.push('');
        break;
      }
      case 'codeBlock': {
        const lang = String(node.attrs?.language ?? '');
        const code = String(node.content?.[0]?.text ?? '');
        lines.push('```' + lang);
        lines.push(code);
        lines.push('```');
        lines.push('');
        break;
      }
      case 'table':
        tableToMarkdown(node, lines);
        lines.push('');
        break;
      case 'horizontalRule':
        lines.push('---');
        lines.push('');
        break;
      default:
        break;
    }
  }
  const md = lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return md.length > 0 ? md : null;
}
