from __future__ import annotations

import os
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import __version__
from .run_manager import _manager

_DEFAULT_API_KEY = "dlc-dev-key"
_DRAIN_TIMEOUT_S = float(os.environ.get("DLC_RUNNER_DRAIN_TIMEOUT_S", os.environ.get("DLC_RUN_TIMEOUT_S", "1800")))


@asynccontextmanager
async def lifespan(app: FastAPI):
    yield
    # shutdown 阶段排空 in-flight run；uvicorn 优雅关停时 lifespan shutdown 必然执行，不会被覆盖
    _manager.drain(timeout_s=_DRAIN_TIMEOUT_S)


app = FastAPI(title="DLC CLI Runner", version=__version__, lifespan=lifespan)


def _verify_api_key(
    x_runner_api_key: str | None = Header(default=None, alias="X-Runner-API-Key"),
) -> None:
    expected = os.environ.get("DLC_RUNNER_API_KEY", _DEFAULT_API_KEY)
    if x_runner_api_key != expected:
        raise HTTPException(status_code=401, detail="invalid or missing API key")


class HealthResponse(BaseModel):
    ok: bool
    cli: str
    version: str

@app.get("/v1/health", response_model=HealthResponse)
def health() -> HealthResponse:
    return HealthResponse(ok=True, cli=os.environ.get("DLC_CLI", "claude"), version=__version__)

class LLMBody(BaseModel):
    model: str
    base_url: str | None = None
    api_key: str

def _default_timeout_s() -> int:
    try:
        return int(os.environ.get("DLC_RUN_TIMEOUT_S", "1800"))
    except ValueError:
        return 1800

class LimitsBody(BaseModel):
    timeout_s: int = Field(default_factory=_default_timeout_s)
    memory_mb: int = 4096
    max_output_bytes: int = 10485760

class RunRequest(BaseModel):
    run_id: str
    working_dir: str
    llm: LLMBody
    prompt: str
    limits: LimitsBody = Field(default_factory=LimitsBody)

@app.post("/v1/runs", status_code=201, dependencies=[Depends(_verify_api_key)])
def create_run(payload: RunRequest):
    st = _manager.submit(payload.run_id, payload.model_dump())
    return {"run_id": st.run_id, "status": st.status}

@app.get("/v1/runs/{run_id}", dependencies=[Depends(_verify_api_key)])
def get_run(run_id: str):
    st = _manager.get(run_id)
    if st is None:
        return JSONResponse(status_code=404, content={"error": "not found"})
    return {"run_id": st.run_id, "status": st.status}

@app.get("/v1/runs/{run_id}/result", dependencies=[Depends(_verify_api_key)])
def get_result(run_id: str):
    st = _manager.get(run_id)
    if st is None:
        return JSONResponse(status_code=404, content={"error": "not found"})
    return {"run_id": st.run_id, "status": st.status, **st.result}

@app.post("/v1/runs/{run_id}/cancel", dependencies=[Depends(_verify_api_key)])
def cancel_run(run_id: str):
    st = _manager.cancel(run_id)
    if st is None:
        return JSONResponse(status_code=404, content={"error": "not found"})
    return {"run_id": st.run_id, "status": st.status}

@app.get("/v1/metrics/in-flight", dependencies=[Depends(_verify_api_key)])
def metrics_in_flight():
    return _manager.snapshot()
