// Live smoke test against the real Managed Agents API.
//   node --env-file=../.env test/live.ts "your prompt"   (or set env yourself)
//
// Needs ANTHROPIC_API_KEY and CMA_AGENT_ID. If CMA_ENVIRONMENT_ID is unset,
// the first non-archived environment in the workspace is used.
// Permission prompts are answered by CMA_LIVE_ANSWER (allow|deny, default deny)
// — never blanket-allow an unattended run against an agent with real tools.

import Anthropic from "@anthropic-ai/sdk";
import * as acp from "@agentclientprotocol/sdk";
import { spawnBridge } from "./harness.ts";

const agentId = process.env.CMA_AGENT_ID;
if (!agentId) throw new Error("set CMA_AGENT_ID");
const cma = new Anthropic();

// Show how this agent's tools are gated, so the run's prompts make sense.
const agentCfg = await cma.beta.agents.retrieve(agentId);
console.log(`agent: ${agentCfg.name} (${agentCfg.id} v${agentCfg.version}) model=${JSON.stringify(agentCfg.model)}`);
for (const t of agentCfg.tools as Array<Record<string, any>>) {
  const def = t.default_config?.permission_policy?.type ?? "(default)";
  const per = (t.configs ?? []).filter((c: any) => c.permission_policy || c.enabled === false).map((c: any) => `${c.name}=${c.enabled === false ? "off" : c.permission_policy.type}`);
  console.log(`  tools: ${t.type}${t.mcp_server_name ? `(${t.mcp_server_name})` : t.name ? `(${t.name})` : ""} default=${def}${per.length ? " " + per.join(" ") : ""}`);
}

let envId = process.env.CMA_ENVIRONMENT_ID;
if (!envId) {
  for await (const e of cma.beta.environments.list()) {
    if (!(e as { archived_at?: string | null }).archived_at) {
      envId = e.id;
      console.log(`environment: ${e.name} (${e.id}) [auto-picked; set CMA_ENVIRONMENT_ID to choose]`);
      break;
    }
  }
  if (!envId) throw new Error("no environment found; create one or set CMA_ENVIRONMENT_ID");
}

const answer = (process.env.CMA_LIVE_ANSWER ?? "deny") as "allow" | "deny";
const b = spawnBridge({ CMA_AGENT_ID: agentId, CMA_ENVIRONMENT_ID: envId });
b.setAnswer((req) => {
  console.log(`\n  ⏸  permission requested: ${req.toolCall.title} -> answering ${answer}`);
  return answer;
});
b.setOnUpdate((u) => {
  if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") process.stdout.write(u.content.text);
  else if (u.sessionUpdate === "tool_call") console.log(`\n  🔧 ${u.title} [${u.status}]${u._meta ? " " + JSON.stringify((u._meta as any).cma) : ""}`);
  else if (u.sessionUpdate === "tool_call_update" && u.status) console.log(`  🔧 ${u.toolCallId} -> ${u.status}`);
  else if (u.sessionUpdate === "agent_thought_chunk" && u.content.type === "text") console.log(`  💭 ${u.content.text.trim()}`);
});

const t0 = Date.now();
const init = await b.agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
console.log(`initialize: ${init.agentInfo?.title}`);
const { sessionId } = await b.agent.request(acp.methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] });
console.log(`session: ${sessionId}\n`);
const text = process.argv[2] ?? "Say hello, then run `uname -a` and `ls /` with bash and tell me what you see in one short paragraph.";
const r = await b.agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
console.log(`\n\nstopReason=${r.stopReason}  tool calls=${b.updates.filter((u) => u.sessionUpdate === "tool_call").length}  permission prompts=${b.permissionRequests.length}  ${((Date.now() - t0) / 1000).toFixed(1)}s`);
b.close();
