# harbor-terminus-bedrock

A minimal end-to-end run of the [Harbor](https://www.harborframework.com)
agent-eval framework: build one task, then have a **real agent** (terminus-2,
driving **Claude Sonnet 4.5 on AWS Bedrock**) solve it in a container and be
graded automatically.

## What Harbor is (mental model)

Harbor runs an *agent* inside a *container* against a *task*, then a *verifier*
scores the result. A task is just a directory:

```
broken-service-task/
├── instruction.md        # the prompt the agent sees
├── task.toml             # config: image, resources, timeouts, network policy
├── environment/          # the container (Dockerfile + app files)
│   ├── Dockerfile
│   ├── main.go go.mod    # the Go service under test
│   ├── config.json       # the (buggy) config
│   ├── data/schema.sql   # the data file the health check looks for
│   └── run.sh
├── solution/solve.sh     # "oracle" reference fix (sanity-checks solvability)
└── tests/test.sh         # verifier: writes /logs/verifier/reward.txt (1/0)
```

The verifier writes a reward to `/logs/verifier/reward.txt` (`1` pass, `0`
fail); `reward.json` is read first if present. Grading is deterministic and
independent of the LLM.

## The task: "fix a broken service"

`widget-api` is a tiny Go HTTP server. `GET /health` returns `200 {"status":"ok"}`
**only** when `<data_dir>/schema.sql` exists. The bug: `config.json` sets
`data_dir=/var/lib/widget`, but the file actually ships at `/app/data/schema.sql`.
So `/health` returns `503`.

It's a *layered* debugging task — each layer alone is enough to solve it:
1. `curl /health` → `503 {"status":"unhealthy","detail":"required data file missing: /var/lib/widget/schema.sql"}`
2. server log → `level=error msg="data file not found" path=/var/lib/widget/schema.sql`
3. `config.json` `data_dir` points at a dir that doesn't exist; the file is under `/app/data`

Two valid fixes: repoint `data_dir` to `/app/data` (the intended one-liner), or
copy the file to `/var/lib/widget`. The verifier rebuilds, restarts the service
fresh, and requires `200 {"status":"ok"}` — so it grades the *persisted* fix,
not a hand-started process.

## Running it

Prereqs: Docker + compose v2 + buildx ≥ 0.17, `harbor` CLI, AWS creds with
Bedrock access.

The dataset path is the **topic dir** (`-p` scans its children for task dirs;
pointing at the task dir itself finds nothing):

```bash
export AWS_REGION=us-west-2

# 1. Validate the task is solvable (oracle runs solution/solve.sh, no LLM):
harbor run -p harbor-terminus-bedrock -a oracle -y -q -o /tmp/harbor-jobs

# 2. Run the real agent against Bedrock:
harbor run -p harbor-terminus-bedrock \
  -a terminus-2 \
  -m "bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0" \
  -y -q -o /tmp/harbor-jobs
```

- `-a` selects the agent (`oracle`, `terminus-2`, `claude-code`, …).
- `-m` is a litellm model string; Bedrock is `bedrock/<modelId>`. Newer Claude
  models need the **cross-region inference profile** id, hence the `us.` prefix.
- Credentials come from the standard AWS chain (the session's creds here); set
  `AWS_REGION`. terminus-2 calls the model from the harness (host), so the
  container can stay `no-network`.

Inspect a run: `harbor view /tmp/harbor-jobs`, or read
`/tmp/harbor-jobs/<ts>/<trial>/agent/recording.cast` for the agent's terminal.

## Result

| Agent | Model | Reward | Wall time |
|---|---|---|---|
| oracle | — | **1.0** | ~58s |
| terminus-2 | `bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0` | **1.0** | ~1m38s |

The agent's trajectory: `ls /app` → read `run.sh`/`main.go`/`config.json` →
noticed `/var/lib/widget` missing while `/app/data/schema.sql` exists →
`sed -i 's|"/var/lib/widget"|"/app/data"|' /app/config.json` → restart → `curl`
`200`. Exactly the intended path.

## Benchmark: many models (`bench/`)

Run the same task across several Bedrock models and compare. The model list is
`bench/models.txt`; the runner and report script live in `bench/`.

Prereqs: `harbor` on `PATH` (`export PATH="$HOME/.local/bin:$PATH"`) and AWS
creds that can call Bedrock in us-west-2 (`run.sh` defaults `AWS_REGION`).

```bash
cd bench && ./run.sh 3        # 6 models × k attempts (k defaults to 3 = 18 trials)
./report.py jobs             # aggregate newest job → results.md + results.csv
```

Edit `models.txt` to change the model set; pass a different `k` (e.g. `./run.sh 5`)
to change attempts.

Models compared (all reachable via Bedrock in us-west-2): Sonnet 5, Opus 5,
Haiku 4.5, GLM 4.7, GLM 5, Grok 4.6.

**Metrics** (all pulled from each trial's `result.json`, median [min–max] over
attempts):

| metric | source field | meaning |
|---|---|---|
| solve rate | `verifier_result.rewards.reward` | trials scoring 1.0 / attempts |
| cost_usd | `agent_result.cost_usd` | Bedrock cost, already priced |
| input / cache / output tokens | `agent_result.n_{input,cache,output}_tokens` | `cache` = prompt-cache reads (subset of input) |
| total tokens | input + output | raw token load |
| solve_sec | `agent_execution.{started,finished}_at` | time to solve (excludes image build + verify) |
| turns | `metadata.n_episodes` | LLM calls to solve |
| lat_ms | median of `metadata.api_request_times_msec` | per-call latency |

Results land in `bench/results.md` (and `.csv`). `bench/jobs/` is gitignored.

## Environment recorded

- Kernel: Linux 5.10 (amzn2int, x86_64) · Docker 25.0.16 · compose v5.5.1 · buildx 0.37.0
- harbor 0.22.0 · Go (in image) 1.22 · terminus-2 agent
- Bedrock region us-west-2

## Sources

- Harbor task docs: https://www.harborframework.com/docs/tasks
- Harbor agents: https://www.harborframework.com/docs/agents
- Getting started: https://www.harborframework.com/docs/getting-started
