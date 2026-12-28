import { beforeEach, expect, spyOn, test } from "bun:test";
import {
  account, advance, campaign, iso, lead, leadWrites, linkedin, loadScheduler, memberId, MINUTE, ownAccountId, refused, seed,
  startWorld, timedOut, workspace,
} from "./test-scheduler";

// LinkedIn can take a message and never confirm it. An assistant that only
// hears "error" tries again, and the lead reads the same message twice.
await loadScheduler();
const { replyToLeadResource } = await import("./agent-api-operations");
const { replyToChatResource } = await import("./agent-api-actions");
const data = await import("./data");
const TEXT = "Friday at 3 works for me.";

beforeEach(() => {
  startWorld();
  workspace("w");
  account("sender", "w");
  campaign("c", "w");
  lead("ada", "c", {}, { providerProfileId: memberId("ada") });
  leadWrites("ada", "Can we talk this week?");
  advance(MINUTE);
  seed("conversations", "w-ada", {
    id: "w-ada", workspaceId: "w", leadId: "ada", userId: "w", status: "open", createdAt: iso(), updatedAt: iso(),
    messages: [{ id: "in-1", direction: "inbound", senderName: "ada", body: "Can we talk this week?", createdAt: iso() }],
  });
  spyOn(console, "error").mockImplementation(() => undefined);
});

const context = async () => ({ workspace: await data.getWorkspace("w") }) as never;
const ways = {
  "to a lead": async () => replyToLeadResource(await context(), { leadId: "ada", message: TEXT }),
  "in a chat": async () =>
    replyToChatResource(await context(), { chatId: `${ownAccountId("sender")}~c~${memberId("ada")}`, message: TEXT }),
};

for (const [way, reply] of Object.entries(ways)) {
  test(`an assistant cannot retry a reply ${way} while its history is unavailable`, async () => {
    await reply();
    advance(10 * MINUTE);
    linkedin.before = (call) => {
      if (call.operation === "history") throw timedOut();
    };
    await expect(reply()).rejects.toThrow("Could not check the chat");
    expect(linkedin.messages).toHaveLength(1);
  });

  test(`an unconfirmed reply ${way} says that it may be out, and a retry does not send it twice`, async () => {
    linkedin.after = (call) => {
      if (call.operation === "message") throw timedOut();
    };
    await expect(reply()).rejects.toThrow("may already have been sent");
    linkedin.after = undefined;
    advance(10 * MINUTE);
    await expect(reply()).rejects.toThrow("already the last one in the chat");
    expect(linkedin.messages).toHaveLength(1);
  });

  test(`a refused reply ${way} says that nothing was sent, and can be tried again`, async () => {
    linkedin.before = (call) => {
      if (call.operation === "message") throw refused(429);
    };
    await expect(reply()).rejects.toThrow("was not sent");
    linkedin.before = undefined;
    advance(10 * MINUTE);
    await reply();
    expect(linkedin.messages).toHaveLength(1);
  });

  test(`the same words ${way} go out again once the lead has answered`, async () => {
    await reply();
    advance(10 * MINUTE);
    leadWrites("ada", "Sorry, which day?");
    advance(MINUTE);
    await reply();
    expect(linkedin.messages).toHaveLength(2);
  });
}
