# packages/sidecar/Dockerfile —— M-TOOL-01 工具层边车（Python FastAPI）
# 构建上下文 = 仓库根（sdlc-platform），dockerfile 由 deploy/docker-compose.scale.yml 指定
#
# 需要 contracts 的 pydantic 生成物（app/_contracts.py 相对路径 ../packages/contracts/src/generated）
# 保持 /app/packages/... 目录结构，使 _GENERATED_DIR 相对解析成立。
FROM python:3.12-slim

WORKDIR /app
COPY packages/sidecar/ packages/sidecar/
COPY packages/contracts/src/generated/ packages/contracts/src/generated/

RUN pip install --no-cache-dir -r packages/sidecar/requirements.txt

WORKDIR /app/packages/sidecar
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
