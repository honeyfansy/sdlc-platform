from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol


@dataclass
class LLMConfig:
    model: str
    base_url: str
    api_key: str


class CliDriver(Protocol):
    def build_command(self, run_id: str, prompt: str, working_dir: str, llm: LLMConfig) -> list[str]: ...
    def build_env(self, llm: LLMConfig) -> dict[str, str]: ...


class ClaudeCodeDriver:
    def build_command(self, run_id, prompt, working_dir, llm):
        return [
            "claude", "-p", prompt,
            "--output-format", "stream-json",
            "--max-turns", "40",
            "--permission-mode", "acceptEdits",
            "--add-dir", working_dir,
        ]

    def build_env(self, llm):
        env = {"ANTHROPIC_API_KEY": llm.api_key, "ANTHROPIC_MODEL": llm.model}
        if llm.base_url:
            env["ANTHROPIC_BASE_URL"] = llm.base_url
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
