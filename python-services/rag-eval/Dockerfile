# rag-eval 评测微服务镜像
# 构建：docker build -t rag-eval ./python-services/rag-eval
# 运行（HTTP）：docker run --rm -p 8100:8100 rag-eval
FROM python:3.12-slim

# uv 官方安装方式（版本固定，避免构建漂移）
COPY --from=ghcr.io/astral-sh/uv:0.13.12 /uv /uvx /bin/

WORKDIR /app

# 先拷贝依赖声明并安装，最大化构建缓存命中
COPY pyproject.toml uv.lock ./
RUN uv sync --no-dev

# src 布局（pyproject 以 hatchling editable 安装 src/rag_eval）
COPY src ./src

ENV MCP_TRANSPORT=streamable-http
ENV PYTHONUNBUFFERED=1

EXPOSE 8100
CMD ["uv", "run", "uvicorn", "rag_eval.server:app", "--host", "0.0.0.0", "--port", "8100"]
