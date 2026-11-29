// A minimal ACP *client* that spawns the bridge as a subprocess — the same
// thing t3code does with a "Local ACP command". Used by the e2e and live tests.

import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import * as acp from "@agentclientprotocol/sdk";

const BRIDGE = fileURLToPath(new URL("../src/bridge.ts", import.meta.url));

export type PermissionAnswer = "allow" | "deny" | "cancelled";

export function spawnBridge(env: Record<string, string>, opts: { quiet?: boolean } = {}) {
  const child = spawn(process.execPath, [BRIDGE], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const stderr: string[] = [];
  child.stderr.on("data", (d) => {
    stderr.push(String(d));
    if (!opts.quiet) process.stderr.write(`  [bridge] ${d}`);
  });

  const updates: acp.SessionUpdate[] = [];
  const permissionRequests: acp.RequestPermissionRequest[] = [];
  let answer: (req: acp.RequestPermissionRequest) => PermissionAnswer | Promise<PermissionAnswer> = () => "deny";
  let onUpdate: (u: acp.SessionUpdate) => void = () => {};

  const app = acp
    .client({ name: "harness" })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      updates.push(params.update);
      onUpdate(params.update);
    })
    .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
      permissionRequests.push(params);
      const a = await answer(params);
      return a === "cancelled" ? { outcome: { outcome: "cancelled" } } : { outcome: { outcome: "selected", optionId: a } };
    });

  const conn = app.connect(acp.ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));

  return {
    agent: conn.agent,
    updates,
    permissionRequests,
    stderr,
    setAnswer(f: typeof answer) {
      answer = f;
    },
    setOnUpdate(f: typeof onUpdate) {
      onUpdate = f;
    },
    agentText() {
      return updates
        .filter((u): u is Extract<acp.SessionUpdate, { sessionUpdate: "agent_message_chunk" }> => u.sessionUpdate === "agent_message_chunk")
        .map((u) => (u.content.type === "text" ? u.content.text : ""))
        .join("");
    },
    reset() {
      updates.length = 0;
      permissionRequests.length = 0;
    },
    close() {
      conn.close();
      child.kill();
    },
  };
}
