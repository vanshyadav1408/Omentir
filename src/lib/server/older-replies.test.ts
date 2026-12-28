import { beforeEach, expect, test } from "bun:test";
import { HOUR, iso, loadScheduler, seed, startWorld, workspace } from "./test-scheduler";
import type { Conversation, ReplyIntent } from "./types";

await loadScheduler();
const data = await import("./data");
const { listConversationResources } = await import("./agent-api-operations");
const { withOlderReplies } = await import("@/lib/conversation-category");

function conversation(id: string, hoursAgo: number, replyIntent?: ReplyIntent, workspaceId = "w") {
  const at = iso(-hoursAgo * HOUR);
  seed("conversations", `${workspaceId}-${id}`, {
    id: `${workspaceId}-${id}`, workspaceId, leadId: id, userId: workspaceId, status: "open", createdAt: at, updatedAt: at,
    messages: [{ id: `m-${id}`, direction: replyIntent ? "inbound" : "outbound", senderName: id, body: "Hi", createdAt: at }],
    ...(replyIntent ? { replyIntent, replyIntentAt: at } : {}),
  } satisfies Conversation);
}

beforeEach(() => {
  startWorld();
  workspace("w");
});

test("a busy week of cold messages does not push replies out of Messages", async () => {
  const intents: ReplyIntent[] = ["hot", "meeting_booked", "warm", "question", "neutral", "not_now", "negative", "ooo"];
  intents.forEach((intent, index) => conversation(`answered-${intent}`, 1000 + index, intent));
  for (let index = 0; index < 120; index += 1) conversation(`cold-${index}`, index);
  conversation("elsewhere", 5000, "hot", "another");

  const recent = await data.listConversations("w");
  expect(recent.filter((item) => item.replyIntent)).toEqual([]);
  const answered = await data.listAnsweredConversations("w");
  expect(answered.map((item) => item.leadId)).toEqual(intents.map((intent) => `answered-${intent}`));
  expect(withOlderReplies(recent, answered)).toHaveLength(108);
});

test("an assistant asked for interested leads finds one from before the last 500 sends", async () => {
  conversation("ada", 9000, "warm");
  for (let index = 0; index < 505; index += 1) conversation(`cold-${index}`, index);
  const found = await listConversationResources({ workspace: await data.getWorkspace("w") } as never, { filter: "interested" });
  expect(found.conversations.map((item) => item.leadId)).toEqual(["ada"]);
});

test("the recent copy of a conversation wins, since only that one is kept up to date", () => {
  const recent = [{ id: "a", replyIntent: "warm" }];
  expect(withOlderReplies(recent, [{ id: "a", replyIntent: "hot" }, { id: "b", replyIntent: "hot" }])).toEqual([
    { id: "a", replyIntent: "warm" },
    { id: "b", replyIntent: "hot" },
  ]);
});
