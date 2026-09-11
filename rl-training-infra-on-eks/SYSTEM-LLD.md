# SYSTEM-LLD — actor / learner low-level design

Companion to `PLAN.md` §3. Concrete enough to implement from.
**Status:** design, not yet built.

---

## 1. Shape of the thing

Two pod roles, two data paths, opposite characteristics. Everything in this doc
follows from that asymmetry.

```mermaid
flowchart LR
  subgraph ACT["actor pod × N — Deployment · stateless · no AWS creds"]
    direction TB
    AE["M envs in one process"]
    AP["forward pass → mask illegal → sample"]
    AB["collect T steps<br/>into fragment"]
    AW["cached weights<br/>+ version"]
    AE --> AP --> AB
    AW -. loaded into .-> AP
  end

  subgraph LRN["learner pod × 1 — Deployment replicas=1 · learner-sa"]
    direction TB
    LH["HTTP server<br/>serving thread"]
    LG{"staleness gate"}
    LQ["queue"]
    LT["training thread<br/>GAE, PPO, version++"]
    LW["weight store<br/>in memory"]
    LH --> LG
    LG -- "accept" --> LQ --> LT --> LW
    LG -- "409 reject" --> LX["steps_rejected++"]
  end

  S3[("S3<br/>metrics JSONL<br/>checkpoints")]

  AB -- "POST /rollout<br/>~30 KB · droppable" --> LH
  LW -- "GET /weights<br/>0.5–205 MB · 304 if current" --> AW
  LT --> S3
```

| | Experience path (actor → learner) | Weight path (learner → actor) |
|---|---|---|
| Direction | many → one | one → many |
| Volume per message | **~4 KB** | **0.5 MB → 200 MB** (see §7) |
| Frequency | high (every T steps per actor) | low (tunable) |
| Loss tolerance | **droppable** — experience has a shelf life | not droppable |
| Scaling worry | learner ingest concurrency | **learner egress bandwidth** |

The counter-intuitive result, quantified in §7: the experience path is trivially
small and the **weight path is the bottleneck**. Most of the interesting infra
work is on the return leg.

## 2. The environment (2048)

Sealed, boring, deterministic rules. Written to the Gymnasium API so it is
swappable.

| Item | Representation |
|---|---|
| Board | `uint8[16]` of exponents. `0` = empty, `1` = tile "2", `2` = "4", … `11` = "2048" |
| Action | `Discrete(4)` — 0=up, 1=right, 2=down, 3=left |
| Illegal action | a move that changes no cell. Enumerated cheaply by trial; exposed as a 4-bool mask in `info` |
| Reward | sum of tile values created by merges on that move (standard 2048 score delta) |
| `terminated` | no legal move remains |
| `truncated` | step cap hit (`--max-episode-steps`, default 5000) |
| Spawn | after each accepted move, one tile in a uniformly random empty cell: 90% "2", 10% "4" |

**Illegal-action handling:** the policy's logits are masked to `-inf` on illegal
moves before sampling. The mask is recomputed on the learner from the stored
board, *not* transmitted — it is a pure function of the board, so sending it
would be redundant bytes.

`--step-cost-ms` (float milliseconds) inserts a busy-wait of the given duration
inside `step()`. Float so sub-millisecond costs are expressible — `0.05` is a
meaningful setting, and real 2048 sits below `0.01` unaided. This
is a load generator to simulate expensive environments; it is not part of 2048.
Busy-wait rather than `sleep` so it consumes a core, as a real env would.

## 3. The policy network

```mermaid
flowchart LR
  BD["board<br/>uint8 x 16"] -- "one-hot<br/>16 cells x 16 exponents" --> OH["float32 x 256"]
  OH --> MLP["MLP<br/>hidden_dim x n_layers"]
  MLP --> PL["policy logits x 4"]
  MLP --> VL["value x 1"]
  PL -. "illegal moves masked to -inf" .-> SMP["sample action"]
```

One-hot expansion (16 cells × 16 possible exponents) happens **on whichever side
needs it** — never on the wire. Actor expands for its forward pass; learner
expands from the received boards.

`--hidden-dim` / `--n-layers` are deliberately **load generators**, not
architecture choices. A 50M-parameter MLP on a 256-float input is not a sensible
model; it exists to move learner cost into the regime where a GPU is required, so
the scheduling and cost story is real rather than theatrical. Stated plainly so
nobody reads the results as an ML claim.

| Config | Params | fp32 size |
|---|---|---|
| `H=256, L=2` (default) | ~133 K | **~0.5 MB** |
| `H=1024, L=3` | ~2.4 M | ~9.5 MB |
| `H=4096, L=4` | ~51 M | **~205 MB** |

## 4. Actor pod

**Deployment**, `replicas=N`. Stateless. No AWS credentials — talks only to the
learner Service. Spot-eligible (P6).

```
startup:
  envs = [Env() for _ in range(envs_per_actor)]      # M envs, one process
  weights, version = GET /weights                    # block until learner ready
  policy.load(weights)

loop forever:
  # --- collect one rollout fragment -------------------------------
  frag = []
  for t in range(rollout_len):                       # T, default 128
      obs_batch   = one_hot(boards)                  # M x 256
      logits, val = policy(obs_batch)                # single batched forward
      logits      = mask_illegal(logits, boards)
      action      = sample(logits)
      logp        = log_prob(logits, action)
      reward, term, trunc = envs.step(action)
      frag.append(boards, action, logp, reward, term|trunc, val)
      boards = next_boards; reset where done

  # --- ship it, fire and forget ----------------------------------
  try:    POST /rollout  (header: version, counters | body: packed frag)
  except: drop_fragment(); steps_dropped += len(frag)   # never retry, see §8

  # --- refresh weights on a schedule ----------------------------
  if fragments_since_pull >= weight_pull_every:
      weights, version = GET /weights?have=<version> # 304 if unchanged
      policy.load(weights)
```

Knobs and what they are for:

| Flag | Default | Purpose |
|---|---|---|
| `--envs-per-actor M` | 8 | **P1 knob.** Batches the forward pass; amortizes Python overhead |
| `--rollout-len T` | 128 | steps per POST. Trades payload size against staleness |
| `--weight-pull-every` | 4 | fragments between weight pulls. **Physical staleness control** |
| `--step-cost-ms` | 0 | simulated env cost, float ms |
| `--learner-url` | `http://learner:8080` | ClusterIP Service |

Actor-side timing breakdown, reported every fragment — this **is** the P1/P2
deliverable, not incidental logging:

```
t_env      time inside env.step()
t_forward  time in policy forward pass
t_post     time blocked on POST /rollout
t_pull     time blocked on GET /weights
```

`t_post + t_pull` is the actor's idle-on-infra fraction. Driving it toward zero
is the whole game.

## 5. Learner pod

**Deployment `replicas=1`** (not a StatefulSet — no PVC, state lives in S3).
Annotated `karpenter.sh/do-not-disrupt: "true"` except in P5, where its absence
is the experiment. `learner-sa` ServiceAccount with Pod Identity for S3.

Two threads, one process:

```
--- serving thread(s): HTTP ---------------------------------------
POST /rollout:
    delta = current_version - header.version
    if delta > max_staleness:
        steps_rejected += header.steps
        return 409 Conflict            # actor wasted that work; visible in metrics
    queue.put(unpack(body))
    steps_accepted += header.steps
    return 204

GET /weights?have=V:
    if V == current_version: return 304 Not Modified
    return 200, header{version}, body{packed tensors}

GET /metrics:  live counters, for port-forward poking

--- training thread ------------------------------------------------
loop forever:
    batch = drain queue until >= batch_steps        # default 4096 steps
    obs   = one_hot(batch.boards)
    adv   = gae(batch.rewards, batch.values, batch.dones, gamma, lam)
    for epoch in range(ppo_epochs):                # default 4
        ratio = exp(new_logp - batch.logp)         # <-- tolerates staleness
        loss  = clipped_policy_loss + vf_coef*value_loss - ent_coef*entropy
        step()
    current_version += 1
    publish(weights)
    if version % ckpt_every == 0: put_s3(weights)
    put_s3(metrics_jsonl)                          # appended every flush_secs
```

**Why PPO tolerates staleness at all:** the importance ratio
`exp(new_logp - old_logp)` explicitly corrects for the batch having been
generated by an older policy, and the clip bounds how far that correction is
trusted. That is the entire reason `--max-staleness > 0` is sound rather than a
hack. It is also the only piece of algorithm knowledge this system requires.

**GIL note:** the serving thread and training thread share a process. torch
releases the GIL during tensor ops, so overlap is real but imperfect. If
`t_post` at the actor turns out to be dominated by learner-side GIL contention,
the fix is a separate ingest process with shared memory — to be decided by
measurement, not upfront.

## 6. Wire protocol

HTTP/1.1 with keep-alive, over a ClusterIP Service. Not gRPC, not protobuf, no
broker — deliberately. The point is to measure where plain HTTP breaks, so that
any later optimization has a baseline to beat.

### `POST /rollout`

Headers carry metadata; body is one packed binary blob (little-endian, fixed
field order, no framing per field — lengths derive from `T` and `M`).

```
X-Actor-Id:        <pod name>
X-Weight-Version:  <uint64>   # version used to generate this fragment
X-Steps:           <T*M>      # steps in THIS fragment
X-Timing:          t_env,t_forward,t_post,t_pull        # piggybacked metrics
X-Counters:        steps_generated,steps_dropped        # actor cumulative
Content-Type:      application/octet-stream
```

`X-Counters` exists because `steps_dropped` is only observable **at the actor**
(the learner never sees a fragment that failed to send), while the closure
invariant in `PLAN.md` §5.1 is checked **at the learner**. Piggybacking the
actor's cumulative totals on the next successful POST closes that loop with zero
extra round trips. Consequence worth stating: if an actor dies with unsent
drops, those steps are never reported, which is one of the reasons the invariant
is allowed 0.5% slack rather than requiring exact equality.

Body layout, per step, for `T*M` steps:

| Field | Type | Bytes/step | Why |
|---|---|---|---|
| board | `uint8[16]` | 16 | **compact form.** One-hot expansion happens on the learner |
| action | `uint8` | 1 | |
| logprob | `float32` | 4 | needed for the PPO ratio |
| reward | `float32` | 4 | |
| done | `uint8` | 1 | terminated OR truncated, collapsed |
| value | `float32` | 4 | actor already computed it; recomputing on learner would cost more than 4 bytes |
| **total** | | **30 B** | |

At `T=128, M=8` → 1024 steps → **~30 KB per POST**, plus headers.

**The one deliberate encoding decision:** send `uint8[16]` boards, not one-hot
`float32[256]`. That is 16 B vs 1024 B per step — **64× on the obs field, ~34×
on the whole fragment**. This is the lever that decides whether the experience
path ever becomes a bottleneck, so it is worth an explicit measurement rather
than a silent default. A further ~2× is available by bit-packing the board into
a `uint64` (4 bits per cell), noted as an optimization with a known ceiling.

### `GET /weights?have=<version>`

```
200: X-Weight-Version: <uint64>
     body = packed float32 tensors, fixed layout matching the model
304: body empty (actor's cached version is current)
```

`304` matters more than it looks: with `--weight-pull-every` small and a slow
learner, most pulls are no-ops, and returning 200 with 200 MB instead of 304
would dominate all network traffic in the system.

## 7. Byte budget — the actual bottleneck

Worked at 20 actors, `M=8`, `T=128`, ~10k steps/sec/actor.

**Experience path:** 10,000 steps/s ÷ 1024 steps/fragment ≈ 10 POSTs/s/actor
× 30 KB = **300 KB/s per actor**, ≈ **6 MB/s** for 20 actors. Nothing. A single
pod handles this without noticing.

**Weight path**, if every actor pulls on every interval and gets a 200:

| Model | Weight blob | 20 actors × 1 pull/s |
|---|---|---|
| `H=256, L=2` | 0.5 MB | 10 MB/s — fine |
| `H=1024, L=3` | 9.5 MB | 190 MB/s — learner NIC is now the constraint |
| `H=4096, L=4` | **205 MB** | **4 GB/s — impossible** |

So: **increasing model size does not merely slow the learner, it makes the
coupling cost explode.** The experiments in P3/P4 are largely about which of
these levers to pull:

1. **Pull less often** — more staleness, more `409` rejections. Free but bounded.
2. **`304` on unchanged** — already in the protocol; costs nothing.
3. **fp16 on the wire** — 2×, trivial to add, measurable accuracy question.
4. **Distribute weights via S3 instead of the learner** — learner `PUT`s once,
   actors `GET` from S3. Trades added latency for effectively unlimited fan-out.
   **This would change the IAM posture:** actors currently hold no AWS
   credentials, and this variant requires them to have an SA with `GetObject`.
   `PLAN.md` §8 needs amending if adopted.
5. Delta/sparse weight updates — noted, deliberately out of scope for v1.

## 8. Failure semantics

| Failure | Behaviour | Why |
|---|---|---|
| Actor dies | learner simply receives fewer fragments; no state lost. Deployment replaces it | actors are stateless by construction — this is what makes them Spot-eligible |
| `POST /rollout` fails | **drop the fragment, do not retry.** Add its step count to `steps_dropped` | experience has a shelf life; a retried fragment is staler and may be rejected anyway. Retrying trades useful work for useless work |
| Fragment rejected (`409`) | actor discards it and keeps going; learner adds its step count to `steps_rejected` | it means `weight_pull_every` is mistuned relative to `max_staleness` — see §9 |
| Learner dies | actors get connection errors and back off. On restart, learner loads the last S3 checkpoint; `version` resumes from it | learner is the deliberate SPOF; mitigated by on-demand + `do-not-disrupt`, not by replication |
| Learner slow | queue grows, `t_post` at actors rises, staleness climbs, rejections start | the system degrades observably rather than silently |

Deliberately **no** replication of the learner and **no** experience durability.
Losing a rollout fragment costs a fraction of a second of work; engineering
around it would be the wrong trade and would obscure the measurements.

## 9. Metrics contract

Actors piggyback counters on the `X-Timing` header — no separate metrics path,
no scrape target, no Prometheus. The learner aggregates and appends JSONL to S3
every `--flush-secs`.

One record per flush:

All four step counters are cumulative and in units of **env steps** (not
fragments), so that `PLAN.md` §5.1's closure invariant is checkable directly from
any two records.

```json
{
  "ts": 1757203200.0, "version": 412, "actors": 20,

  "steps_generated": 8433664,
  "steps_accepted":  8237000,
  "steps_rejected":   184000,
  "steps_dropped":     12664,
  "steps_accepted_per_sec": 197432,
  "reject_rate": 0.0219,

  "learner_busy_frac": 0.81,
  "staleness_p50": 1, "staleness_p99": 3,

  "post_bytes_per_sec": 5931008,
  "weight_bytes_per_sec": 10485760,
  "post_latency_p99_ms": 42.7,

  "t_env_frac": 0.62, "t_forward_frac": 0.21,
  "t_post_frac": 0.13, "t_pull_frac": 0.04,
  "actor_idle_frac": 0.17,

  "episode_return_mean": 3184.0, "max_tile": 512
}
```

`8237000 + 184000 + 12664 == 8433664` — the closure invariant holds in this
sample, and a consumer should assert it.

Three derived quantities are the actual deliverables:

- **`learner_busy_frac`** — time in the optimizer step ÷ wall-clock, measured
  in-process. **Excludes queue-wait**, because queue-wait is exactly what a
  starved learner looks like and folding it in would hide the signal. Not from
  `kubectl top`, whose ~15s resolution is too coarse; that is the cross-check
  only.
- **`actor_idle_frac`** = `t_post_frac + t_pull_frac` — the actor's
  idle-on-infrastructure fraction. Driving it toward zero is the whole game.
- **`reject_rate`** — the mistuning indicator. Non-zero means
  `--weight-pull-every` and `--max-staleness` disagree, and actors are burning
  CPU on work the learner throws away. Above 5% the run is invalid per
  `PLAN.md` §5.3, not merely suboptimal.

`post_latency_p99_ms` is measured **at the actor**, first byte sent to response
received, so it deliberately includes learner queueing and GIL contention — the
things a learner-side timer would flatter away.

`episode_return_mean` and `max_tile` exist only to confirm the sealed algorithm
is still learning. They are a smoke test, never a result.

## 10. Config reference

| Flag | Default | Side | Phase it matters |
|---|---|---|---|
| `--envs-per-actor` | 8 | actor | P1 |
| `--rollout-len` | 128 | actor | P2 |
| `--weight-pull-every` | 4 | actor | P2, P3 |
| `--step-cost-ms` | 0 | actor | **P3** |
| `--hidden-dim` | 256 | both | **P3, P4** |
| `--n-layers` | 2 | both | P3, P4 |
| `--max-staleness` | 2 | learner | **P2, P3** |
| `--batch-steps` | 4096 | learner | P2 |
| `--ppo-epochs` | 4 | learner | sealed, never tuned |
| `--gamma` / `--lam` / `--clip` | 0.99 / 0.95 / 0.2 | learner | sealed, never tuned |
| `--flush-secs` | 10 | learner | all |
| `--ckpt-every` | 100 | learner | P5, P6 |

The "sealed, never tuned" rows are load-bearing: they are recorded so results are
reproducible, and they are never varied, because tuning the algorithm is
explicitly a non-goal (`PLAN.md` §2).

## 11. Deliberately absent from v1

| Not building | Add when |
|---|---|
| Replay buffer | testing `--max-staleness=∞`, i.e. genuinely off-policy operation |
| gRPC / protobuf | HTTP is measured as the bottleneck, with a number |
| Message broker (Redis/SQS) | learner ingest concurrency is proven to be the wall |
| Prometheus / Grafana | JSONL-to-S3 stops answering the question |
| PVC / StatefulSet | never — artifacts belong in S3, and this cluster has no working Auto Mode StorageClass anyway |
| Multi-learner / DDP | single-GPU learner is saturated and still the constraint |
| Weight delta compression | fp16 and S3 distribution have both been tried and measured |

Each row is a rung we climb only when a measurement forces it. The point of the
topic is the measurement that forces it, not the destination.
