"""支持 python -m rag_eval 启动 stdio MCP 服务。

等价于 python -m rag_eval.mcp_server；保留此文件是为了让模块入口行为可预测。
"""

from __future__ import annotations

from .mcp_server import main

if __name__ == "__main__":
    main()
