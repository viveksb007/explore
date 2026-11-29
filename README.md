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

## Site theme

The landing page and HTML explainers share `theme.css` and `theme.js`. The
layout is inspired by [The Mechanic](https://the-mechanlc.github.io/) and its
[Doordarshan theme for Zola](https://github.com/oddship/doordarshan-zola):
monospace type, bracketed navigation, warm dark colors, and gold accents.
This implementation uses plain HTML/CSS/JS and needs no build step.

The theme follows the system color preference until the reader uses the
light/dark toggle. That choice persists across pages in local storage when
available. Shared asset links are relative, so both GitHub Pages project paths
and local previews work.

[IBM Plex Mono](https://github.com/IBM/plex) is bundled in `assets/fonts/`
under the [SIL Open Font License](assets/fonts/OFL.txt), so typography works
offline. Each topic keeps its own diagram and interaction styles inline; put
shared site appearance in the root stylesheet. When adding an HTML explainer,
include `../theme.js` in the head before the stylesheet `../theme.css`, loaded
after topic styles, and reuse the header, main, and footer markup.

Preview from the repository root with `python3 -m http.server 8000 --bind
127.0.0.1`, then open `http://localhost:8000/` (through an SSH tunnel when on a
remote devbox).
