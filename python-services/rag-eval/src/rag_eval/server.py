"""FastAPI HTTP 服务入口。

接口契约见 README：
- GET  /health   健康检查
- POST /evaluate 传两个 jsonl 路径执行 RAGAS 评测
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import AsyncIterator

from fastapi import FastAPI, HTTPException

from . import __version__
from .config import ConfigError, get_settings
from .evaluator import compare_reports, load_report, run_evaluation
from .models import CompareRequest, EvalRequest, EvalResponse


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    """启动时校验配置，缺失关键环境变量则拒绝启动（fail-fast）。"""
    try:
        get_settings()
    except ConfigError as exc:
        raise RuntimeError(f"配置校验失败：{exc}") from exc
    yield


app = FastAPI(title="rag-eval", version=__version__, lifespan=lifespan)


@app.get("/health")
def health() -> dict[str, str]:
    """健康检查：仅表示进程存活，不触发模型调用。"""
    return {"status": "ok", "version": __version__}


@app.post("/evaluate", response_model=EvalResponse)
def evaluate_endpoint(request: EvalRequest) -> EvalResponse:
    """执行 RAGAS 评测。

    使用同步函数让 FastAPI 自动放入线程池，避免阻塞事件循环；
    评测内部已做逐题异常隔离，这里不再重复 try/except。
    """
    return run_evaluation(
        questions_path=request.questions_path,
        answers_path=request.answers_path,
        metrics=request.metrics,
        output_dir=request.output_dir,
    )


@app.post("/eval/compare")
def compare_endpoint(request: CompareRequest) -> dict:
    """对比两份已落盘评测报告：任一共同指标退化超过阈值即判定回退。

    报告不存在或格式不合法时返回 400（与自研门闩的错误语义对齐）。
    """
    try:
        baseline = load_report(request.baseline_report)
        experiment = load_report(request.experiment_report)
    except (FileNotFoundError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return compare_reports(baseline, experiment, threshold=request.threshold)


if __name__ == "__main__":  # pragma: no cover
    import uvicorn

    settings = get_settings()
    uvicorn.run(app, host=settings.host, port=settings.port)
