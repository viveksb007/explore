# harness-scratch

An agent harness built from scratch: one Python file, one loop, one tool (`bash`).

**Browser explainer:** [`index.html`](index.html) — the mental model, tool-call
loop, and sandbox, using the shared site theme. Open it directly or visit
`/explore/harness-scratch/` on GitHub Pages.

```
user input ──► LLM ──► tool_use? ──yes──► run bash ──► tool_result ──┐
   ▲                      │                                          │
   └──── print text ◄─no──┘◄─────────────────────────────── LLM ◄────┘
```

## Files

- `agent.py`: the whole harness (`agent_loop()`), using the Anthropic Messages API with a manual tool loop.
- `Dockerfile` + `run.sh`: the sandbox. `run.sh` mounts this directory at `/work` and makes it
  the container's only writable path and only view of the host. The rest of the container is a
  read-only rootfs, and the agent runs as your uid with all capabilities dropped and
  `no-new-privileges`. Network is open, because the agent needs the API.

## Run

```bash
echo 'ANTHROPIC_API_KEY=sk-ant-...' > .env   # gitignored + dockerignored
./run.sh                                      # sandboxed (recommended)
uv run agent.py                               # or directly on the host (commands run on YOUR machine)
```

## Notes

- `bash_20250124` is an Anthropic-defined tool, so it has no `input_schema`. The model sends `{"command": ...}`
  or `{"restart": true}`.
- Every command runs in a fresh `bash -c` (no persistent shell, so `cd` doesn't carry over). It has a
  120s timeout, and its output is truncated to the last 20k chars.
- The full `resp.content` (including thinking blocks) is appended to history unchanged. The harness
  keeps history append-only.
- All `tool_result`s for one turn go back in a single user message.
- `fallbacks="default"` (beta `server-side-fallback-2026-07-01`): if a safety classifier
  refuses, the API retries on a fallback model server-side.
- The API key is in the container's env, so the model *can* read it via `env`. That's fine for a local
  scratch sandbox, but don't do it with a key you care about.

## References

- Implementation: [`agent.py`](agent.py), [`run.sh`](run.sh), and [`Dockerfile`](Dockerfile).
- Tool use / bash tool: https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview
