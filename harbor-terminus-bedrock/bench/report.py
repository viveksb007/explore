#!/usr/bin/env python3
"""Aggregate a Harbor job into a per-model comparison table.

Usage: report.py [jobs_dir]   (defaults to ./jobs; uses the newest job inside)

Reads every trial result.json and, per model, reports solve rate plus the
median [min-max] of: cost, tokens (input/cache/output/total), time-to-solve
(agent_execution), LLM turns, and median per-call latency. Writes results.md
and results.csv next to this script.
"""
import csv
import glob
import json
import os
import statistics
import sys
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))


def _secs(a, b):
    f = "%Y-%m-%dT%H:%M:%S.%f%z"
    try:
        return (datetime.strptime(b.replace("Z", "+0000"), f)
                - datetime.strptime(a.replace("Z", "+0000"), f)).total_seconds()
    except Exception:
        return None


def _short(model):
    return model.split("/")[-1].replace("anthropic.claude-", "").replace("us.", "")


def load_trials(job_dir):
    rows = []
    for rj in glob.glob(os.path.join(job_dir, "*", "result.json")):
        r = json.load(open(rj))
        ar = r.get("agent_result") or {}
        meta = ar.get("metadata") or {}
        lat = meta.get("api_request_times_msec") or []
        reward = ((r.get("verifier_result") or {}).get("rewards") or {}).get("reward")
        rows.append({
            "model": (r.get("config") or {}).get("agent", {}).get("model_name") or "?",
            "reward": reward,
            "solved": 1 if reward == 1.0 else 0,
            "exception": bool(r.get("exception_info")),
            "in": ar.get("n_input_tokens"),
            "cache": ar.get("n_cache_tokens"),
            "out": ar.get("n_output_tokens"),
            "total": (ar.get("n_input_tokens") or 0) + (ar.get("n_output_tokens") or 0),
            "cost": ar.get("cost_usd"),
            "episodes": meta.get("n_episodes"),
            "solve_sec": _secs((r.get("agent_execution") or {}).get("started_at"),
                               (r.get("agent_execution") or {}).get("finished_at")),
            "lat_ms": statistics.median(lat) if lat else None,
        })
    return rows


def med_span(vals):
    vals = [v for v in vals if v is not None]
    if not vals:
        return None, None, None
    return statistics.median(vals), min(vals), max(vals)


def fmt(vals, nd=0):
    m, lo, hi = med_span(vals)
    if m is None:
        return "-"
    q = f"{{:.{nd}f}}"
    if lo == hi:
        return q.format(m)
    return f"{q.format(m)} [{q.format(lo)}–{q.format(hi)}]"


def main():
    jobs = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "jobs")
    job_dirs = sorted(glob.glob(os.path.join(jobs, "2*")), key=os.path.getmtime)
    if not job_dirs:
        sys.exit(f"no job dirs under {jobs}")
    job = job_dirs[-1]
    rows = load_trials(job)
    if not rows:
        sys.exit(f"no trials in {job}")

    models = sorted({r["model"] for r in rows})
    cols = ["model", "solve", "cost_usd", "total_tok", "in_tok", "cache_tok",
            "out_tok", "solve_sec", "turns", "lat_ms"]
    table, csv_rows = [], []
    for m in models:
        g = [r for r in rows if r["model"] == m]
        k = len(g)
        solved = sum(r["solved"] for r in g)
        exc = sum(r["exception"] for r in g)
        row = {
            "model": _short(m),
            "solve": f"{solved}/{k}" + (f" ({exc} err)" if exc else ""),
            "cost_usd": fmt([r["cost"] for r in g], 4),
            "total_tok": fmt([r["total"] for r in g]),
            "in_tok": fmt([r["in"] for r in g]),
            "cache_tok": fmt([r["cache"] for r in g]),
            "out_tok": fmt([r["out"] for r in g]),
            "solve_sec": fmt([r["solve_sec"] for r in g], 1),
            "turns": fmt([r["episodes"] for r in g]),
            "lat_ms": fmt([r["lat_ms"] for r in g], 0),
        }
        table.append(row)
        csv_rows.append(row)

    # markdown
    md = [f"# Benchmark: broken-service-task (terminus-2)",
          "",
          f"Job: `{os.path.relpath(job, HERE)}` · {len(rows)} trials · "
          f"median [min–max] over attempts.",
          "",
          "| " + " | ".join(cols) + " |",
          "|" + "|".join(["---"] * len(cols)) + "|"]
    for row in table:
        md.append("| " + " | ".join(str(row[c]) for c in cols) + " |")
    md += ["",
           "- **solve** = trials with reward 1.0 / attempts.  **total_tok** = input+output.",
           "- **cache_tok** = prompt-cache reads (subset of input).  **solve_sec** = agent_execution wall time.",
           "- **turns** = LLM calls (episodes).  **lat_ms** = median per-call latency."]
    open(os.path.join(HERE, "results.md"), "w").write("\n".join(md) + "\n")

    with open(os.path.join(HERE, "results.csv"), "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        w.writerows(csv_rows)

    print("\n".join(md))
    print(f"\nwrote {os.path.join(HERE, 'results.md')} and results.csv")


if __name__ == "__main__":
    main()
