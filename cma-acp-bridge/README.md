# cma-acp-bridge

Use a **Claude Managed Agent** (CMA, which runs on Anthropic's infrastructure)
from a local agent app such as [t3code](https://github.com/pingdotgg/t3code) or
Zed. Claude Desktop can't connect to remote Managed Agents. Many apps can,
however, launch any program that speaks the **Agent Client Protocol (ACP)**. This
bridge is such a program: a small ACP agent that sends everything on to one
Managed Agent.

```
ACP client ──stdio JSON-RPC──▶ bridge ──HTTPS + SSE──▶ Managed Agents API
```

The explainer is [`index.html`](index.html). It covers the mental model, how a
turn and the permission policies work, and the wire-level mapping and edge cases.

## Why a bridge rather than a t3code fork

t3code accepts any ACP agent with no code changes, through **Settings → Providers →
Add provider → Show more → Local ACP command**. A native t3code provider means
implementing `ProviderAdapterV2`; the reference adapter, Pi, is about 4.4k lines
plus 7k lines of tests. It would also mean maintaining a fork of a monorepo that
changes quickly. The bridge is about 450 lines and works in any ACP client.
See [`docs/internals/adding-a-provider.md`](https://github.com/pingdotgg/t3code/blob/main/docs/internals/adding-a-provider.md)
and [`docs/user/providers-acp.md`](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-acp.md).

## Layout

```
bridge/
├── src/bridge.ts     # the ACP agent (entry point; runs directly with Node ≥ 23, no build step)
├── src/mapping.ts    # pure translations: prompt blocks, tool kind/title, results
├── test/fake-cma.ts  # in-memory fake of the Managed Agents endpoints used, with scripted scenarios
├── test/harness.ts   # minimal ACP client that spawns the bridge (like t3code does)
├── test/e2e.ts       # 9 scenarios against the fake server
└── test/live.ts      # smoke test against a real agent
```

## Configuration (environment)

| var | required | meaning |
|---|---|---|
| `ANTHROPIC_API_KEY` | yes | API key for the workspace that owns the agent |
| `CMA_AGENT_ID` | yes | `agent_…`. One bridge process serves one agent; add the bridge again for each additional agent |
| `CMA_ENVIRONMENT_ID` | yes (bridge) | `env_…`, the environment each session's container runs in. `test/live.ts` picks the first one if this is unset |
| `CMA_VAULT_IDS` | no | comma-separated vault ids, for MCP or credentials the agent needs |
| `CMA_BRIDGE_DEBUG=1` | no | log every Managed Agents event to stderr |

Put them in `cma-acp-bridge/.env`. That file is gitignored by the repo-root
`.gitignore`.

## Run

```bash
cd cma-acp-bridge/bridge
npm install
npm run typecheck
npm test                                    # e2e vs fake server
node --env-file=../.env test/live.ts        # live: one prompt to the real agent
CMA_LIVE_ANSWER=allow node --env-file=../.env test/live.ts "…"   # approve paused calls
```

`test/live.ts` answers permission prompts with `CMA_LIVE_ANSWER`, which defaults
to `deny`. An unattended run should never approve everything.

### In t3code

Go to Settings → Providers → Add provider → Show more → **Local ACP command**, and fill in:

- **Executable:** `node`
- **Arguments:** `/absolute/path/to/cma-acp-bridge/bridge/src/bridge.ts`
- **Environment overrides:** `ANTHROPIC_API_KEY`, `CMA_AGENT_ID`, `CMA_ENVIRONMENT_ID`

Point the t3code project at any folder, an empty one is fine. The agent works in
its own remote container, so t3code's diff, checkpoint, and terminal panels won't
show its changes.

## How the three permission policies surface

The bridge acts on `evaluated_permission` on each `agent.tool_use` /
`agent.mcp_tool_use` event, not on the configured policy. This means
`always_allow`, `always_ask`, and `auto` all go through one code path:

| `evaluated_permission` | produced by | client sees | bridge sends |
|---|---|---|---|
| `allow` | `always_allow`, or `auto` judged it safe | tool row: running → completed | nothing |
| `deny` | `auto` judged it `high_risk` (or the tool isn't enabled) | tool row: failed, with the evaluation note | nothing; a confirmation would be HTTP 400 |
| `ask` | `always_ask`, or `auto` reached no determination | Allow / Deny prompt | `user.tool_confirmation` (`deny_message` on deny) |

The prompt only offers `allow_once` and `reject_once`. Managed Agents confirmations
apply to one call at a time, and t3code's guidance is not to imitate a permission
mode the provider doesn't enforce.

## Results

### E2E vs fake server

Environment: Linux 7.0.0-1017-aws, Node v26.8.1, `@anthropic-ai/sdk` 1.9.0,
`@agentclientprotocol/sdk` 2.7.0 (ACP v1 stable entry point).

```
ok   plain reply: previews + buffered message reconcile to exact text
ok   always_allow: tool runs, no permission prompt
ok   always_ask + user allows: prompt shown, tool completes
ok   always_ask + user denies: tool fails, deny reason reaches agent
ok   auto: allow runs silently, deny is reported (no prompt), ask prompts
ok   dropped SSE stream: reconnect + history replay, no duplicate text
ok   cancel mid-turn -> user.interrupt -> stopReason cancelled
ok   cancel while a permission prompt is open: deny, then interrupt
ok   session/list + session/load replay history in a fresh bridge
9 passed
```

The fake server follows the documented event shapes. It is not the real service,
so the live run below is what confirms the bridge works against it.

### Live (2026-11-17)

These runs used agent `slack-ops-agent` (`agent_01VuAfuVXb5TXNxG4VG2Hgc5` v4,
`claude-opus-5`, effort high) in environment `env_01C4anYxXLrLQE19X2mzwUVx`, with
the same machine and SDKs as above. The agent has **only custom tools**
(`read_thread`, `post_to_thread`, `read_task`, `update_task`, `create_file`) and
no built-in toolset.

| prompt | result |
|---|---|
| "say hello, run `uname -a`" | streamed reply, `end_turn`, 0 tool calls, 4.3 s. The agent correctly said it has no shell |
| "use create_file to make hello.txt" | 2 custom tool calls (`read_thread`, `create_file`) shown as tool rows, each answered with the bridge's error and marked failed. The agent recovered and reported the error. `end_turn`, 12.0 s |

What the live runs confirmed: creating a session, stream-first send, live text
previews, the idle and end-of-turn checks, and the custom-tool round trip. The
permission-policy paths (`allow` / `deny` / `ask`) could **not** be exercised live
on this agent, because permission policies only apply to built-in and MCP tools.
They are covered only by the fake-server tests. The `tool_use_id` question below
is also still open for the same reason.

## Known gaps and open questions

- **`agent.tool_result.tool_use_id` form.** The bridge assumes it matches the
  tool-use **event id** (`sevt_…`), the same id that confirmations use. If it
  doesn't match, the bridge falls back to closing the oldest open tool call
  (FIFO). The live run will show which form is used.
- **Subagents and multi-agent threads.** Only the primary thread's stream is read.
  Subagent activity appears only through its effects.
- **Remote files.** Output in `/mnt/session/outputs` isn't downloaded. It could be
  fetched with the Files API (`files.list({scope_id: session})`) when a turn ends.
- **Custom tools.** These are answered with an error. This is where you could run
  tools on the client machine.
- **No ACP v2 yet.** The bridge speaks ACP v1. t3code negotiates v1 for agents
  that haven't moved to v2.

## Sources

- Managed Agents events, permission policies and client patterns: Claude API docs,
  *Managed Agents → Events & steering*, *Tools → Permission policies*, *Client patterns*
  (platform.claude.com/docs).
- ACP spec: <https://agentclientprotocol.com>. TypeScript SDK:
  <https://github.com/agentclientprotocol/typescript-sdk>.
- t3code provider architecture: `docs/internals/adding-a-provider.md`,
  `docs/internals/providers.md`, `docs/user/providers-acp.md`,
  `packages/provider-core/src/server/ProviderAdapter.ts` in
  <https://github.com/pingdotgg/t3code>.
