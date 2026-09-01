# packages/runner/tests/test_drivers.py
import pytest
from app.drivers import LLMConfig, get_driver

LLM = LLMConfig(model="deepseek-v4-flash#claude", base_url="http://gw:8787", api_key="sk-test")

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
