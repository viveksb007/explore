# explore

Sandbox for experiments and layered learning artifacts. One directory per
topic, each bundling its explanation and its code. See [`AGENTS.md`](AGENTS.md)
for conventions.

HTML explainers are indexed in [`index.html`](index.html) and served via
GitHub Pages.

## Topics

- [`harness-scratch/`](harness-scratch/) — a minimal agent harness from scratch:
  one Python loop + a bash tool, sandboxed in Docker.
- [`harbor-terminus-bedrock/`](harbor-terminus-bedrock/) — build a
  [Harbor](https://www.harborframework.com) agent-eval task and solve it with a
  real agent and benchmarking multiple models.
- [`cma-acp-bridge/`](cma-acp-bridge/) — an ACP agent that fronts a Claude
  Managed Agent, so local clients (t3code, Zed) can chat with it and approve its
  tool calls.
- [`ott-media-pipeline/`](ott-media-pipeline/) — how Netflix and other OTT
  platforms ingest, store (S3), process, and distribute huge audio/video files,
  with S3 multipart/ranged-read examples.
