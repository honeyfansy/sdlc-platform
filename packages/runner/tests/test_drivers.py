# packages/runner/tests/test_drivers.py
import pytest
from app.drivers import LLMConfig, _anthropic_base_url, get_driver

LLM = LLMConfig(model="deepseek-v4-flash#claude", base_url="http://gw:8787", api_key="sk-test")


def test_anthropic_base_url_strips_v1():
    # OpenAI 风格 base（带 /v1）→ Anthropic 根（Claude Code 自行拼 /v1/messages）
    assert _anthropic_base_url("http://gw:8787/v1") == "http://gw:8787"
    assert _anthropic_base_url("http://gw:8787/v1/") == "http://gw:8787"
    # 不带 /v1 → 幂等
    assert _anthropic_base_url("http://gw:8787") == "http://gw:8787"


def test_claude_env_base_url_stripped():
    d = get_driver("claude")
    env = d.build_env(LLMConfig(model="m", base_url="http://gw:8787/v1", api_key="k"))
    assert env["ANTHROPIC_BASE_URL"] == "http://gw:8787"

def test_claude_build_command():
    d = get_driver("claude")
    cmd = d.build_command("rid", "prompt", "/workspace/rid", LLM)
    assert cmd[0] == "claude"
    assert "-p" in cmd and "prompt" in cmd
    assert "/workspace/rid" in " ".join(cmd)

def test_claude_env_native():
    d = get_driver("claude")
    env = d.build_env(LLM)
    assert env["ANTHROPIC_API_KEY"] == "sk-test"
    assert env["ANTHROPIC_MODEL"] == "deepseek-v4-flash#claude"

def test_codex_build_command():
    d = get_driver("codex")
    cmd = d.build_command("rid", "prompt", "/workspace/rid", LLM)
    assert cmd[0] == "codex"

def test_unknown_cli_raises():
    with pytest.raises(ValueError):
        get_driver("openhands")
