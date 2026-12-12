"""MCP stdio 服务：把 parse_document 暴露给 TS 侧 mcp-proxy。

启动方式（NOTIFY_MCP_SERVERS 注册）：
  uv run --project python-services/doc-parser python -m doc_parser.mcp_server
"""

from __future__ import annotations

from typing import Optional

from .parser import ParseError, parse_document

# mcp 2.x 把 FastMCP 改名为 MCPServer（API 同形）；兼容 1.x 锁定的旧环境（rag-eval 先例锁 1.x）
try:
    from mcp.server.mcpserver import MCPServer as FastMCP
except ImportError:
    from mcp.server.fastmcp import FastMCP

mcp = FastMCP("doc-parser")


@mcp.tool()
def parse_document_tool(
    path: str,
    ocr: Optional[bool] = True,
) -> dict:
    """解析本地文档为 markdown，附解析质量统计（乱码率/页眉残留/空结果）。

    何时调用：需要把本地 docx/pptx/xlsx/pdf 转成 markdown 文本，
    或需要评估一份文档的解析质量（乱码、页眉页脚残留、纯扫描件识别）时。
    私有化批量解析场景优先走 HTTP 批量接口，本工具适合 LLM 决策驱动的单篇解析。

    :param path: 本地文件绝对路径（pdf/docx/pptx/xlsx/xls/csv/md/txt/html）。
        由解析服务在服务端直接读取该路径，无需 filesystem 等任何其他工具配合。
    :param ocr: PDF 无文本层时返回 OCR 提示（默认 True）
    :return: {success, path, format, markdown, quality}
    """
    try:
        return parse_document(path=path, ocr=bool(ocr))
    except ParseError as exc:
        return {"success": False, "error": str(exc)}
    except Exception as exc:  # noqa: BLE001 — 解析器内部异常统一转结构化错误
        return {"success": False, "error": f"解析异常: {exc}"}


def main() -> None:
    """以 stdio 传输启动 MCP 服务。"""
    try:
        mcp.run(transport="stdio")
    except KeyboardInterrupt:
        # 客户端断开 / 父进程发 Ctrl+C 关闭 stdio 时的正常退出路径，吞掉避免打印整条 traceback
        pass


if __name__ == "__main__":
    main()
