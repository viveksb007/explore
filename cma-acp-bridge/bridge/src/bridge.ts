#!/usr/bin/env node
// cma-acp-bridge: an ACP agent (stdio JSON-RPC) that fronts ONE Claude Managed
// Agent. Any ACP client (t3code "Local ACP command", Zed, ...) can then chat
// with the remote agent, see its tool calls, and approve the ones that pause.
//
//   ACP client  ──stdio/ndjson──▶  this bridge  ──HTTPS + SSE──▶  Managed Agents API
//
// Config (env):
//   ANTHROPIC_API_KEY     credentials (or any other source the SDK resolves)
//   CMA_AGENT_ID          agent_...  (one bridge instance = one agent)
//   CMA_ENVIRONMENT_ID    env_...    (where each session's container runs)
//   CMA_VAULT_IDS         optional, comma-separated vault ids
//   CMA_BRIDGE_DEBUG=1    log every CMA event to stderr
//
// stdout is the ACP channel: log ONLY to stderr.

import { Readable, Writable } from "node:stream";
import Anthropic from "@anthropic-ai/sdk";
import * as acp from "@agentclientprotocol/sdk";
import type { BetaManagedAgentsStreamSessionEvents as CmaEvent } from "@anthropic-ai/sdk/resources/beta/sessions/events";
import { evaluationNote, promptToCmaContent, resultText, textContent, toolKind, toolTitle } from "./mapping.ts";

const AGENT_ID = mustEnv("CMA_AGENT_ID");
const ENVIRONMENT_ID = mustEnv("CMA_ENVIRONMENT_ID");
const VAULT_IDS = (process.env.CMA_VAULT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const DEBUG = process.env.CMA_BRIDGE_DEBUG === "1";
const MAX_RECONNECTS = 5;

const cma = new Anthropic();
const log = (...a: unknown[]) => console.error("[cma-acp-bridge]", ...a);
const debug = (...a: unknown[]) => DEBUG && log(...a);

function mustEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`[cma-acp-bridge] missing required env ${name}`);
    process.exit(2);
  }
  return v;
}

// ---------------------------------------------------------------------------
// Per-ACP-session state. The ACP sessionId IS the CMA session id (sesn_...),
// so session/load after a restart needs no local mapping file.
// ---------------------------------------------------------------------------
type Session = {
  id: string;
  cwd: string;
  turn?: Turn;
  /** `ask` tool calls left unanswered from before a restart (found on load). */
  staleAsks: Set<string>;
};

type Turn = {
  cancelled: boolean;
  pendingPermissions: number;
  interruptSent: boolean;
  abort?: AbortController;
};

const sessions = new Map<string, Session>();

type Client = acp.AgentContext;
type Update = acp.SessionUpdate;

async function notify(client: Client, sessionId: string, update: Update) {
  await client.notify(acp.methods.client.session.update, { sessionId, update });
}

async function sendEvents(sessionId: string, events: Anthropic.Beta.Sessions.EventSendParams["events"]) {
  return cma.beta.sessions.events.send(sessionId, { events });
}

async function sendInterrupt(s: Session) {
  const t = s.turn;
  if (!t || t.interruptSent) return;
  t.interruptSent = true;
  try {
    await sendEvents(s.id, [{ type: "user.interrupt" }]);
  } catch (e) {
    log("interrupt failed:", (e as Error).message);
  }
}

// ---------------------------------------------------------------------------
// Tool-call bookkeeping shared by the live turn and history replay.
// ---------------------------------------------------------------------------
class ToolTracker {
  /** tool-use event id -> still open? (insertion-ordered for FIFO fallback) */
  open = new Map<string, true>();

  /** Resolve a result's `tool_use_id` to the tool_call we announced. */
  resolve(id: string): string | undefined {
    if (this.open.has(id)) return id;
    // Fallback if the result references a different id form: oldest open call.
    const first = this.open.keys().next();
    return first.done ? undefined : first.value;
  }
}

type ToolUseEvent = Extract<CmaEvent, { type: "agent.tool_use" | "agent.mcp_tool_use" | "agent.custom_tool_use" }>;

function toolCallFor(ev: ToolUseEvent): acp.ToolCall {
  const mcp = ev.type === "agent.mcp_tool_use" ? ev.mcp_server_name : undefined;
  const perm = ev.type === "agent.custom_tool_use" ? "allow" : (ev.evaluated_permission ?? "allow");
  const content: acp.ToolCallContent[] = [];
  if (perm === "deny") content.push(textContent(`Denied by the server's permission policy: ${evaluationNote(ev as never)}`));
  return {
    toolCallId: ev.id,
    title: toolTitle(ev.name, ev.input, mcp),
    name: ev.name,
    kind: ev.type === "agent.custom_tool_use" ? "other" : toolKind(ev.name),
    status: perm === "deny" ? "failed" : perm === "ask" ? "pending" : "in_progress",
    rawInput: ev.input,
    content,
    _meta: ev.type === "agent.custom_tool_use" ? { cma: { custom: true } } : { cma: { evaluation: evaluationNote(ev as never) } },
  };
}

/**
 * Map the non-interactive part of a CMA event to ACP updates. Used both for
 * live turns and for replaying history on session/load.
 */
async function mirror(client: Client, s: Session, ev: CmaEvent, tools: ToolTracker, replay: boolean) {
  switch (ev.type) {
    case "user.message":
      if (replay) {
        for (const b of ev.content) if (b.type === "text") await notify(client, s.id, { sessionUpdate: "user_message_chunk", content: { type: "text", text: b.text } });
      }
      return;
    case "agent.tool_use":
    case "agent.mcp_tool_use":
    case "agent.custom_tool_use": {
      const call = toolCallFor(ev);
      if (call.status !== "failed") tools.open.set(ev.id, true);
      await notify(client, s.id, { sessionUpdate: "tool_call", ...call });
      return;
    }
    case "agent.tool_result":
    case "agent.mcp_tool_result": {
      const ref = ev.type === "agent.tool_result" ? ev.tool_use_id : ev.mcp_tool_use_id;
      const id = tools.resolve(ref);
      if (!id) return;
      tools.open.delete(id);
      const text = resultText(ev.content);
      await notify(client, s.id, {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: ev.is_error ? "failed" : "completed",
        content: text ? [textContent(text)] : [],
        rawOutput: { content: ev.content, is_error: ev.is_error ?? false },
      });
      return;
    }
    case "user.tool_confirmation":
      if (replay) {
        s.staleAsks.delete(ev.tool_use_id);
        if (ev.result === "deny") {
          tools.open.delete(ev.tool_use_id);
          await notify(client, s.id, { sessionUpdate: "tool_call_update", toolCallId: ev.tool_use_id, status: "failed", content: [textContent(ev.deny_message ?? "Denied by user")] });
        } else {
          await notify(client, s.id, { sessionUpdate: "tool_call_update", toolCallId: ev.tool_use_id, status: "in_progress" });
        }
      }
      return;
    case "user.custom_tool_result":
      if (replay) {
        tools.open.delete(ev.custom_tool_use_id);
        await notify(client, s.id, { sessionUpdate: "tool_call_update", toolCallId: ev.custom_tool_use_id, status: ev.is_error ? "failed" : "completed", content: [textContent(resultText(ev.content))] });
      }
      return;
    case "session.error": {
      const err = ev.error as { type: string; message?: string; retry_status?: { type: string } };
      const retrying = err.retry_status?.type === "retrying";
      await notify(client, s.id, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: `\n[session ${retrying ? "error, retrying" : "error"}: ${err.type}${err.message ? ` — ${err.message}` : ""}]\n` },
      });
      return;
    }
    default:
      return;
  }
}

// ---------------------------------------------------------------------------
// session/prompt: one ACP prompt == one CMA user.message, run until the
// session goes idle with a non-`requires_action` stop reason.
// ---------------------------------------------------------------------------
async function runTurn(client: Client, s: Session, prompt: acp.ContentBlock[]): Promise<acp.StopReason> {
  const turn: Turn = { cancelled: false, pendingPermissions: 0, interruptSent: false };
  s.turn = turn;
  const tools = new ToolTracker();
  /** agent.message preview text already forwarded: event id -> per-block text */
  const previews = new Map<string, string[]>();
  const seen = new Set<string>();
  let sentId: string | undefined;
  /** Ignore idle events until our message is actually being processed. */
  let gateOpen = false;
  const since = new Date(Date.now() - 2000).toISOString();

  // A pending `ask` left over from a previous bridge process blocks every new
  // user.message (400 while requires_action). Settle it first.
  if (s.staleAsks.size > 0) {
    await sendEvents(
      s.id,
      [...s.staleAsks].map((id) => ({ type: "user.tool_confirmation" as const, tool_use_id: id, result: "deny" as const, deny_message: "Superseded: the user sent a new message instead." })),
    ).catch((e) => log("settling stale asks failed:", e.message));
    s.staleAsks.clear();
  }

  const handle = async (ev: CmaEvent | { type: "event_start" | "event_delta"; [k: string]: unknown }): Promise<acp.StopReason | undefined> => {
    // Dedupe across reconnect overlap. user.* events legitimately appear twice
    // (queued, then processed), so key on processed-ness too.
    if ("id" in ev && typeof ev.id === "string") {
      const key = `${ev.id}:${(ev as { processed_at?: string | null }).processed_at ? 1 : 0}`;
      if (seen.has(key)) return;
      seen.add(key);
    }
    debug("←", ev.type, "id" in ev ? ev.id : "");

    switch (ev.type) {
      // --- live text previews (opt-in via event_deltas) -------------------
      case "event_start": {
        const e = ev as unknown as Anthropic.Beta.Sessions.BetaManagedAgentsStartEvent;
        if (e.event.type === "agent.message") previews.set(e.event.id, []);
        return;
      }
      case "event_delta": {
        const d = ev as unknown as Anthropic.Beta.Sessions.BetaManagedAgentsDeltaEvent;
        const buf = previews.get(d.event_id) ?? [];
        previews.set(d.event_id, buf);
        const i = d.delta.index ?? 0;
        buf[i] = (buf[i] ?? "") + d.delta.content.text;
        await notify(client, s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: d.delta.content.text } });
        return;
      }
      // --- buffered (authoritative) text: forward only what previews missed
      case "agent.message": {
        const streamed = previews.get(ev.id) ?? [];
        previews.delete(ev.id);
        for (let i = 0; i < ev.content.length; i++) {
          const b = ev.content[i];
          if (b.type !== "text") continue;
          const already = streamed[i] ?? "";
          const rest = b.text.startsWith(already) ? b.text.slice(already.length) : b.text;
          if (rest) await notify(client, s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: rest } });
        }
        return;
      }
      case "user.message":
        if (ev.id === sentId && ev.processed_at) gateOpen = true;
        return;
      case "session.status_running":
        if (sentId) gateOpen = true;
        return;

      // --- tool calls: the three permission policies meet here -------------
      case "agent.tool_use":
      case "agent.mcp_tool_use": {
        await mirror(client, s, ev, tools, false);
        // always_allow / auto→allow: already running server-side, nothing to do.
        // auto→deny: the server refused it; mirror() marked it failed. A client
        //            confirmation would be a 400, so we only report.
        // always_ask / auto→ask: the session is paused on us. Ask the human.
        if (ev.evaluated_permission === "ask") await askPermission(client, s, turn, ev);
        return;
      }
      case "agent.custom_tool_use": {
        // Custom tools would execute HERE, on the client machine. This bridge
        // ships none, so answer with an error the agent can recover from.
        await mirror(client, s, ev, tools, false);
        const msg = `The cma-acp-bridge client has no implementation for custom tool "${ev.name}".`;
        await sendEvents(s.id, [{ type: "user.custom_tool_result", custom_tool_use_id: ev.id, is_error: true, content: [{ type: "text", text: msg }] }]);
        tools.open.delete(ev.id);
        await notify(client, s.id, { sessionUpdate: "tool_call_update", toolCallId: ev.id, status: "failed", content: [textContent(msg)] });
        return;
      }

      // --- end of turn ----------------------------------------------------
      case "session.status_idle": {
        if (!gateOpen) return; // a stale idle from before our message
        const reason = ev.stop_reason.type;
        if (reason === "requires_action") return; // asks are handled inline above
        if (turn.cancelled) return "cancelled";
        if (reason === "end_turn") return "end_turn";
        if (reason === "refusal") return "refusal";
        if (reason === "budget_reached") {
          await notify(client, s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n\n[Session budget reached — raise or remove the session budget to continue.]" } });
          return "max_turn_requests";
        }
        if (reason === "retries_exhausted") throw acp.RequestError.internalError({ cma: ev.stop_reason }, "Managed Agents session failed: retries exhausted");
        return "end_turn"; // tolerate unknown stop reasons
      }
      case "session.status_terminated":
        if (turn.cancelled) return "cancelled";
        throw acp.RequestError.internalError({ sessionId: s.id }, "Managed Agents session terminated");

      default:
        await mirror(client, s, ev as CmaEvent, tools, false);
        return;
    }
  };

  try {
    for (let attempt = 0; ; attempt++) {
      // Stream FIRST, then send: the SSE stream has no replay.
      const stream = await cma.beta.sessions.events.stream(s.id, { event_deltas: ["agent.message"] });
      turn.abort = stream.controller;
      if (attempt === 0) {
        const sent = await sendEvents(s.id, [{ type: "user.message", content: promptToCmaContent(prompt) }]);
        sentId = sent.data?.[0]?.id;
        if (!sentId) gateOpen = true; // can't correlate; trust the next idle
      } else {
        // Reconnect: cover the gap with history, deduped by event id. Skip
        // everything before our own user.message so an earlier turn's idle
        // can't end this one.
        let reached = !sentId;
        for await (const ev of cma.beta.sessions.events.list(s.id, { "created_at[gte]": since, order: "asc" })) {
          if (!reached) {
            if ((ev as { id?: string }).id !== sentId) continue;
            reached = true;
          }
          const r = await handle(ev as CmaEvent);
          if (r) return r;
        }
      }
      try {
        for await (const ev of stream) {
          const r = await handle(ev as CmaEvent);
          if (r) return r;
        }
        log("stream ended before the turn finished; reconnecting");
      } catch (e) {
        if (e instanceof acp.RequestError) throw e;
        if (turn.cancelled && turn.abort?.signal.aborted) return "cancelled";
        log(`stream error (attempt ${attempt + 1}/${MAX_RECONNECTS}):`, (e as Error).message);
      }
      if (attempt + 1 >= MAX_RECONNECTS) throw acp.RequestError.internalError(undefined, "lost the Managed Agents event stream");
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  } finally {
    turn.abort?.abort();
    // A finished/stopped turn leaves nothing open in the client.
    for (const id of tools.open.keys()) {
      await notify(client, s.id, { sessionUpdate: "tool_call_update", toolCallId: id, status: "failed" }).catch(() => {});
    }
    s.turn = undefined;
  }
}

async function askPermission(client: Client, s: Session, turn: Turn, ev: Extract<CmaEvent, { type: "agent.tool_use" | "agent.mcp_tool_use" }>) {
  let allow = false;
  let denyMessage = "The user denied this tool call.";
  if (turn.cancelled) {
    denyMessage = "The user cancelled the turn.";
  } else {
    turn.pendingPermissions++;
    try {
      const res = await client.request(acp.methods.client.session.requestPermission, {
        sessionId: s.id,
        toolCall: {
          toolCallId: ev.id,
          title: toolTitle(ev.name, ev.input, ev.type === "agent.mcp_tool_use" ? ev.mcp_server_name : undefined),
          kind: toolKind(ev.name),
          status: "pending",
          rawInput: ev.input,
        },
        // CMA confirmations are per call; there is no server-side "always",
        // so we only offer the options the server actually enforces.
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });
      allow = res.outcome.outcome === "selected" && res.outcome.optionId === "allow";
      if (res.outcome.outcome === "cancelled") denyMessage = "The user cancelled the turn.";
    } catch (e) {
      log("permission request failed, denying:", (e as Error).message);
    } finally {
      turn.pendingPermissions--;
    }
  }
  await sendEvents(s.id, [
    allow
      ? { type: "user.tool_confirmation", tool_use_id: ev.id, result: "allow" }
      : { type: "user.tool_confirmation", tool_use_id: ev.id, result: "deny", deny_message: denyMessage },
  ]);
  await notify(client, s.id, {
    sessionUpdate: "tool_call_update",
    toolCallId: ev.id,
    status: allow ? "in_progress" : "failed",
    ...(allow ? {} : { content: [textContent(denyMessage)] }),
  });
  if (turn.cancelled && turn.pendingPermissions === 0) await sendInterrupt(s);
}

// ---------------------------------------------------------------------------
// session/load: replay the CMA event history as ACP updates.
// ---------------------------------------------------------------------------
async function replayHistory(client: Client, s: Session) {
  const tools = new ToolTracker();
  for await (const ev of cma.beta.sessions.events.list(s.id, { order: "asc" })) {
    const e = ev as CmaEvent;
    if (e.type === "agent.message") {
      for (const b of e.content) if (b.type === "text") await notify(client, s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: b.text } });
      continue;
    }
    if ((e.type === "agent.tool_use" || e.type === "agent.mcp_tool_use") && e.evaluated_permission === "ask") s.staleAsks.add(e.id);
    await mirror(client, s, e, tools, true);
  }
  // Calls that never got a result (e.g. session ended mid-tool) stay visible as failed.
  for (const id of tools.open.keys()) {
    if (!s.staleAsks.has(id)) await notify(client, s.id, { sessionUpdate: "tool_call_update", toolCallId: id, status: "failed" });
  }
}

// ---------------------------------------------------------------------------
// ACP wiring
// ---------------------------------------------------------------------------
function getSession(id: string): Session {
  const s = sessions.get(id);
  if (!s) throw acp.RequestError.invalidParams({ sessionId: id }, "unknown session; call session/new or session/load");
  return s;
}

const app = acp
  .agent({ name: "cma-acp-bridge" })
  .onRequest(acp.methods.agent.initialize, async () => {
    let title = AGENT_ID;
    try {
      const a = await cma.beta.agents.retrieve(AGENT_ID);
      title = `${a.name} (Managed Agent)`;
    } catch (e) {
      log("could not read agent:", (e as Error).message);
    }
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        sessionCapabilities: { list: {} },
      },
      authMethods: [],
      agentInfo: { name: "cma-acp-bridge", title, version: "0.1.0" },
    };
  })
  .onRequest(acp.methods.agent.authenticate, async () => ({}))
  .onRequest(acp.methods.agent.session.new, async ({ params }) => {
    if (params.mcpServers.length) log(`ignoring ${params.mcpServers.length} client MCP server(s): the agent runs remotely and cannot reach them`);
    const created = await cma.beta.sessions.create({
      agent: AGENT_ID,
      environment_id: ENVIRONMENT_ID,
      ...(VAULT_IDS.length ? { vault_ids: VAULT_IDS } : {}),
      metadata: { acp_cwd: params.cwd, created_by: "cma-acp-bridge" },
    });
    sessions.set(created.id, { id: created.id, cwd: params.cwd, staleAsks: new Set() });
    log("new session", created.id);
    return { sessionId: created.id };
  })
  .onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
    const remote = await cma.beta.sessions.retrieve(params.sessionId);
    if (remote.status === "terminated") throw acp.RequestError.invalidParams({ sessionId: params.sessionId }, "session is terminated");
    const s: Session = { id: remote.id, cwd: params.cwd, staleAsks: new Set() };
    sessions.set(s.id, s);
    await replayHistory(client, s);
    return {};
  })
  .onRequest(acp.methods.agent.session.list, async ({ params }) => {
    const out: acp.SessionInfo[] = [];
    for await (const ss of cma.beta.sessions.list({ agent_id: AGENT_ID, order: "desc" })) {
      const cwd = ss.metadata?.acp_cwd ?? "/";
      if (params.cwd && cwd !== params.cwd) continue;
      if (ss.status === "terminated") continue;
      out.push({ sessionId: ss.id, cwd, title: ss.title ?? null, updatedAt: ss.updated_at });
      if (out.length >= 100) break;
    }
    return { sessions: out };
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    const s = getSession(params.sessionId);
    if (s.turn) throw acp.RequestError.invalidRequest(undefined, "a prompt is already running in this session");
    return { stopReason: await runTurn(client, s, params.prompt) };
  })
  .onNotification(acp.methods.agent.session.cancel, async ({ params }) => {
    const s = sessions.get(params.sessionId);
    const t = s?.turn;
    if (!s || !t) return;
    t.cancelled = true;
    // While a permission request is open the session only accepts the
    // confirmation; askPermission() sends the interrupt right after it.
    if (t.pendingPermissions === 0) await sendInterrupt(s);
  });

const conn = app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
log(`ready: agent=${AGENT_ID} environment=${ENVIRONMENT_ID}`);
await conn.closed;
