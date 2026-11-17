# /// script
# requires-python = ">=3.10"
# dependencies = ["anthropic>=2.9", "python-dotenv>=1.0"]
# ///
import subprocess
from pathlib import Path

import anthropic
from dotenv import load_dotenv

load_dotenv(Path(__file__).parent / ".env")

MODEL = "claude-opus-5-5"
TOOLS = [{"type": "bash_20250124", "name": "bash"}]
SYSTEM = "You are a helpful agent with a bash tool running in a Linux sandbox."
MAX_OUTPUT = 20_000

DIM, CYAN, YELLOW, RESET = "\033[2m", "\033[36m", "\033[33m", "\033[0m"


def show(label: str, text: str, color: str = ""):
    print(f"{color}[{label}]{RESET} {color}{text}{RESET}")


def show_response(resp):
    for block in resp.content:
        if block.type == "thinking":
            show("thinking", block.thinking or "(hidden)", DIM)
        elif block.type == "text":
            show("assistant", block.text)
        elif block.type == "tool_use":
            show("tool_use", block.input.get("command", str(block.input)), CYAN)
        else:
            show(block.type, "", DIM)
    u = resp.usage
    show("meta", f"stop={resp.stop_reason} in={u.input_tokens} out={u.output_tokens}", DIM)


def run_bash(tool_input: dict) -> tuple[str, bool]:
    if tool_input.get("restart"):
        return "bash restarted", False
    try:
        p = subprocess.run(
            ["bash", "-c", tool_input["command"]],
            capture_output=True, text=True, timeout=120,
        )
    except subprocess.TimeoutExpired:
        return "error: command timed out after 120s", True
    out = (p.stdout + p.stderr)[-MAX_OUTPUT:] or "(no output)"
    if p.returncode != 0:
        out += f"\n[exit code {p.returncode}]"
    return out, False


def agent_loop():
    client = anthropic.Anthropic()
    messages = []
    print(f"model: {MODEL}  (ctrl-d to quit)")

    while True:
        try:
            user = input("\n> ").strip()
        except EOFError:
            return
        if not user:
            continue
        messages.append({"role": "user", "content": user})

        while True:
            resp = client.beta.messages.create(
                model=MODEL, max_tokens=16000, system=SYSTEM,
                tools=TOOLS, messages=messages,
                thinking={"type": "adaptive", "display": "summarized"},
                betas=["server-side-fallback-2026-07-01"], fallbacks="default",
            )
            if resp.stop_reason == "refusal":
                show("refused", str(resp.stop_details), YELLOW)
                break

            messages.append({"role": "assistant", "content": resp.content})
            show_response(resp)

            if resp.stop_reason != "tool_use":
                break

            results = []
            for block in resp.content:
                if block.type != "tool_use":
                    continue
                out, is_err = run_bash(block.input)
                show("tool_result", out, YELLOW)
                results.append({
                    "type": "tool_result", "tool_use_id": block.id,
                    "content": out, "is_error": is_err,
                })
            messages.append({"role": "user", "content": results})


if __name__ == "__main__":
    agent_loop()
