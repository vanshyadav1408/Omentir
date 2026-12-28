import { beforeEach, expect, mock, test } from "bun:test";
import {
  account, campaign, iso, lead, leadWrites, linkedin, loadScheduler, memberId, ownAccountId,
  seed, startWorld, workspace,
} from "./test-scheduler";

await loadScheduler();
const data = await import("./data");
const { resolveSenderAccountIds } = await import("./workspace-actions");
const { sendReplyToLead } = await import("./agent-api-operations");
const { executeScheduledActionNow } = await import("./automation");
const { saveScheduledMessageEdit } = await import("./scheduled-actions");
mock.module("./auth", () => ({ auth: async () => ({ userId: "teammate" }) }));
mock.module("./active-workspace", () => ({ resolveActiveWorkspace: () => data.getWorkspace("client") }));
const { GET: messages } = await import("@/app/api/agent/v1/linkedin-chat-messages/route");
const { GET: attachment } = await import("@/app/api/agent/v1/linkedin-chat-attachment/route");

beforeEach(() => {
  startWorld();
  workspace("owner");
  workspace("client", { ownerId: "owner" });
  workspace("agency", { ownerId: "owner" });
  account("private", "agency");
  account("local", "client");
});

test("the owner shares connections across workspaces while an invite grants only this workspace", async () => {
  const client = await data.getWorkspace("client");
  expect((await data.listLinkedInAccounts(client, "teammate")).map((item) => item.id)).toEqual(["local"]);
  for (const viewer of ["owner", undefined]) {
    expect((await data.listLinkedInAccounts(client, viewer)).map((item) => item.id).sort()).toEqual(["local", "private"]);
  }
  expect(await data.getLinkedInAccountForWorkspace("client", "private", {
    viewerId: "teammate", fallbackToDefault: true,
  })).toBeNull();
  expect(await data.disconnectLinkedInAccount("client", "private", "teammate")).toBeNull();
  expect((await data.getLinkedInAccountForWorkspace("client", "private", { viewerId: "owner" }))?.id).toBe("private");
  await expect(data.saveLinkedInAccount("client", {
    accountId: ownAccountId("private"), status: "connected", displayName: "Another", connectedByUserId: "teammate",
  })).rejects.toThrow("another workspace");
  await expect(resolveSenderAccountIds("client", "local", ["private"], "teammate")).rejects.toThrow("not connected");
});

test("knowing another client's chat and account ids grants no messages or attachments", async () => {
  const id = ownAccountId("private");
  const chat = `${id}~c~${memberId("ada")}`;
  const request = new Request(`https://example.com/?accountId=${id}&chatId=${chat}&messageId=m&attachmentId=f`);
  expect((await messages(request)).status).toBe(404);
  expect((await attachment(request)).status).toBe(404);
  expect(linkedin.calls).toHaveLength(0);
  leadWrites("ada", "Thanks", "local");
  const localId = ownAccountId("local");
  const allowed = await messages(new Request(`https://example.com/?accountId=${localId}&chatId=${localId}~c~${memberId("ada")}`));
  expect(allowed.status).toBe(200);
  expect((await allowed.json()).messages[0].body).toBe("Thanks");
});

test("a teammate cannot send, schedule or rewrite a message on a sender from another workspace", async () => {
  campaign("c", "client", { linkedInAccountId: "private" });
  lead("ada", "c", {}, { providerProfileId: memberId("ada") });
  seed("conversations", "client-ada", {
    id: "client-ada", workspaceId: "client", leadId: "ada", campaignId: "c", userId: "client",
    status: "open", createdAt: iso(), updatedAt: iso(),
    messages: [{ id: "in", direction: "inbound", senderName: "Ada", body: "Hello", createdAt: iso() }],
  });
  await expect(sendReplyToLead(await data.getWorkspace("client"), "ada", "Hi", {
    manual: true, viewerId: "teammate",
  })).rejects.toThrow("No connected LinkedIn account");
  await expect(executeScheduledActionNow("client", "c-ada", "teammate")).rejects.toThrow("sender is unavailable");
  await expect(saveScheduledMessageEdit("client", "c-ada", "first", "Hi", "teammate")).rejects.toThrow("sender is unavailable");
  expect(linkedin.calls).toHaveLength(0);
});
