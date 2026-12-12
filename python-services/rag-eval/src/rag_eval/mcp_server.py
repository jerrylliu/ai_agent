"""MCP Server：把评测能力暴露为 MCP 工具，供 TS 侧 mcp-proxy / 任意 MCP 客户端调用。

定位：低频、LLM 决策驱动的调用（"要不要跑一次评测/对比两份报告"），
高频批量评测请走 HTTP API（server.py），不要走 MCP。

启动方式：
    uv run python -m rag_eval.mcp_server                 # stdio（TS 侧 mcp-proxy 默认方式）
    MCP_TRANSPORT=streamable-http uv run python -m rag_eval.mcp_server
"""

from __future__ import annotations

import os
from typing import Optional

from mcp.server.mcpserver import MCPServer

from .evaluator import (
    DEFAULT_REGRESSION_THRESHOLD,
    compare_reports,
    get_last_report as _get_last_report,
    load_report,
    run_evaluation,
)

# mcp 2.x：FastMCP 已更名为 MCPServer（mcp 1.x 的 mcp.server.fastmcp 在 2.x 会直接抛错）
mcp = MCPServer("rag-eval", description="RAG 生成质量评测（RAGAS）与报告对比")


@mcp.tool()
def run_ragas_eval(
    questions_path: str,
    answers_path: str,
    metrics: Optional[list[str]] = None,
) -> dict:
    """用 RAGAS 对 RAG 问答结果做行业标准评测。

    何时调用：用户拿到自研门闩产出的 questions.jsonl 与 answers.jsonl 后，
    需要对比业界指标（faithfulness / answer_relevancy / context_precision /
    context_recall），或需要一份可落盘的评测报告时调用。

    :param questions_path: questions.jsonl 路径（含 question / ground_truth / contexts）
    :param answers_path: answers.jsonl 路径（含 id 与 answer）
    :param metrics: 指标列表，缺省评测全部四项
    :return: 与 POST /evaluate 一致的 JSON（aggregate / per_case / report_path）
    """
    response = run_evaluation(
        questions_path=questions_path,
        answers_path=answers_path,
        metrics=metrics,
    )
    return response.model_dump()


@mcp.tool()
def compare_eval_reports(
    baseline_report: str,
    experiment_report: str,
    threshold: float = DEFAULT_REGRESSION_THRESHOLD,
) -> dict:
    """对比两份已落盘的评测报告，返回各指标 delta 与是否发生回退（与检索门闩同口径）。

    何时调用：用户有两份 report-*.json（基线/实验），想知道改动是否导致
    faithfulness 等指标退化时调用。

    :param baseline_report: 基线报告 JSON 路径
    :param experiment_report: 实验报告 JSON 路径
    :param threshold: 退化判定阈值（绝对值），缺省 0.02
    :return: metrics（各指标 delta）/ regressions / threshold / verdict
    """
    baseline = load_report(baseline_report)
    experiment = load_report(experiment_report)
    return compare_reports(baseline, experiment, threshold=threshold)


@mcp.tool()
def get_last_report() -> dict:
    """读取本进程最近一次完成的评测报告。

    何时调用：刚执行过 run_ragas_eval，需要复述整体分数、失败题目或报告路径时。
    若尚未评测，返回 success=false 与中文提示。
    """
    report = _get_last_report()
    if report is None:
        return {"success": False, "error": "当前进程还没有任何评测报告，请先调用 run_ragas_eval"}
    return report


def main() -> None:
    """入口：按 MCP_TRANSPORT 选择传输方式（默认 stdio，与 TS 侧 mcp-proxy 对齐）。"""
    transport = os.getenv("MCP_TRANSPORT", "stdio").strip() or "stdio"
    mcp.run(transport=transport)


if __name__ == "__main__":
    main()
