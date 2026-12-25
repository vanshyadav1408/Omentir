import { afterAll, expect, mock, test } from "bun:test";
import type { Campaign, Lead, LinkedInAccount } from "./types";

mock.module("server-only", () => ({}));

// Stands in for the real profile read: once lead discovery has spent the
// account's daily profile views it answers null, unless the caller says the
// read must not count against that budget.
const discoverySpentTodaysViews = true;
const retrieveLinkedInProfile = mock(async (input: { ignoreViewBudget?: boolean }) =>
  discoverySpentTodaysViews && !input.ignoreViewBudget
    ? null
    : { name: "Ana Ruiz", title: "Head of Operations", company: "Acme" },
);
const updateLead = mock<(...args: unknown[]) => Promise<void>>(async () => undefined);
const postedAt = new Date(Date.now() - 3 * 86_400_000).toISOString();

mock.module("./data", () => ({
  claimLeadOutcomeNotification: async () => false,
  claimOwnerRequestNotification: async () => false,
  claimReplyNotification: async () => false,
  createConversationMessage: async () => true,
  findLeadForWorkspace: async () => null,
  getConversation: async () => null,
  getLeadsByIds: async () => [],
  getLinkedInAccountForWorkspace: async () => null,
  getProductProfile: async () => ({}),
  getWorkspace: async () => ({ id: "workspace", billing: {} }),
  listCampaignEnrollmentsWithStatus: async () => [],
  listCampaigns: async () => [],
  listLeadEnrollments: async () => [],
  listWorkspaceIdsSharingLinkedIn: async () => ["workspace"],
  logAutomationRun: async () => undefined,
  planActionSlots: async () => [],
  releaseLeadOutcomeNotification: async () => undefined,
  releaseOwnerRequestNotification: async () => undefined,
  releaseReplyNotification: async () => undefined,
  setConversationReplyIntent: async () => undefined,
  updateEnrollment: async () => undefined,
  updateLead,
}));
const draftCampaignMessage = mock<(input: unknown) => Promise<string>>(async () => "Would Friday work?");
mock.module("./ai", () => ({ classifyReplyIntent: async () => ({}), draftCampaignMessage }));
mock.module("./email", () => ({
  emailWasSkipped: () => false,
  sendInterestedLeadNotification: async () => ({}),
  sendOwnerRequestNotification: async () => ({}),
  sendReplyNotification: async () => ({}),
}));
mock.module("./linkedin", () => ({
  getLinkedInPostCreatedAtRaw: () => postedAt,
  retrieveLinkedInCompanyEvidence: async () => ({ text: "LinkedIn industry: Hotels" }),
  getLinkedInPostText: () => "Our new property opened.",
  isFirstDegreeConnection: async () => null,
  listLinkedInPostsForProfile: async () => [{}],
  retrieveLinkedInProfile,
}));
mock.module("./lead-avatar-cache", () => ({ leadAvatarBytes: async () => null }));
mock.module("@/lib/posthog-server", () => ({ capturePostHogEvent: () => undefined }));

const { draftUpcomingMessagePreview, refreshLeadProfileForDrafting } = await import("./inbound");

afterAll(() => {
  mock.restore();
});

const account = { id: "account", accountId: "own_member" } as LinkedInAccount;
// Found by discovery with no stored profile context, like most new leads.
const lead = {
  id: "lead",
  workspaceId: "workspace",
  name: "Ana",
  linkedInUrl: "https://www.linkedin.com/in/ana",
} as Lead;

// Discovery spends the day's 75 profile views in its first hours. Read under
// that budget, the first message to everyone who accepted later that day
// failed with "profile context is not available yet", and did so again every
// day after: 131 accepted leads were left without a first message.
test("an accepted lead still gets their profile read for the first message after discovery spent the day's profile views", async () => {
  const refreshed = await refreshLeadProfileForDrafting(lead, account);
  expect(refreshed.title).toBe("Head of Operations");
  expect(updateLead).toHaveBeenCalledTimes(1);
});

// These posts are read for the message anyway. How recently someone posted is
// the strongest sign that they answer, and it used to be thrown away here.
test("the date of a lead's last post is kept when their posts are read", async () => {
  const activity = { linkedinActivityAt: postedAt, linkedinActivitySource: "post" };
  updateLead.mockClear();
  expect(await refreshLeadProfileForDrafting(lead, account)).toMatchObject(activity);
  expect(updateLead.mock.calls[0][2]).toMatchObject(activity);
  expect(await refreshLeadProfileForDrafting(lead, account, "note")).toMatchObject(activity);
  // A comment they left yesterday is newer than their own last post.
  const commented = { linkedinActivityAt: new Date(Date.now() - 86_400_000).toISOString(), linkedinActivitySource: "comment" as const };
  expect(await refreshLeadProfileForDrafting({ ...lead, ...commented }, account)).toMatchObject(commented);
});

test("invite notes can use posts and company details without bypassing the profile view limit", async () => {
  const refreshed = await refreshLeadProfileForDrafting({ ...lead, company: "Acme" }, account, "note");
  expect(retrieveLinkedInProfile).toHaveBeenLastCalledWith(expect.objectContaining({ ignoreViewBudget: false }));
  expect(refreshed.profileContext?.recentPosts).toEqual([`${postedAt.slice(0, 10)} | Our new property opened.`]);
  expect(refreshed.profileContext?.experience).toContain("LinkedIn industry: Hotels");
});

test("Backfeed reaches the draft the owner can review, while per-lead edits still bypass the writer", async () => {
  const campaign = {
    workspaceId: lead.workspaceId, draftRevision: "rev", writingInstructions: "Stay brief.",
    steps: [
      { id: "m1", type: "message", messageTemplate: "" },
      { id: "m2", type: "message", messageTemplate: "", writingRules: { requireClosingQuestion: true } },
    ],
  } as Campaign;
  const styles = { message: 2, short: true, question: false };
  const input = { campaign, lead, account, fromStepIndex: 1, enrollmentId: "row", styles };
  // The style stays with the draft: the answer to it can come weeks later.
  expect(await draftUpcomingMessagePreview(input)).toMatchObject({
    stepIndex: 1, body: "Would Friday work?", draftRevision: "rev", rulesReviewed: true, styles,
  });
  expect(draftCampaignMessage).toHaveBeenCalledWith(expect.objectContaining({
    styles, writingInstructions: "Stay brief.", writingRules: { requireClosingQuestion: true },
  }));
  expect(await draftUpcomingMessagePreview({ ...input, messageEdits: { m2: "Owner edit" } })).toBeUndefined();
  expect(draftCampaignMessage).toHaveBeenCalledTimes(1);
});
