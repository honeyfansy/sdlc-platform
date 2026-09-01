from __future__ import annotations

import os

from fastapi import FastAPI
from pydantic import BaseModel

from . import __version__

app = FastAPI(title="DLC CLI Runner", version=__version__)

class HealthResponse(BaseModel):
    ok: bool
    cli: str
    version: str

@app.get("/v1/health", response_model=HealthResponse)
def health() -> HealthResponse:
    return HealthResponse(ok=True, cli=os.environ.get("DLC_CLI", "claude"), version=__version__)
