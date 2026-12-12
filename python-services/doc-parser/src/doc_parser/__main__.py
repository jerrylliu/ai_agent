"""支持 python -m doc_parser 启动 stdio MCP 服务（与 rag_eval/__main__.py 同款）。"""

from __future__ import annotations

from .mcp_server import main

if __name__ == "__main__":
    main()
