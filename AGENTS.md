# explore — agent working rules

Sandbox for hands-on experiments and layered learning artifacts. **One
directory per topic**, flat at the repo root. A topic bundles its explanation
*and* its code — you learn the basics and try them out in the same place (e.g.
`ktls-vs-userspace-tls/` explains how both work, then benchmarks them).

## Topic layout

```
<topic>/
├── index.html   # layered explainer — renders on GitHub Pages (optional if no explaining needed)
├── README.md    # notes, references, how to run, results
├── <code>       # optional: bench/ or sample/ — runnable code the explainer walks through
└── assets/      # optional: diagrams, images
```

Not every topic needs every part. A pure explainer is just `index.html` +
`README.md`; a pure benchmark may skip the explainer.

## Rules

- **One dir per topic.** If unsure whether to reuse an existing topic dir or
  create a new one, **ask the user**.
- **Don't scaffold speculatively.** Create a topic dir when work on it starts.
  Add a topic-level `AGENTS.md` only if that topic needs conventions these
  don't cover.
- **Explain in layers**: mental model → mechanism → wire/API/code detail. A
  reader should be able to stop at any layer and still have learned something
  whole. Prefer visual explanation (inline SVG, step-throughs) over prose.
- **Commits are opt-in.** Don't commit or push unless the user asks.
- **Never commit sensitive information.** Keep personal data, secrets, and
  credentials out of commits. Use placeholders or environment variables, keep
  local secrets in ignored files, and review staged changes before committing.

## Language

- Systems experiments → **Go**, unless the thing being studied can't be done in
  Go (e.g. a kernel feature with no binding).
- Framework / AI-ML topics → **whatever the framework uses** (don't force Go).

## When benchmarking

- Record the environment: kernel, CPU, NIC, language/runtime version. A number
  without its machine is noise.
- Repeat runs; report median + spread, not one sample.
- Use the language's real bench harness when it fits (Go: `testing.B` /
  `go test -bench -benchmem`).
- State what you measure (throughput? latency? syscalls?) and how, before the
  numbers.
- Expose the tuning knob (buffer size, concurrency) as a flag — the result is
  the curve, not one point.

## HTML explainers & GitHub Pages

- Plain HTML/CSS/JS, **no build step**. Renders as-is on GitHub Pages at
  `<user>.github.io/<repo>/<topic>/`. `.nojekyll` at repo root serves files raw.
- Prefer self-contained (renders raw on Pages, works offline). A pinned,
  well-known CDN is allowed for a rendering aid like Mermaid
  (`mermaid@11/dist/mermaid.min.js`) — keep the diagram *source* inline (e.g. a
  `<pre class="mermaid">` block) so it degrades to readable text if the CDN is
  unreachable. Don't depend on a CDN for content the page can't do without.
- After adding a topic, link its explainer from the repo-root `index.html` and
  list the topic in `README.md`.
- Cite sources in the topic's `README.md` so a claim can be traced.
