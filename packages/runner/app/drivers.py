from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol


@dataclass
class LLMConfig:
    model: str
    base_url: str
    api_key: str


def _anthropic_base_url(base_url: str) -> str:
    """OpenAI 风格 base（`.../v1`）→ Anthropic 根（去掉尾部 `/v1`）。

    sidecar 的单一 ``llm_base_url`` 是 OpenAI 兼容形态（带 /v1），而 Claude Code
    的 ``ANTHROPIC_BASE_URL`` 需要根地址（它会自行追加 ``/v1/messages``）；
    若把带 /v1 的值直接给 Claude Code，会请求 ``/v1/v1/messages``（smoke 实测报错）。
    base 不带 /v1 时原样返回（幂等）。
    """
    base = base_url.rstrip("/")
    return base[: -len("/v1")] if base.endswith("/v1") else base


class CliDriver(Protocol):
    def build_command(self, run_id: str, prompt: str, working_dir: str, llm: LLMConfig) -> list[str]: ...
    def build_env(self, llm: LLMConfig) -> dict[str, str]: ...


class ClaudeCodeDriver:
    def build_command(self, run_id, prompt, working_dir, llm):
        return [
            "claude", "-p", prompt,
            "--output-format", "json",
            "--max-turns", "40",
            "--permission-mode", "acceptEdits",
            "--add-dir", working_dir,
        ]

    def build_env(self, llm):
        env = {"ANTHROPIC_API_KEY": llm.api_key, "ANTHROPIC_MODEL": llm.model}
        if llm.base_url:
            # OpenAI 风格 base（`.../v1`，sidecar 单一 llm_base_url）→ Anthropic 根：
            # Claude Code 会把 ANTHROPIC_BASE_URL 拼成 `{base}/v1/messages`，
            # base 若已带 /v1 会变 `/v1/v1/messages`（smoke 实测）。
            env["ANTHROPIC_BASE_URL"] = _anthropic_base_url(llm.base_url)
        return env


class CodexDriver:
    def build_command(self, run_id, prompt, working_dir, llm):
        return [
            "codex", "exec", prompt,
            "--json",
            "--sandbox", "read-only",
            "--cd", working_dir,
        ]

    def build_env(self, llm):
        env = {"OPENAI_API_KEY": llm.api_key}
        if llm.base_url:
            env["OPENAI_BASE_URL"] = llm.base_url
        return env


_DRIVERS = {"claude": ClaudeCodeDriver(), "codex": CodexDriver()}


def get_driver(cli: str) -> CliDriver:
    key = cli.strip().lower()
    if key not in _DRIVERS:
        raise ValueError(f"未知 CLI 驱动 {cli!r}（支持 claude/codex）")
    return _DRIVERS[key]
