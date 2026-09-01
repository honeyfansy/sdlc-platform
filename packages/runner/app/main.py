from __future__ import annotations

import os

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import __version__
from .run_manager import _manager

app = FastAPI(title="DLC CLI Runner", version=__version__)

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

class LimitsBody(BaseModel):
    timeout_s: int = 600
    memory_mb: int = 4096
    max_output_bytes: int = 10485760

class RunRequest(BaseModel):
    run_id: str
    working_dir: str
    llm: LLMBody
    prompt: str
    limits: LimitsBody = Field(default_factory=LimitsBody)

@app.post("/v1/runs", status_code=201)
def create_run(payload: RunRequest):
    st = _manager.submit(payload.run_id, payload.model_dump())
    return {"run_id": st.run_id, "status": st.status}

@app.get("/v1/runs/{run_id}")
def get_run(run_id: str):
    st = _manager.get(run_id)
    if st is None:
        return JSONResponse(status_code=404, content={"error": "not found"})
    return {"run_id": st.run_id, "status": st.status}

@app.get("/v1/runs/{run_id}/result")
def get_result(run_id: str):
    st = _manager.get(run_id)
    if st is None:
        return JSONResponse(status_code=404, content={"error": "not found"})
    return {"run_id": st.run_id, "status": st.status, **st.result}

@app.post("/v1/runs/{run_id}/cancel")
def cancel_run(run_id: str):
    st = _manager.cancel(run_id)
    if st is None:
        return JSONResponse(status_code=404, content={"error": "not found"})
    return {"run_id": st.run_id, "status": st.status}

@app.get("/v1/metrics/in-flight")
def metrics_in_flight():
    return _manager.snapshot()
