"""FastAPI 服务：批量解析入口（吞吐优先，不走 MCP 工具调用语义）。

启动：uv run --project python-services/doc-parser uvicorn doc_parser.server:app --port 8101
"""

from __future__ import annotations

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from .parser import ParseError, parse_document

app = FastAPI(title="doc-parser", version="0.1.0")


class ParseRequest(BaseModel):
    """单篇解析请求。"""

    path: str = Field(..., description="本地文件绝对路径")
    ocr: bool = Field(True, description="PDF 无文本层时返回 OCR 提示")


class BatchParseRequest(BaseModel):
    """批量解析请求（万篇级吞吐场景，串行进程内执行——CPU 密集不做并发）。"""

    paths: list[str] = Field(..., max_length=1000)
    ocr: bool = Field(True)


@app.get("/health")
def health() -> dict:
    return {"status": "ok", "service": "doc-parser"}


@app.post("/parse")
def parse(req: ParseRequest) -> dict:
    """解析单篇文档。"""
    try:
        return parse_document(req.path, req.ocr)
    except ParseError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/parse-batch")
def parse_batch(req: BatchParseRequest) -> dict:
    """批量解析：逐篇独立容错，单篇失败不影响其余。"""
    results = []
    for p in req.paths:
        try:
            results.append(parse_document(p, req.ocr))
        except ParseError as exc:
            results.append({"success": False, "path": p, "error": str(exc)})
    ok = sum(1 for r in results if r.get("success"))
    return {"total": len(results), "success": ok, "failed": len(results) - ok, "results": results}
