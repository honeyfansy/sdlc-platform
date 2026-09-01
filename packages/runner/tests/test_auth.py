from fastapi.testclient import TestClient
from app.main import app

client = TestClient(app)


def test_health_requires_no_key():
    resp = client.get("/v1/health")
    assert resp.status_code == 200


def test_missing_api_key_returns_401():
    resp = client.get("/v1/metrics/in-flight")
    assert resp.status_code == 401


def test_wrong_api_key_returns_401():
    resp = client.get("/v1/metrics/in-flight", headers={"X-Runner-API-Key": "wrong-key"})
    assert resp.status_code == 401


def test_correct_api_key_passes(monkeypatch):
    monkeypatch.setenv("DLC_RUNNER_API_KEY", "test-key")
    resp = client.get("/v1/metrics/in-flight", headers={"X-Runner-API-Key": "test-key"})
    assert resp.status_code == 200


def test_default_api_key_passes(monkeypatch):
    monkeypatch.delenv("DLC_RUNNER_API_KEY", raising=False)
    resp = client.get("/v1/metrics/in-flight", headers={"X-Runner-API-Key": "dlc-dev-key"})
    assert resp.status_code == 200
