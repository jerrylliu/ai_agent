"""doc-parser 解析核心单测（pytest，纯本地零网络）。

运行：uv run --project python-services/doc-parser pytest tests/ -q
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

# 让 tests 能 import src 布局的包（uv package=false 不装包）
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from doc_parser.parser import ParseError, compute_quality, parse_document  # noqa: E402


# ==================== compute_quality 质量统计 ====================


class TestComputeQuality:
    def test_clean_text(self) -> None:
        q = compute_quality("这是一段正常的内容。\n第二行也是正常的。")
        assert q.garbled_verdict == "clean"
        assert q.header_residue_hits == 0
        assert not q.empty_result

    def test_empty_result(self) -> None:
        q = compute_quality("")
        assert q.empty_result
        q2 = compute_quality("   \n  \n")
        assert q2.empty_result

    def test_garbled_fffd(self) -> None:
        # 25% 替换字符（4/16 ≥ critical 阈值 0.20）→ critical
        text = "正常字" * 4 + "\ufffd" * 4
        q = compute_quality(text)
        assert q.garbled_verdict == "critical"

    def test_garbled_mojibake_weighted(self) -> None:
        # mojibake 双子序列 ×4 权重：5 处 â€ = 20 加权 / 100 字符 = 20% → critical
        text = "a" * 80 + "â€" * 5
        q = compute_quality(text)
        assert q.garbled_verdict in ("warn", "critical")

    def test_header_residue(self) -> None:
        lines = ["第 1 章 介绍"] + ["内部资料 请勿外传"] * 3 + ["正文内容若干"]
        q = compute_quality("\n".join(lines))
        assert q.header_residue_hits >= 3
        assert "内部资料 请勿外传" in q.header_residue_samples

    def test_page_numbers_not_residue(self) -> None:
        lines = ["1", "2", "3", "4", "正文内容"]
        q = compute_quality("\n".join(lines))
        assert q.header_residue_hits == 0


# ==================== parse_document 文件解析 ====================


class TestParseDocument:
    @pytest.fixture(autouse=True)
    def _clear_whitelist_env(self, monkeypatch: pytest.MonkeyPatch) -> None:
        # 类级隔离：默认清掉白名单环境变量，避免宿主机已配置时污染以下用例
        monkeypatch.delenv("DOC_PARSER_ALLOWED_ROOTS", raising=False)

    def test_file_not_found(self) -> None:
        with pytest.raises(ParseError, match="文件不存在"):
            parse_document("Z:/not/exist/file.docx")

    def test_unsupported_format(self, tmp_path: Path) -> None:
        f = tmp_path / "a.exe"
        f.write_bytes(b"MZ")
        with pytest.raises(ParseError, match="不支持的格式"):
            parse_document(str(f))

    def test_txt(self, tmp_path: Path) -> None:
        f = tmp_path / "b.txt"
        f.write_text("普通文本内容，用于解析测试。", encoding="utf-8")
        result = parse_document(str(f))
        assert result["success"] is True
        assert result["format"] == "txt"
        assert "解析测试" in result["markdown"]
        assert result["quality"]["emptyResult"] is False

    # ==================== 路径白名单 ====================

    def test_whitelist_blocks_outside_path(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        f = tmp_path / "c.txt"
        f.write_text("白名单外文本", encoding="utf-8")
        monkeypatch.setenv("DOC_PARSER_ALLOWED_ROOTS", str(tmp_path / "allowed"))
        with pytest.raises(ParseError, match="白名单"):
            parse_document(str(f))

    def test_whitelist_allows_inside_path(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        allowed = tmp_path / "allowed"
        allowed.mkdir()
        f = allowed / "d.txt"
        f.write_text("白名单内文本", encoding="utf-8")
        monkeypatch.setenv("DOC_PARSER_ALLOWED_ROOTS", str(allowed))
        result = parse_document(str(f))
        assert result["success"] is True

    def test_whitelist_unset_keeps_permissive(self, tmp_path: Path) -> None:
        # 未配置白名单时保持向后兼容：不限制路径（本地单人使用场景）
        f = tmp_path / "e.txt"
        f.write_text("未配置白名单时保持兼容", encoding="utf-8")
        result = parse_document(str(f))
        assert result["success"] is True
