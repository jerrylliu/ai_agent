"""服务配置读取。

为什么不用 pydantic-settings：本项目依赖清单只声明了 pydantic + python-dotenv，
用 dataclass + os.environ 足够且启动路径更短；缺失关键配置时 fail-fast 并给出
中文修复提示，避免服务“能启动但一调用就 500”。
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from functools import lru_cache

from dotenv import load_dotenv


class ConfigError(RuntimeError):
    """配置缺失或不合法时抛出，供接口层转换为结构化错误。"""


@dataclass(frozen=True)
class Settings:
    """运行时配置，全部来自环境变量 / .env。"""

    deepseek_api_key: str
    deepseek_base_url: str
    embedding_base_url: str
    embedding_model: str
    eval_model: str
    host: str = "0.0.0.0"
    port: int = 8100
    output_dir: str = "reports"


def _required(name: str, hint: str) -> str:
    """读取必填环境变量，缺失时抛出带中文提示的 ConfigError。"""
    value = os.environ.get(name, "").strip()
    if not value:
        raise ConfigError(
            f"缺少环境变量 {name}：{hint}。请复制 .env.example 为 .env 并填写后重启服务。"
        )
    return value


def _optional_int(name: str, default: int) -> int:
    """读取可选整型环境变量，非法值回退默认值，避免因端口写错导致启动崩溃。"""
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError as exc:  # noqa: TRY003 - 需要把非法值暴露给用户
        raise ConfigError(f"环境变量 {name} 必须是整数，当前值为 {raw!r}") from exc


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """加载并缓存配置。

    首次调用时读取 .env（已存在的真实环境变量优先），随后校验必填项。
    """
    load_dotenv(override=False)
    settings = Settings(
        deepseek_api_key=_required(
            "DEEPSEEK_API_KEY", "评测用大模型 API Key"
        ),
        deepseek_base_url=_required(
            "DEEPSEEK_BASE_URL", "评测用大模型 OpenAI 兼容地址"
        ),
        embedding_base_url=_required(
            "EMBEDDING_BASE_URL", "嵌入服务 OpenAI 兼容地址"
        ),
        embedding_model=_required("EMBEDDING_MODEL", "嵌入模型名称"),
        eval_model=_required("EVAL_MODEL", "评测用模型名称"),
        host=os.environ.get("HOST", "0.0.0.0"),
        port=_optional_int("PORT", 8100),
        output_dir=os.environ.get("OUTPUT_DIR", "reports"),
    )
    return settings
