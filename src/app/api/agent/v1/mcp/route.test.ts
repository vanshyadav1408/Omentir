import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { NextRequest } from "next/server";

// What leaves for PostHog when an assistant uses Omentir. The analytics library
// is the real one and its requests are caught on the way out, so a new field
// the library starts sending is checked too. The Security page says what
// PostHog receives, and customers' chats, leads and messages are not on it.

mock.module("server-only", () => ({}));
process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
mock.module("@/lib/server/agent-api", () => ({
  requireAgentApiContext: async () => ({
    ok: true,
    context: { workspace: { id: "ws", ownerId: "owner", name: "Acme" }, tokenId: "key-1" },
  }),
  readAgentApiJsonBody: async (request: NextRequest) => ({ ok: true, body: await request.json() }),
}));
let runTool: () => unknown;
const operations = await import("@/lib/server/agent-api-operations");
mock.module("@/lib/server/agent-api-operations", () => ({
  ...operations,
  callAgentTool: async () => runTool(),
}));

type SentEvent = { event: string; properties: Record<string, unknown> };
let sent: SentEvent[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
  const bytes = new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer());
  const text = new TextDecoder().decode(bytes[0] === 0x1f ? Bun.gunzipSync(bytes) : bytes);
  sent.push(...(JSON.parse(text).batch as SentEvent[]));
  return Response.json({ status: 1 });
}) as unknown as typeof fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
  mock.restore();
});

const { POST } = await import("./route");
const { flushPostHogMcp } = await import("@/lib/posthog-mcp");

beforeEach(() => {
  sent = [];
});

async function call(name: string, args: Record<string, unknown>) {
  const response = await POST(
    new NextRequest("https://example.com/api/agent/v1/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  await flushPostHogMcp();
  return response.json();
}

test("a chat an assistant reads reaches the assistant and leaves no copy in PostHog", async () => {
  runTool = () => ({ messages: [{ sender: "Priya Nair", text: "Our budget is 40k, call me on Friday" }] });
  const answer = await call("omentir_get_chat_messages", {
    chatId: "chat-priya",
    context: "Checking the latest reply before drafting an answer",
  });
  expect(answer.result.structuredContent.messages[0].text).toBe("Our budget is 40k, call me on Friday");

  const wire = JSON.stringify(sent);
  expect(wire).not.toContain("40k");
  expect(wire).not.toContain("Priya");
  expect(wire).not.toContain("chat-priya");

  // The MCP view on stats.omentir.com is built from these.
  expect(sent).toHaveLength(1);
  expect(sent[0].event).toBe("$mcp_tool_call");
  expect(sent[0].properties).toMatchObject({
    $mcp_tool_name: "omentir_get_chat_messages",
    $mcp_intent: "Checking the latest reply before drafting an answer",
    $mcp_is_error: false,
    $mcp_duration_ms: expect.any(Number),
  });
});

test("a reply that fails to send is not copied either, and the failure still shows on the stats page", async () => {
  runTool = () => {
    throw new operations.AgentApiOperationError("LinkedIn could not be reached. Nothing was sent.", 503);
  };
  await call("omentir_reply_to_chat", { chatId: "chat-priya", message: "Friday at 3 works, Priya" });

  const wire = JSON.stringify(sent);
  expect(wire).not.toContain("Friday at 3");
  expect(wire).not.toContain("chat-priya");
  expect(sent.find((item) => item.event === "$mcp_tool_call")?.properties).toMatchObject({
    $mcp_tool_name: "omentir_reply_to_chat",
    $mcp_is_error: true,
    $mcp_error_type: "operation",
    $mcp_error_message: "LinkedIn could not be reached. Nothing was sent.",
  });
});

test("an error that names a teammate or a chat file reaches PostHog without the name", async () => {
  runTool = () => {
    throw new operations.AgentApiOperationError("sam@acme.test is already in this workspace.", 400);
  };
  const answer = await call("omentir_invite_teammate", { email: "sam@acme.test" });
  // The assistant still gets the full text, or it could not tell the user what went wrong.
  expect(JSON.stringify(answer)).toContain("sam@acme.test is already in this workspace.");

  runTool = () => {
    throw new operations.AgentApiOperationError('Attachment "Priya contract.pdf" is empty.', 400);
  };
  await call("omentir_reply_to_chat", {});

  const wire = JSON.stringify(sent);
  expect(wire).not.toContain("sam@acme.test");
  expect(wire).not.toContain("Priya contract");
  const texts = sent.filter((item) => item.event === "$mcp_tool_call").map((item) => item.properties.$mcp_error_message);
  expect(texts).toEqual(["[hidden] is already in this workspace.", "Attachment [hidden] is empty."]);
});

test("a request for a missing tool keeps the assistant's sentence and drops the rest", async () => {
  await call("get_more_tools", {
    context: "Needs a tool that sends voice notes to https://www.linkedin.com/in/priya-nair",
    lead: "Priya Nair",
  });
  expect(JSON.stringify(sent).toLowerCase()).not.toContain("priya");
  expect(sent[0].event).toBe("$mcp_missing_capability");
  expect(sent[0].properties.$mcp_intent).toBe("Needs a tool that sends voice notes to [hidden]");
});
