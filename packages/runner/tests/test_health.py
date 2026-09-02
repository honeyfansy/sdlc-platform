from fastapi.testclient import TestClient
from app.main import app

client = TestClient(app)

def test_health_ok(monkeypatch):
    monkeypatch.delenv("DLC_CLI", raising=False)
    resp = client.get("/v1/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["cli"] in ("claude", "codex")
    assert body["version"] == "0.1.0"
