"""doc-parser 包：文档解析 + 解析质量统计微服务。

两种形态（与 rag-eval 同款双形态）：
- HTTP:  uv run uvicorn doc_parser.server:app --port 8101（FastAPI，批量吞吐）
- MCP:   uv run python -m doc_parser.mcp_server（stdio，LLM 决策驱动）
"""

from __future__ import annotations

__version__ = "0.1.0"
