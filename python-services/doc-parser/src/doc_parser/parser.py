"""解析核心：markitdown（Office 系）+ pymupdf（PDF 文本层）+ 解析质量统计。

质量统计（零 LLM，确定性规则）——这是本项目 Python 侧的差异化价值：
解析结果直接喂给 TS 侧 doc-qa 入库质检 Agent 的 header_residue / garbled_text
checker 做交叉校验，或在私有化/批量场景作为入库前置门禁。
"""

from __future__ import annotations

import os
import re
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

# ==================== 质量统计阈值（与 TS 侧 doc-qa/state.ts 同口径） ====================

GARBLED_WARN_RATIO = 0.05
GARBLED_CRITICAL_RATIO = 0.20
EMPTY_CHUNK_CHARS = 10
HEADER_RESIDUE_MIN_HITS = 3

# UTF-8 双重编码 mojibake 特征双子序列（与 TS 侧 checkers.ts 同一组）
_MOJIBAKE_PAIRS = ("â€", "Ã©", "å­", "æ˜")
# 页眉页脚残留：重复 ≥3 次的短行（≤60 字符）
_HEADER_LINE_MAX = 60


@dataclass
class ParseQuality:
    """解析质量统计（确定性计算，无 LLM）。"""

    char_count: int = 0
    line_count: int = 0
    garbled_ratio: float = 0.0  # U+FFFD + 控制字符 + mojibake 加权占比
    garbled_verdict: str = "clean"  # clean / warn / critical
    empty_lines_ratio: float = 0.0
    header_residue_hits: int = 0  # 疑似页眉页脚的重复短行次数
    header_residue_samples: list[str] = field(default_factory=list)
    empty_result: bool = False  # 解析出的正文是否为空（解析失败的特征）

    def to_dict(self) -> dict:
        return {
            "charCount": self.char_count,
            "lineCount": self.line_count,
            "garbledRatio": round(self.garbled_ratio, 4),
            "garbledVerdict": self.garbled_verdict,
            "emptyLinesRatio": round(self.empty_lines_ratio, 4),
            "headerResidueHits": self.header_residue_hits,
            "headerResidueSamples": self.header_residue_samples[:3],
            "emptyResult": self.empty_result,
        }


def compute_quality(text: str) -> ParseQuality:
    """对解析出的文本做确定性质量统计（与 TS 侧 doc-qa/checkers 同口径，可交叉验证）。"""
    q = ParseQuality()
    if not text or not text.strip():
        q.empty_result = True
        return q

    q.char_count = len(text)
    lines = [ln for ln in text.splitlines()]
    q.line_count = len(lines)

    # ---- 乱码率：U+FFFD + C0 控制字符（\t\n 除外）+ mojibake 双子序列 ×4 权重 ----
    garbled_chars = sum(1 for ch in text if ch == "\ufffd")
    garbled_chars += sum(
        1 for ch in text if unicodedata.category(ch) == "Cc" and ch not in "\t\n\r"
    )
    mojibake_hits = sum(text.count(pair) for pair in _MOJIBAKE_PAIRS)
    weighted = garbled_chars + mojibake_hits * 4
    q.garbled_ratio = weighted / max(q.char_count, 1)
    if q.garbled_ratio >= GARBLED_CRITICAL_RATIO:
        q.garbled_verdict = "critical"
    elif q.garbled_ratio >= GARBLED_WARN_RATIO:
        q.garbled_verdict = "warn"
    else:
        q.garbled_verdict = "clean"

    # ---- 空行占比（版面破碎的信号） ----
    if lines:
        empties = sum(1 for ln in lines if not ln.strip())
        q.empty_lines_ratio = empties / len(lines)

    # ---- 页眉页脚残留：非空短行中重复 ≥3 次的（排除纯数字页码行） ----
    short_lines: dict[str, int] = {}
    for ln in lines:
        s = ln.strip()
        if not s or len(s) > _HEADER_LINE_MAX or s.isdigit():
            continue
        short_lines[s] = short_lines.get(s, 0) + 1
    residues = [(s, n) for s, n in short_lines.items() if n >= HEADER_RESIDUE_MIN_HITS]
    residues.sort(key=lambda x: -x[1])
    q.header_residue_hits = sum(n for _, n in residues)
    q.header_residue_samples = [s for s, _ in residues[:3]]

    return q


# ==================== 各格式解析 ====================

_SUPPORTED_OFFICE = {".docx", ".pptx", ".xlsx", ".xls", ".csv", ".md", ".txt", ".html"}
_SUPPORTED_PDF = {".pdf"}


class ParseError(Exception):
    """解析失败（不支持的格式 / 文件不存在 / 路径不在白名单 / 解析器异常）。"""


# ==================== 路径白名单（HTTP 与 MCP 双入口共用） ====================


def _allowed_roots() -> Optional[list[Path]]:
    """读取 DOC_PARSER_ALLOWED_ROOTS（逗号分隔的允许根目录）。

    为什么放 parser 而不是 server：MCP 工具与 HTTP 端点共用 parse_document，
    在唯一解析入口做校验，两个入口不可能出现校验口径漂移。
    未配置时返回 None = 不限制（兼容本地单人使用；docker 暴露端口前必须配置）。
    """
    raw = os.environ.get("DOC_PARSER_ALLOWED_ROOTS", "").strip()
    if not raw:
        return None
    roots = [Path(item.strip()).resolve() for item in raw.split(",") if item.strip()]
    return roots or None


def _check_path_allowed(path: Path) -> None:
    """白名单校验：配置了 DOC_PARSER_ALLOWED_ROOTS 时，路径必须位于任一根目录内。

    用 resolve() 先消解符号链接与 ..，防止借助软链接逃逸出根目录。
    """
    roots = _allowed_roots()
    if roots is None:
        return
    resolved = path.resolve()
    if not any(resolved.is_relative_to(root) for root in roots):
        raise ParseError(
            f"路径不在 DOC_PARSER_ALLOWED_ROOTS 白名单内: {path}"
            f"（允许根目录: {[str(r) for r in roots]}）"
        )


def _parse_office(path: Path) -> str:
    """markitdown：docx/pptx/xlsx 等统一转 markdown。"""
    from markitdown import MarkItDown

    md = MarkItDown()
    result = md.convert(str(path))
    return result.text_content or ""


def _parse_pdf(path: Path, ocr_fallback: bool) -> str:
    """pymupdf：提取 PDF 文本层；每页间插入分页标记供质检定位。

    ocr_fallback=True 时若整份文档无文本层（纯扫描件），返回提示而非空串——
    私有化 OCR（paddleocr）属重依赖，按需再加 optional-dependencies。
    """
    import pymupdf  # 官方入口（import fitz 旧别名已 deprecated，将移除）

    doc = pymupdf.open(str(path))
    try:
        parts: list[str] = []
        for page in doc:
            parts.append(f"\n\n<!-- page: {page.number + 1} -->\n\n")
            parts.append(page.get_text("text"))
        text = "".join(parts)
        if not text.strip() and ocr_fallback:
            text = "[parse_warning] PDF 无文本层（疑似纯扫描件），需要 OCR 解析——当前服务未启用 OCR，请走 MinerU 在线 API"
        return text
    finally:
        doc.close()


def parse_document(path: str, ocr: bool = True) -> dict:
    """解析单篇文档，返回 markdown 文本 + 解析质量统计。

    :param path: 本地文件绝对路径
    :param ocr: PDF 无文本层时是否返回 OCR 提示（True=提示走 MinerU；False=原样空串）
    :return: {success, path, format, markdown, quality}
    """
    p = Path(path)
    if not p.exists():
        raise ParseError(f"文件不存在: {path}")
    if not p.is_file():
        raise ParseError(f"不是普通文件: {path}")
    _check_path_allowed(p)

    suffix = p.suffix.lower()
    if suffix in _SUPPORTED_PDF:
        fmt = "pdf"
        text = _parse_pdf(p, ocr_fallback=ocr)
    elif suffix in _SUPPORTED_OFFICE:
        fmt = suffix.lstrip(".")
        text = _parse_office(p)
    else:
        raise ParseError(
            f"不支持的格式 {suffix}（支持: pdf/docx/pptx/xls(x)/csv/md/txt/html）"
        )

    quality = compute_quality(text)
    return {
        "success": True,
        "path": str(p),
        "format": fmt,
        "markdown": text,
        "quality": quality.to_dict(),
    }
