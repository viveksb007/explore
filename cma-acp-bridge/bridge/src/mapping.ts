// Pure translation helpers between Claude Managed Agents (CMA) events and ACP
// (Agent Client Protocol) shapes. No I/O here, so it is easy to read and test.

import type * as acp from "@agentclientprotocol/sdk";
import type { BetaManagedAgentsUserMessageEventParams } from "@anthropic-ai/sdk/resources/beta/sessions/events";

type CmaUserContent = BetaManagedAgentsUserMessageEventParams["content"];

/** ACP prompt blocks -> CMA user.message content blocks. */
export function promptToCmaContent(prompt: acp.ContentBlock[]): CmaUserContent {
  const out: CmaUserContent = [];
  for (const block of prompt) {
    switch (block.type) {
      case "text":
        out.push({ type: "text", text: block.text });
        break;
      case "image":
        out.push({ type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } });
        break;
      case "resource": {
        // Embedded context (e.g. an @-mentioned file). The agent's container
        // can't see the client's disk, so inline the text.
        const r = block.resource;
        if ("text" in r) out.push({ type: "text", text: `<file uri="${r.uri}">\n${r.text}\n</file>` });
        else out.push({ type: "text", text: `[binary resource omitted: ${r.uri}]` });
        break;
      }
      case "resource_link":
        out.push({ type: "text", text: `[link: ${block.name}] ${block.uri}` });
        break;
      default:
        break; // audio etc. are not advertised
    }
  }
  if (out.length === 0) out.push({ type: "text", text: "" });
  return out;
}

/** Built-in agent_toolset tool name -> ACP ToolKind (drives the client's icon). */
export function toolKind(name: string): acp.ToolKind {
  switch (name) {
    case "bash":
      return "execute";
    case "read":
      return "read";
    case "write":
    case "edit":
      return "edit";
    case "glob":
    case "grep":
      return "search";
    case "web_fetch":
    case "web_search":
      return "fetch";
    default:
      return "other";
  }
}

const TITLE_KEYS = ["command", "file_path", "path", "pattern", "query", "url"];

/** Short human title like `bash: ls -la` or `read: /workspace/a.py`. */
export function toolTitle(name: string, input: Record<string, unknown>, mcpServer?: string): string {
  const prefix = mcpServer ? `${mcpServer}/${name}` : name;
  for (const k of TITLE_KEYS) {
    const v = input[k];
    if (typeof v === "string" && v.length > 0) {
      const oneLine = v.replace(/\s+/g, " ").trim();
      return `${prefix}: ${oneLine.length > 120 ? oneLine.slice(0, 117) + "..." : oneLine}`;
    }
  }
  return prefix;
}

/** Text out of CMA tool-result content blocks (non-text blocks summarized). */
export function resultText(content: ReadonlyArray<{ type: string; text?: string }> | undefined, max = 8000): string {
  if (!content) return "";
  const parts = content.map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : `[${b.type}]`));
  const s = parts.join("\n");
  return s.length > max ? s.slice(0, max) + `\n… (${s.length - max} more chars)` : s;
}

export function textContent(text: string): acp.ToolCallContent {
  return { type: "content", content: { type: "text", text } };
}

/** How the server evaluated a tool call, as a one-line audit note. */
export function evaluationNote(ev: {
  evaluated_permission?: string;
  evaluation?: { type: string; evaluated_permission?: { type: string; reason_code?: string } };
}): string {
  const policy = ev.evaluation?.type ?? "unknown-policy";
  const reason = ev.evaluation?.evaluated_permission?.reason_code;
  return `${policy} → ${ev.evaluated_permission ?? "allow"}${reason ? ` (${reason})` : ""}`;
}
