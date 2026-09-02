from app.main import LimitsBody


def test_timeout_s_default_from_env(monkeypatch):
    monkeypatch.setenv("DLC_RUN_TIMEOUT_S", "42")
    assert LimitsBody().timeout_s == 42


def test_timeout_s_default_fallback(monkeypatch):
    monkeypatch.delenv("DLC_RUN_TIMEOUT_S", raising=False)
    assert LimitsBody().timeout_s == 1800
