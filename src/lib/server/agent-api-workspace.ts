import "server-only";

import { z } from "zod";
import { groupConnectedAgents } from "@/lib/connected-agents";
import { BLOCKABLE_COUNTRIES, parseCountryExclusion, parseExclusionInput } from "@/lib/exclusions";
import { acceptanceRate, acceptanceRateLevel, pendingInvitesLevel } from "@/lib/linkedin-health";
import { isLocalMode } from "@/lib/runtime-mode";
import { workspaceDisplayName } from "@/lib/workspace-ownership";
import { teammatesNeedOwnPlan } from "@/lib/workspace-team";
import type { AgentApiContext } from "./agent-api";
import { asAgentError } from "./agent-api-actions";
import { AgentApiOperationError } from "./agent-api-operations";
import { addExclusions, listExclusions, removeExclusion } from "./blacklist";
import { suggestCompetitorPages } from "./competitor-suggestions";
import {
  findOwnedWorkspace,
  getProductProfile,
  listAgentApiKeys,
  listLinkedInAccounts,
  listWorkspacesForOwner,
  revokeAgentApiKey,
} from "./data";
import { fetchLinkedInMessageAttachment, linkedInMessageAccountId } from "./linkedin";
import { loadLinkedInHealth } from "./linkedin-health";
import { saveScheduledMessageEdit } from "./scheduled-actions";
import {
  createWorkspaceFromWebsite,
  deleteLinkedInDataOf,
  deleteWorkspaceAndTeam,
  disconnectWorkspaceLinkedIn,
  findLinkedInSearchLeads,
  inviteTeammate,
  saveProfileImage,
  workspaceInviteLink,
} from "./workspace-actions";
import { listWorkspaceTeam, ownerTeamSeats, removeWorkspaceMember, revokeWorkspaceInvite } from "./workspace-team";

// The workspace-level things a signed-in owner does on Settings, Workspace,
// Assistants and Actions, for the agent API. Every token belongs to the owner,
// so owner-only screens need no extra role check here.

function parsePayload<T extends z.ZodType>(schema: T, payload: unknown, message: string): z.output<T> {
  const parsed = schema.safeParse(payload ?? {});
  if (!parsed.success) throw new AgentApiOperationError(message, 400, parsed.error.flatten());
  return parsed.data;
}

const requiredId = z.string().trim().min(1);

function ownerIdOf(context: AgentApiContext) {
  return context.workspace.ownerId || context.workspace.id;
}

// Restrictions

export async function listRestrictionsResource(context: AgentApiContext) {
  const entries = await listExclusions(context.workspace.id);
  return {
    restrictions: entries.map(({ id, kind, value, createdAt }) => ({ id, kind, value, createdAt })),
    blockableCountries: BLOCKABLE_COUNTRIES,
  };
}

export async function addRestrictionsResource(context: AgentApiContext, payload: unknown) {
  const { entries = [], countries = [] } = parsePayload(
    z.object({
      entries: z.array(z.string().trim().min(1).max(500)).max(5000).optional(),
      countries: z.array(z.string().trim().min(1).max(80)).max(300).optional(),
    }),
    payload,
    "Invalid restrictions payload.",
  );
  if (!entries.length && !countries.length) {
    throw new AgentApiOperationError("Provide entries or countries to block.", 400);
  }
  // Checked before anything is saved, so a typo cannot leave half a list blocked.
  const unknownCountries = countries.filter((country) => !parseCountryExclusion(country));
  const unreadable = entries.filter((entry) => !parseExclusionInput(entry).length);
  if (unknownCountries.length || unreadable.length) {
    throw new AgentApiOperationError(
      "Nothing was blocked. Entries must be LinkedIn profile links, LinkedIn company links or company names, and countries must come from blockableCountries.",
      400,
      { unreadable, unknownCountries },
    );
  }
  try {
    const { added } = await addExclusions(context.workspace.id, [
      ...parseExclusionInput(entries.join("\n")),
      ...countries.flatMap((country) => parseCountryExclusion(country) ?? []),
    ]);
    return { ok: true, added };
  } catch (error) {
    asAgentError(error, "Could not save the restrictions.", 409);
  }
}

export async function removeRestrictionResource(context: AgentApiContext, payload: unknown) {
  const { restrictionId } = parsePayload(
    z.object({ restrictionId: requiredId }),
    payload,
    "restrictionId is required.",
  );
  if (!(await removeExclusion(context.workspace.id, restrictionId))) {
    throw new AgentApiOperationError("Restriction not found.", 404);
  }
  return { ok: true, restrictionId, removed: true };
}

// Team

export async function listTeamResource(context: AgentApiContext) {
  const [team, seats] = await Promise.all([
    listWorkspaceTeam(context.workspace.id),
    ownerTeamSeats(context.workspace),
  ]);
  return {
    members: team.members.map(({ userId, email, createdAt }) => ({ userId, email, createdAt })),
    invites: team.invites.map(({ id, email, expiresAt }) => ({
      id,
      email,
      expiresAt,
      link: workspaceInviteLink(id),
    })),
    // null means the plan sets no limit.
    seats: { used: seats.used, limit: Number.isFinite(seats.limit) ? seats.limit : null },
    teammatesNeedOwnPlan: teammatesNeedOwnPlan(context.workspace.billing),
  };
}

// The app reads the inviter from the browser session. A token has none, so the
// owner it belongs to is looked up instead.
async function ownerAsInviter(ownerId: string) {
  if (isLocalMode()) {
    return {
      userId: ownerId,
      name: process.env.LOCAL_USER_NAME || "Local User",
      emails: [process.env.LOCAL_USER_EMAIL || "local@localhost"],
    };
  }
  const { clerkClient } = await import("@clerk/nextjs/server");
  const user = await (await clerkClient()).users.getUser(ownerId);
  return {
    userId: ownerId,
    name: user.fullName || user.firstName || user.primaryEmailAddress?.emailAddress || "",
    emails: user.emailAddresses.map((item) => item.emailAddress),
  };
}

export async function inviteTeammateResource(context: AgentApiContext, payload: unknown) {
  const { email } = parsePayload(
    z.object({ email: z.string().trim().min(3).max(254) }),
    payload,
    "email is required.",
  );
  const inviter = await ownerAsInviter(ownerIdOf(context));
  try {
    return { ok: true, invite: await inviteTeammate({ workspace: context.workspace, inviter, email }) };
  } catch (error) {
    asAgentError(error, "Could not invite that person.", 409);
  }
}

export async function cancelTeamInviteResource(context: AgentApiContext, payload: unknown) {
  const { inviteId } = parsePayload(z.object({ inviteId: requiredId }), payload, "inviteId is required.");
  try {
    await revokeWorkspaceInvite(context.workspace.id, inviteId);
  } catch (error) {
    asAgentError(error, "Invite not found.", 404);
  }
  return { ok: true, inviteId, cancelled: true };
}

export async function removeTeammateResource(context: AgentApiContext, payload: unknown) {
  const { userId } = parsePayload(z.object({ userId: requiredId }), payload, "userId is required.");
  try {
    await removeWorkspaceMember(context.workspace.id, userId);
  } catch (error) {
    asAgentError(error, "This person is not in the workspace.", 404);
  }
  return { ok: true, userId, removed: true };
}

// Workspaces

function assertHostedWorkspaces() {
  if (isLocalMode()) {
    throw new AgentApiOperationError("Local mode can only use the local workspace.", 403);
  }
}

export async function createWorkspaceResource(context: AgentApiContext, payload: unknown) {
  const input = parsePayload(
    z.object({
      websiteUrl: z.string().trim().min(1).max(500),
      name: z.string().trim().min(1).max(80).optional(),
    }),
    payload,
    "websiteUrl is required.",
  );
  assertHostedWorkspaces();
  try {
    const workspace = await createWorkspaceFromWebsite(ownerIdOf(context), input);
    return {
      ok: true,
      workspace: { id: workspace.id, name: workspaceDisplayName(workspace) },
      note: "This token still runs against the previous workspace. Call omentir_switch_workspace to use the new one.",
    };
  } catch (error) {
    asAgentError(error, "Could not create the workspace.", 409);
  }
}

export async function deleteWorkspaceResource(context: AgentApiContext, payload: unknown) {
  const { workspaceId, confirmName } = parsePayload(
    z.object({ workspaceId: requiredId, confirmName: requiredId }),
    payload,
    "workspaceId and confirmName are required.",
  );
  assertHostedWorkspaces();
  const ownerId = ownerIdOf(context);
  const target = await findOwnedWorkspace(ownerId, workspaceId);
  if (!target) throw new AgentApiOperationError("Workspace not found.", 404);
  // Same guard as the delete dialog, which makes the owner type the name.
  if (confirmName !== workspaceDisplayName(target)) {
    throw new AgentApiOperationError("confirmName must match the workspace name exactly.", 400);
  }
  // Tokens are deleted with their workspace. Switching first keeps this one alive.
  const deletesOwnToken = target.id === context.workspace.id;
  if (deletesOwnToken && (await listWorkspacesForOwner(ownerId)).some((item) => item.id !== target.id)) {
    throw new AgentApiOperationError(
      "This token is using that workspace. Call omentir_switch_workspace first, then delete it.",
      409,
    );
  }
  try {
    await deleteWorkspaceAndTeam(ownerId, target.id);
  } catch (error) {
    asAgentError(error, "Could not delete the workspace.", 409);
  }
  return {
    ok: true,
    workspaceId: target.id,
    deleted: true,
    ...(deletesOwnToken ? { note: "This token was deleted with the workspace and no longer works." } : {}),
  };
}

// Assistants

export async function listAssistantsResource(context: AgentApiContext) {
  const assistants = groupConnectedAgents(await listAgentApiKeys(context.workspace.id));
  return {
    assistants: assistants.map(({ name, keys, connectedAt, lastUsedAt }) => ({
      name,
      connectedAt,
      lastUsedAt: lastUsedAt ?? null,
      // The assistant making this call.
      current: keys.some((key) => key.id === context.tokenId),
      // Picked by hand: the stored rows also carry the token hash.
      tokens: keys.map(({ id, tokenPrefix, createdAt, lastUsedAt: usedAt }) => ({
        id,
        tokenPrefix,
        createdAt,
        lastUsedAt: usedAt ?? null,
      })),
    })),
  };
}

export async function disconnectAssistantResource(context: AgentApiContext, payload: unknown) {
  const { name } = parsePayload(z.object({ name: requiredId }), payload, "name is required.");
  const assistant = groupConnectedAgents(await listAgentApiKeys(context.workspace.id)).find(
    (item) => item.name.toLowerCase() === name.toLowerCase(),
  );
  if (!assistant) throw new AgentApiOperationError("Assistant not found.", 404);
  for (const key of assistant.keys) await revokeAgentApiKey(context.workspace.id, key.id);
  return {
    ok: true,
    name: assistant.name,
    revokedTokens: assistant.keys.length,
    ...(assistant.keys.some((key) => key.id === context.tokenId)
      ? { note: "That was this assistant. Its token no longer works." }
      : {}),
  };
}

// Profile photo

export async function updateProfilePhotoResource(context: AgentApiContext, payload: unknown) {
  const { mimeType, contentBase64 } = parsePayload(
    z.object({
      mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
      contentBase64: z.string().min(1),
    }),
    payload,
    "mimeType and contentBase64 are required.",
  );
  try {
    await saveProfileImage({
      workspaceId: context.workspace.id,
      userId: ownerIdOf(context),
      image: new Blob([Buffer.from(contentBase64, "base64")], { type: mimeType }),
    });
  } catch (error) {
    asAgentError(error, "Could not save the photo.", 400);
  }
  return { ok: true };
}

// Outreach and lead finding

export async function editScheduledMessageResource(context: AgentApiContext, payload: unknown) {
  const { enrollmentId, stepId, body } = parsePayload(
    z.object({ enrollmentId: requiredId, stepId: requiredId, body: z.string().trim().max(1900) }),
    payload,
    "enrollmentId, stepId and body are required. The body can be up to 1900 characters.",
  );
  try {
    await saveScheduledMessageEdit(context.workspace.id, enrollmentId, stepId, body);
  } catch (error) {
    asAgentError(error, "Could not edit that message.", 409);
  }
  return { ok: true, enrollmentId, stepId, edited: Boolean(body) };
}

export async function suggestCompetitorsResource(context: AgentApiContext) {
  try {
    return { competitors: await suggestCompetitorPages(await getProductProfile(context.workspace.id)) };
  } catch (error) {
    asAgentError(error, "Could not suggest competitors.", 409);
  }
}

export async function findLinkedInSearchLeadsResource(context: AgentApiContext, payload: unknown) {
  const { url } = parsePayload(
    z.object({ url: z.string().trim().min(1).max(4000) }),
    payload,
    "url is required.",
  );
  try {
    return await findLinkedInSearchLeads(context.workspace.id, url);
  } catch (error) {
    asAgentError(error, "Could not run that LinkedIn search.", 409);
  }
}

export async function getLinkedInHealthResource(context: AgentApiContext) {
  const [accounts, health] = await Promise.all([
    listLinkedInAccounts(context.workspace.id),
    loadLinkedInHealth(context.workspace),
  ]);
  return {
    accounts: health.map((item) => {
      const rate = acceptanceRate(item.invitesSentInWindow, item.acceptedInWindow);
      return {
        ...item,
        displayName: accounts.find((account) => account.id === item.linkedInAccountId)?.displayName ?? null,
        pendingInvitesLevel: pendingInvitesLevel(item.pendingInvites),
        // null until enough invites went out for a rate to mean anything.
        acceptanceRate: rate,
        acceptanceRateLevel: acceptanceRateLevel(rate),
      };
    }),
  };
}

export async function disconnectLinkedInAccountResource(context: AgentApiContext, payload: unknown) {
  // Required, unlike the app's helper, which falls back to the first account.
  const { linkedInAccountId } = parsePayload(
    z.object({ linkedInAccountId: requiredId }),
    payload,
    "linkedInAccountId is required.",
  );
  const account = await disconnectWorkspaceLinkedIn(context.workspace.id, linkedInAccountId);
  if (!account) throw new AgentApiOperationError("LinkedIn account not found or not connected.", 404);
  return {
    ok: true,
    linkedInAccountId: account.id,
    displayName: account.displayName,
    disconnected: true,
    note: "Only the user can connect it again, in Omentir.",
  };
}

export async function deleteLinkedInDataResource(context: AgentApiContext, payload: unknown) {
  parsePayload(
    z.object({ confirm: z.literal(true) }),
    payload,
    "confirm must be true. Get the user's explicit yes first.",
  );
  return { ok: true, deletedAccounts: await deleteLinkedInDataOf(ownerIdOf(context)) };
}

// Files people sent in a LinkedIn chat

export async function openChatAttachment(context: AgentApiContext, payload: unknown) {
  const { messageId, attachmentId } = parsePayload(
    z.object({ messageId: requiredId, attachmentId: requiredId }),
    payload,
    "messageId and attachmentId are required.",
  );
  const [ownerAccountId, accounts] = await Promise.all([
    linkedInMessageAccountId(messageId),
    listLinkedInAccounts(context.workspace.id),
  ]);
  if (!ownerAccountId || !accounts.some((account) => account.accountId === ownerAccountId)) {
    throw new AgentApiOperationError("Attachment not found.", 404);
  }
  try {
    return await fetchLinkedInMessageAttachment({ messageId, attachmentId });
  } catch (error) {
    console.error(
      "[agent-api] attachment load failed:",
      error instanceof Error ? error.message : error,
    );
    throw new AgentApiOperationError("Attachment could not be loaded.", 502);
  }
}

// A tool result has to carry the file as text, so it is held in memory. The
// REST route streams instead and has no such limit.
const TOOL_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;

export async function getChatAttachmentResource(context: AgentApiContext, payload: unknown) {
  const upstream = await openChatAttachment(context, payload);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = upstream.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > TOOL_ATTACHMENT_MAX_BYTES) {
      await reader.cancel();
      throw new AgentApiOperationError(
        "This file is over 5 MB. Download it with GET /api/agent/v1/inbox/attachment.",
        413,
      );
    }
    chunks.push(value);
  }
  return {
    mimeType: upstream.headers.get("content-type")?.split(";")[0].trim() || "application/octet-stream",
    sizeBytes: size,
    contentBase64: Buffer.concat(chunks).toString("base64"),
  };
}
