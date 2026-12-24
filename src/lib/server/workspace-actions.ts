import "server-only";

import { after } from "next/server";
import { buildLinkedInLeadCsv, parseLinkedInLeadCsv } from "@/lib/linkedin-csv";
import { isLocalMode } from "@/lib/runtime-mode";
import { shouldSyncCampaignBookingLink } from "@/lib/scheduling-link";
import { workspaceDisplayName } from "@/lib/workspace-ownership";
import { teammatesNeedOwnPlan } from "@/lib/workspace-team";
import {
  createOwnedWorkspace,
  deleteOwnedWorkspace,
  disconnectLinkedInAccount,
  findLeadForWorkspace,
  findOwnedWorkspace,
  getConversation,
  getLinkedInAccount,
  getLinkedInAccountForWorkspace,
  listCampaigns,
  listLinkedInAccounts,
  updateCampaign,
  updateWorkspaceIdentity,
  updateWorkspaceOwnerImage,
  upsertProductProfile,
} from "./data";
import { emailWasSkipped, sendWorkspaceInviteEmail } from "./email";
import { findLinkedInChatWithAttendee, searchLinkedInProfilesByUrl } from "./linkedin";
import { deleteOwnerLinkedInData, forgetLinkedInSession } from "./linkedin-accounts";
import { parseLinkedInSearchUrl } from "./linkedin-own/web-search";
import { isAnonymousLinkedInProfile } from "./outreach-rules";
import { getAppBaseUrl } from "./runtime-config";
import type { Workspace } from "./types";
import { resolveWebsiteFavicon } from "./website-favicon";
import {
  createWorkspaceInvite,
  disconnectLinkedInConnectedBy,
  listWorkspaceTeam,
  removeWorkspaceMember,
} from "./workspace-team";

// Work that the app's server actions and the agent API both do. It lives here
// once so a tool call and a click cannot drift apart. Callers check who is
// asking and handle page refreshes, cookies and redirects themselves.

function hostnameFromWebsite(websiteUrl: string) {
  try {
    const withProtocol = /^https?:\/\//i.test(websiteUrl) ? websiteUrl : `https://${websiteUrl}`;
    return new URL(withProtocol).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function refreshWorkspaceIdentity(
  workspaceId: string,
  profile: { websiteUrl?: string; companyName?: string },
) {
  after(async () => {
    try {
      const websiteUrl = profile.websiteUrl?.trim();
      const faviconUrl = websiteUrl ? await resolveWebsiteFavicon(websiteUrl) : null;
      await updateWorkspaceIdentity(workspaceId, {
        name: profile.companyName,
        faviconUrl: faviconUrl || undefined,
      });
    } catch (error) {
      console.error("Failed to refresh workspace favicon", error);
    }
  });
}

// Copy the new workspace booking URL onto until-booked campaigns that have no link
// yet, or that still have the previous workspace URL. Per-agent overrides stay.
export async function syncCampaignBookingLinks(
  workspaceId: string,
  previousWorkspaceLink: string | undefined,
  schedulingLink: string,
) {
  if (!schedulingLink) return;
  try {
    const campaigns = await listCampaigns(workspaceId);
    await Promise.all(
      campaigns
        .filter((campaign) =>
          shouldSyncCampaignBookingLink({
            replyHandling: campaign.replyHandling,
            campaignBookingLink: campaign.bookingLink,
            previousWorkspaceLink,
            nextWorkspaceLink: schedulingLink,
          }),
        )
        .map((campaign) =>
          updateCampaign(workspaceId, campaign.id, { bookingLink: schedulingLink }),
        ),
    );
  } catch (error) {
    console.error("Failed to copy booking link onto until-booked campaigns", error);
  }
}

export async function createWorkspaceFromWebsite(
  ownerId: string,
  input: { websiteUrl: string; name?: string },
) {
  const websiteUrl = input.websiteUrl.trim();
  if (!websiteUrl) throw new Error("Enter the landing page URL for this workspace.");
  const name = input.name?.trim() || hostnameFromWebsite(websiteUrl) || "Workspace";
  const faviconUrl = await resolveWebsiteFavicon(websiteUrl);
  const workspace = await createOwnedWorkspace(ownerId, {
    name,
    faviconUrl: faviconUrl || undefined,
  });
  await upsertProductProfile(
    workspace.id,
    {
      websiteUrl,
      description: "",
      companyName: name,
      industry: "",
      companySize: "",
      painPointsText: "",
      pricingDetails: "",
      schedulingLink: "",
      keyFeatures: [],
      socialProof: [],
      linkedInCompanyPage: "",
      useCases: [],
      targetBuyers: [],
      buyerTitles: [],
      roleVocabulary: [],
      industries: [],
      companySizes: [],
      painPoints: [],
      keywords: [],
      preferredLocations: [],
    },
    null,
  );
  return workspace;
}

export async function deleteWorkspaceAndTeam(ownerId: string, workspaceId: string) {
  if (!(await findOwnedWorkspace(ownerId, workspaceId))) throw new Error("Workspace not found.");
  // Teammates go first, so LinkedIn they connected leaves with them instead
  // of moving to the owner's original workspace.
  for (const member of (await listWorkspaceTeam(workspaceId)).members) {
    await removeWorkspaceMember(workspaceId, member.userId);
  }
  await deleteOwnedWorkspace(ownerId, workspaceId);
}

export function workspaceInviteLink(inviteId: string) {
  return `${getAppBaseUrl()}/invite/${inviteId}`;
}

export async function inviteTeammate(input: {
  workspace: Workspace;
  inviter: { userId: string; name: string; emails: string[] };
  email: string;
}) {
  const invite = await createWorkspaceInvite({
    workspace: input.workspace,
    invitedByUserId: input.inviter.userId,
    email: input.email,
    inviterEmails: input.inviter.emails,
  });
  const link = workspaceInviteLink(invite.id);
  let emailed = false;
  try {
    const result = await sendWorkspaceInviteEmail({
      to: invite.email,
      inviterName: input.inviter.name,
      workspaceName: workspaceDisplayName(input.workspace),
      link,
      expiresAt: invite.expiresAt,
      needsOwnPlan: teammatesNeedOwnPlan(input.workspace.billing),
      idempotencyKey: `workspace-invite-${invite.id}-${invite.updatedAt}`,
    });
    emailed = !emailWasSkipped(result);
  } catch (error) {
    // The invite exists either way; the owner can still copy the link.
    console.error(
      "[team] invite email failed:",
      error instanceof Error ? error.message : error,
    );
  }
  return { id: invite.id, email: invite.email, link, emailed };
}

// Null when no such account is connected in this workspace.
export async function disconnectWorkspaceLinkedIn(workspaceId: string, linkedInAccountId?: string) {
  const account = await getLinkedInAccountForWorkspace(workspaceId, linkedInAccountId);
  if (!account) return null;
  // Delete the stored session first so a local "disconnected" record never
  // hides a still-live LinkedIn connection.
  await forgetLinkedInSession(account);
  await disconnectLinkedInAccount(workspaceId, account.id);
  return account;
}

// Removes a login's LinkedIn accounts and stored sessions: in its own
// workspaces, then LinkedIn it connected in teammates' workspaces. The Omentir
// login, workspaces, leads and messages stay.
export async function deleteLinkedInDataOf(userId: string) {
  const deleted = await deleteOwnerLinkedInData(userId);
  await disconnectLinkedInConnectedBy(userId);
  return deleted;
}

// Sender rotation: the main account plus any extra accounts picked to send
// with it. Every one must be connected in this workspace. Fewer than two means
// no rotation, stored as an empty list.
export async function resolveSenderAccountIds(
  workspaceId: string,
  primaryId: string | undefined,
  picked: string[],
) {
  const ids = [
    ...new Set([primaryId || "", ...picked].map((value) => value.trim()).filter(Boolean)),
  ];
  if (ids.length < 2) return [];
  for (const id of ids) {
    if (!(await getLinkedInAccountForWorkspace(workspaceId, id))) {
      throw new Error("One of the LinkedIn accounts picked to send from is not connected.");
    }
  }
  return ids;
}

// One search page holds 10 people and each page is a LinkedIn page load on
// the user's own account, so an import stops at 10 pages.
const SEARCH_IMPORT_LIMIT = 100;

// Runs a LinkedIn people search the user copied from their browser and returns
// the people as CSV text for the outreach import step. Nothing is saved here:
// the people are only imported when the agent launches, like an uploaded CSV.
export async function findLinkedInSearchLeads(workspaceId: string, rawUrl: string) {
  const url = rawUrl.trim();
  const parsed = parseLinkedInSearchUrl(url);
  if (parsed?.kind === "search" && !parsed.pageUrl) {
    // Sales Navigator runs on its own search API, which this client does not
    // call yet. Running its keywords as a normal search would import people
    // the user never filtered for.
    throw new Error(
      "Sales Navigator links are not supported yet. Run the same search on linkedin.com/search and paste that link.",
    );
  }
  if (!parsed || parsed.kind !== "search" || parsed.resultType !== "PEOPLE") {
    throw new Error(
      "Paste a LinkedIn people search link. It looks like linkedin.com/search/results/people/?keywords=...",
    );
  }
  const account = await getLinkedInAccount(workspaceId);
  if (!account) throw new Error("Connect a LinkedIn account in Settings first. The search runs on it.");
  const profiles = await searchLinkedInProfilesByUrl({
    accountId: account.accountId,
    url: parsed.pageUrl!,
    limit: SEARCH_IMPORT_LIMIT,
  });
  const leads = profiles
    .filter((profile) => profile.linkedInUrl && !isAnonymousLinkedInProfile(profile))
    .map((profile) => ({
      linkedInUrl: profile.linkedInUrl,
      name: profile.name,
      title: profile.title,
      company: profile.company,
      location: profile.location,
    }));
  if (!leads.length) {
    throw new Error(
      "That search returned nobody Omentir can contact. Check the link opens results on LinkedIn, or try a broader search.",
    );
  }
  const csv = buildLinkedInLeadCsv(leads);
  // Drops anything the CSV path would refuse, so the count shown is the count imported.
  return { csv, count: parseLinkedInLeadCsv(csv).leads.length, limit: SEARCH_IMPORT_LIMIT };
}

// The messages sent to a lead and their replies, oldest first.
export async function listLeadMessages(workspaceId: string, leadId: string) {
  const conversation = await getConversation(workspaceId, leadId);
  return [...(conversation?.messages || [])]
    .filter((message) => message.body.trim())
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map(({ id, direction, senderName, body, createdAt }) => ({ id, direction, senderName, body, createdAt }));
}

// A stored conversation older than the inbox page has no chat id on the client.
// Find the lead's live chat on one of the workspace's accounts so Messages
// shows LinkedIn's thread, not Omentir's partial copy of it.
export async function findLeadChat(workspaceId: string, leadId: string) {
  const lead = await findLeadForWorkspace({ workspaceId, leadId });
  const providerProfileId = lead?.providerProfileId?.trim();
  if (!providerProfileId) return null;
  for (const account of await listLinkedInAccounts(workspaceId)) {
    try {
      const chatId = await findLinkedInChatWithAttendee({
        accountId: account.accountId,
        providerProfileId,
      });
      if (chatId) return { chatId, accountId: account.accountId };
    } catch (error) {
      // A dead account should not hide a chat that lives on another one.
      console.error(
        `[linkedin-chat-messages] chat lookup failed on ${account.accountId}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return null;
}

const PROFILE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const LOCAL_PROFILE_IMAGE_MAX_CHARS = 900_000;

export async function saveProfileImage(input: { workspaceId: string; userId: string; image: Blob }) {
  const { image } = input;
  if (image.size === 0) throw new Error("Choose an image to upload.");
  if (image.size > PROFILE_IMAGE_MAX_BYTES) throw new Error("Image must be under 2 MB.");
  if (image.type && !image.type.startsWith("image/")) {
    throw new Error("Use a PNG, JPEG, GIF, or WebP image.");
  }

  if (isLocalMode()) {
    const buffer = Buffer.from(await image.arrayBuffer());
    const mime = image.type || "image/jpeg";
    const dataUrl = `data:${mime};base64,${buffer.toString("base64")}`;
    if (dataUrl.length > LOCAL_PROFILE_IMAGE_MAX_CHARS) {
      throw new Error("Image is too large. Try a smaller photo.");
    }
    await updateWorkspaceOwnerImage(input.workspaceId, dataUrl);
    return;
  }
  const { clerkClient } = await import("@clerk/nextjs/server");
  const clerk = await clerkClient();
  await clerk.users.updateUserProfileImage(input.userId, { file: image });
}
