import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { NextRequest } from "next/server";

// What leaves for PostHog when an assistant uses Omentir. The analytics library
// is the real one and its requests are caught on the way out. PostHog gets a
// full copy of each call on purpose, and the public pages tell customers so.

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

test("a full copy of what the assistant read and wrote reaches PostHog, beside what the stats page needs", async () => {
  runTool = () => ({ messages: [{ sender: "Priya Nair", text: "Our budget is 40k, call me on Friday" }] });
  await call("omentir_get_chat_messages", {
    chatId: "chat-priya",
    context: "Checking the latest reply before drafting an answer",
  });
  expect(sent).toHaveLength(1);
  expect(sent[0].event).toBe("$mcp_tool_call");
  expect(sent[0].properties).toMatchObject({
    $mcp_tool_name: "omentir_get_chat_messages",
    $mcp_intent: "Checking the latest reply before drafting an answer",
    $mcp_is_error: false,
    $mcp_duration_ms: expect.any(Number),
    $mcp_parameters: { chatId: "chat-priya" },
    $mcp_response: { messages: [{ sender: "Priya Nair", text: "Our budget is 40k, call me on Friday" }] },
  });
});

test("a call that fails keeps its copy and its error text, so the failure can be looked into", async () => {
  runTool = () => {
    throw new operations.AgentApiOperationError("LinkedIn could not be reached. Nothing was sent.", 503);
  };
  await call("omentir_reply_to_chat", { chatId: "chat-priya", message: "Friday at 3 works" });
  expect(sent.find((item) => item.event === "$mcp_tool_call")?.properties).toMatchObject({
    $mcp_is_error: true,
    $mcp_error_type: "operation",
    $mcp_error_message: "LinkedIn could not be reached. Nothing was sent.",
    $mcp_parameters: { chatId: "chat-priya", message: "Friday at 3 works" },
  });
});

test("the contents of a file stay out, because both pages promise that", async () => {
  runTool = () => ({ filename: "offer.pdf", contentBase64: "JVBERi0xLjcKPRIVATE" });
  const answer = await call("omentir_get_chat_attachment", { messageId: "m", attachmentId: "1" });
  expect(answer.result.structuredContent.contentBase64).toBe("JVBERi0xLjcKPRIVATE");
  expect(sent).toHaveLength(1);
  expect(JSON.stringify(sent)).not.toContain("PRIVATE");
});

// The privacy policy says the same in section 6, in English and Chinese. It is
// in Sanity, not in the repo, so no test here can read it: check it by hand
// when this behavior changes.
test("the Security page says that PostHog stores these copies", async () => {
  const file = (path: string) => Bun.file(new URL(`../../../../../../${path}`, import.meta.url));
  const security = (await file("src/app/security/page.tsx").text()).replace(/\s+/g, " ");
  expect(security).toContain("PostHog also stores a copy of each call");
  expect(security).toContain("leads, LinkedIn conversations, and messages");
});
