// End-to-end: ACP client -> bridge subprocess -> fake Managed Agents server.
// Exercises all three permission policies plus cancel, reconnect and load.
//   node test/e2e.ts

import assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import { startFakeCma } from "./fake-cma.ts";
import { spawnBridge } from "./harness.ts";

const fake = await startFakeCma();
const env = { ANTHROPIC_BASE_URL: fake.url, ANTHROPIC_API_KEY: "test-key", CMA_AGENT_ID: "agent_fake", CMA_ENVIRONMENT_ID: "env_fake" };
const b = spawnBridge(env, { quiet: true });
const { agent } = b;

type Tool = { id: string; status?: string | null; title?: string };
function toolStates() {
  const m = new Map<string, Tool>();
  for (const u of b.updates) {
    if (u.sessionUpdate === "tool_call") m.set(u.toolCallId, { id: u.toolCallId, status: u.status, title: u.title });
    if (u.sessionUpdate === "tool_call_update") m.set(u.toolCallId, { ...m.get(u.toolCallId)!, status: u.status ?? m.get(u.toolCallId)?.status });
  }
  return [...m.values()];
}

let passed = 0;
async function test(name: string, f: () => Promise<void>) {
  b.reset();
  try {
    await f();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    console.log(`FAIL ${name}`);
    console.log(b.stderr.join(""));
    throw e;
  }
}

const init = await agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
assert.equal(init.agentCapabilities?.loadSession, true);
assert.match(String(init.agentInfo?.title), /Fake Agent/);
const { sessionId } = await agent.request(acp.methods.agent.session.new, { cwd: "/tmp/project", mcpServers: [] });
const prompt = (text: string) => agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });

await test("plain reply: previews + buffered message reconcile to exact text", async () => {
  const r = await prompt("hello there");
  assert.equal(r.stopReason, "end_turn");
  assert.equal(b.agentText(), "You said: hello there");
});

await test("always_allow: tool runs, no permission prompt", async () => {
  const r = await prompt("allow");
  assert.equal(r.stopReason, "end_turn");
  assert.equal(b.permissionRequests.length, 0);
  assert.deepEqual(toolStates().map((t) => t.status), ["completed"]);
  assert.equal(toolStates()[0].title, "bash: ls /workspace");
});

await test("always_ask + user allows: prompt shown, tool completes", async () => {
  b.setAnswer(() => "allow");
  const r = await prompt("ask");
  assert.equal(r.stopReason, "end_turn");
  assert.equal(b.permissionRequests.length, 1);
  assert.deepEqual(b.permissionRequests[0].options.map((o) => o.kind), ["allow_once", "reject_once"]);
  assert.deepEqual(toolStates().map((t) => t.status), ["completed"]);
});

await test("always_ask + user denies: tool fails, deny reason reaches agent", async () => {
  b.setAnswer(() => "deny");
  const r = await prompt("ask");
  assert.equal(r.stopReason, "end_turn");
  assert.deepEqual(toolStates().map((t) => t.status), ["failed"]);
  const s = fake.sessions.get(sessionId)!;
  const conf = s.history.filter((e) => e.type === "user.tool_confirmation").at(-1)!;
  assert.equal(conf.result, "deny");
  assert.equal(conf.deny_message, "The user denied this tool call.");
});

await test("auto: allow runs silently, deny is reported (no prompt), ask prompts", async () => {
  b.setAnswer(() => "allow");
  const r = await prompt("auto");
  assert.equal(r.stopReason, "end_turn");
  assert.equal(b.permissionRequests.length, 1, "only the indeterminate call asks");
  assert.equal(b.permissionRequests[0].toolCall.title, "write: /workspace/notes.md");
  assert.deepEqual(toolStates().map((t) => t.status), ["completed", "failed", "completed"]);
});

await test("dropped SSE stream: reconnect + history replay, no duplicate text", async () => {
  const r = await prompt("drop");
  assert.equal(r.stopReason, "end_turn");
  assert.equal(b.agentText(), "Starting a long job before the network blips.Finished after the reconnect.");
  assert.deepEqual(toolStates().map((t) => t.status), ["completed"]);
  assert.match(b.stderr.join(""), /reconnecting|stream error/, "the reconnect path actually ran");
});

await test("cancel mid-turn -> user.interrupt -> stopReason cancelled", async () => {
  const p = prompt("slow");
  await new Promise((r) => setTimeout(r, 150));
  await agent.notify(acp.methods.agent.session.cancel, { sessionId });
  const r = await p;
  assert.equal(r.stopReason, "cancelled");
  assert.ok(fake.sessions.get(sessionId)!.history.some((e) => e.type === "user.interrupt"));
});

await test("cancel while a permission prompt is open: deny, then interrupt", async () => {
  let resolvePerm!: (a: "cancelled") => void;
  b.setAnswer(() => new Promise((r) => (resolvePerm = r)));
  const p = prompt("ask");
  while (b.permissionRequests.length === 0) await new Promise((r) => setTimeout(r, 10));
  await agent.notify(acp.methods.agent.session.cancel, { sessionId });
  resolvePerm("cancelled"); // what a client does with open prompts on cancel
  const r = await p;
  assert.equal(r.stopReason, "cancelled");
  const hist = fake.sessions.get(sessionId)!.history;
  const conf = hist.filter((e) => e.type === "user.tool_confirmation").at(-1)!;
  assert.equal(conf.result, "deny");
  assert.equal(conf.deny_message, "The user cancelled the turn.");
});

await test("session/list + session/load replay history in a fresh bridge", async () => {
  const b2 = spawnBridge(env, { quiet: true });
  await b2.agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
  const list = await b2.agent.request(acp.methods.agent.session.list, { cwd: "/tmp/project" });
  assert.ok(list.sessions.some((x) => x.sessionId === sessionId));
  await b2.agent.request(acp.methods.agent.session.load, { sessionId, cwd: "/tmp/project", mcpServers: [] });
  const users = b2.updates.filter((u) => u.sessionUpdate === "user_message_chunk").length;
  assert.equal(users, 8, "every prior prompt replayed");
  assert.ok(b2.agentText().includes("Auto policy run complete."));
  const r = await b2.agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "still there?" }] });
  assert.equal(r.stopReason, "end_turn");
  b2.close();
});

console.log(`\n${passed} passed`);
b.close();
fake.close();
