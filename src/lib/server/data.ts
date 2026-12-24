import "server-only";
import { isDeepStrictEqual } from "node:util";

import { createHash, randomBytes } from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import { hashAgentApiToken } from "@/lib/agent-api-token";
import type { AppTheme } from "@/lib/app-theme";
import { planHasApiAccess } from "@/lib/plan-limits";
import { isValidTimeZone } from "@/lib/time-zone";
import { getDb, nowIso, cleanId, normalizeLinkedInProfileUrl } from "./firebase";
import {
  canClaimAgentRun,
  hasIntervalElapsed,
  isAgentDueForRun,
  nextDailyAgentRunAt,
} from "./scheduling";
import {
  DEFAULT_AGENT_RUN_HOUR,
  SPACING_MINUTES,
  aiReplyIsDue,
  nextAnchoredAgentRunAt,
  nextLocalAgentRunAt,
  planSendSchedule,
  queuedMessageEarliestAt,
  queuedSendKind,
  zonedParts,
  zonedTimeToUtc,
  type ReservedSend,
  type PlannedAction,
} from "./send-schedule";
import { remapStepIndex } from "./enrollment-remap";
import { sendWindowTimeZoneForLead } from "./lead-time-zone";
import { capturePostHogEvent } from "@/lib/posthog-server";
import { OUTREACH_COLLECTION, outreachLeadKey, recordOutreach, type MessageContext, type OutreachInput } from "./outreach-events";
import { addInviteLimitSignal } from "./outreach-rules";
import { BACKFEED_STATE_COLLECTION, planBackfeedRestore, type BackfeedState } from "./backfeed";
import { resolveUsableLinkedInAccount } from "@/lib/linkedin-account-fallback";
import { isOwnLinkedInId, memberIdFromOwnAccountId } from "./linkedin-own/ids";
import { invalidateOwnSession, ownSessionDocument, type StoredLinkedInSession } from "./linkedin-own/session-store";
import type { OwnSession } from "./linkedin-own/transport";
import { retiredAccountKey } from "./linkedin-own/retired-accounts";
import {
  canonicalLinkedInAccountsByProvider,
  linkedInAccountIsOnOwnedWorkspace,
} from "@/lib/linkedin-account-sharing";
import { ACTIVE_BILLING_STATUSES, entitlementsFor } from "./entitlements";
import { isLocalMode } from "@/lib/runtime-mode";
import {
  ENROLLMENT_RESYNC_REQUESTS_ID,
  ENROLLMENT_SYNC_STATE_ID,
  type EnrollmentSyncState,
} from "./enrollment-sync";
import { getExclusionKeys } from "./blacklist";
import { isLeadExcluded } from "@/lib/exclusions";
import { intentSignalSetupError, cleanIntentSignalTriggers } from "@/lib/intent-signals";
import {
  assignSenders,
  campaignSenderIds,
  enrollmentSenderId,
  rotatesSenders,
} from "@/lib/sender-rotation";
import { isOriginalWorkspace, ownerBillingWorkspaceIds } from "@/lib/workspace-ownership";
import {
  extraLinkedInSeatsCount,
  mergeLinkedInSeatFields,
  overlayOwnerExtraLinkedInSeats,
} from "@/lib/linkedin-seat-pricing";
import { httpsAvatarUrl } from "@/lib/lead-avatar";
import { lastInboundMessage, sequenceOutboundMessageTimes } from "./action-timeline";
import { queueLeadAvatarPersist } from "./lead-avatar-cache";
import {
  canEnrollLeadForOutreach,
  leadOutcomeNotificationLockId,
  MEETING_BOOKED_CONFIDENCE,
  USER_STOPPED_OUTREACH_ERROR,
  OWNER_MESSAGED_OUTREACH_ERROR,
  type LeadOutcomeNotificationKind,
} from "./reply-automation-policy";
import type {
  ActivityDay,
  Agent,
  AgentApiKey,
  AgentSignalSources,
  AutomationRun,
  Campaign,
  CampaignEnrollment,
  CampaignEnrollmentPreview,
  CampaignStep,
  Conversation,
  ConversationMessage,
  Group,
  Lead,
  LeadAgentRef,
  LeadPreview,
  LeadSignal,
  LinkedInAccount,
  OAuthAuthorizationCode,
  OAuthClient,
  ProductProfile,
  SendWindow,
  Workspace,
  WorkspaceBilling,
  WorkspaceOnboarding,
  WorkspaceSettings,
} from "./types";
import {
  buildActivityTotalsFromLive,
  type ActivityDayTotals,
} from "@/lib/activity-overview";
import { DEFAULT_DAILY_DIGEST_EMAIL_ENABLED, DEFAULT_DAILY_DIGEST_HOUR, billingAllowsDailyDigestEmail } from "@/lib/daily-digest";

const DEFAULT_SETTINGS: WorkspaceSettings = {
  dailyInviteLimit: 10,
  dailyMessageLimit: 20,
  firstMessageDelayMinutes: 60,
  aiFollowUpEnabled: true,
  aiFollowUpDelayMinutes: 30,
  dailyDigestEmailEnabled: DEFAULT_DAILY_DIGEST_EMAIL_ENABLED,
  dailyDigestHour: DEFAULT_DAILY_DIGEST_HOUR,
  // On for everyone. A workspace that switched it off has false stored.
  backfeedEnabled: true,
};

function collection<T>(name: string) {
  return getDb().collection(name) as FirebaseFirestore.CollectionReference<T>;
}

// Firestore rejects undefined anywhere in a document (including nested maps).
// Top-level-only stripping left profileContext/enrichment payloads able to throw
// INVALID_ARGUMENT mid agent run and mark the whole agent Error.
function omitUndefinedDeep(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object") return value;
  // Preserve FieldValue sentinels (delete, increment, arrayUnion, ...).
  if (typeof (value as { isEqual?: unknown }).isEqual === "function") return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => omitUndefinedDeep(item))
      .filter((item) => item !== undefined);
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => [key, omitUndefinedDeep(item)] as const)
      .filter(([, item]) => item !== undefined),
  );
}

function omitUndefined<T extends Record<string, unknown>>(value: T) {
  return omitUndefinedDeep(value) as T;
}

function updatePatch<T extends Record<string, unknown>>(value: T) {
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      item === undefined ? FieldValue.delete() : item,
    ]),
  );
}

function withDefaultSettings(settings?: Partial<WorkspaceSettings>) {
  const next = { ...(settings || {}) } as Partial<WorkspaceSettings> & {
    dailyLeadLimit?: unknown;
  };
  delete next.dailyLeadLimit;
  return {
    ...DEFAULT_SETTINGS,
    ...next,
    // Missing or inherited junk must not count as opted in. Coming workspaces
    // start off until someone turns the digest on.
    dailyDigestEmailEnabled: next.dailyDigestEmailEnabled === true,
  };
}

function hasAllSettings(settings?: Partial<WorkspaceSettings>) {
  return Object.keys(DEFAULT_SETTINGS).every(
    (key) => settings?.[key as keyof WorkspaceSettings] !== undefined,
  );
}

function hasLegacySettings(settings?: Partial<WorkspaceSettings> & { dailyLeadLimit?: unknown }) {
  return settings?.dailyLeadLimit !== undefined;
}

type LegacyProductProfile = ProductProfile & {
  selling?: unknown;
  status?: unknown;
  error?: unknown;
};

type CreateAgentInput = Pick<Agent, "name" | "mode" | "prompt" | "filters" | "targetGroupName"> & {
  linkedInAccountId?: string;
  signalSources?: AgentSignalSources;
  leadsOnly?: boolean;
};

type UpsertLeadSignalInput = Omit<
  LeadSignal,
  "id" | "createdAt" | "updatedAt" | "promotedToLead"
> & {
  promotedToLead?: boolean;
};

const LEGACY_PRODUCT_PROFILE_FIELDS = ["selling", "status", "error"] as const;
const AGENT_API_TOKEN_PREFIX = "omentir_agent_";

function removeLegacyProductProfileFields(profile: LegacyProductProfile): ProductProfile {
  const next = { ...profile };
  for (const field of LEGACY_PRODUCT_PROFILE_FIELDS) {
    delete next[field];
  }
  return next as ProductProfile;
}

function withDefaultSignalSources(signalSources?: Partial<AgentSignalSources>): AgentSignalSources {
  const triggers = cleanIntentSignalTriggers(signalSources?.triggers);
  return {
    competitorUrls: signalSources?.competitorUrls || [],
    founderUrls: signalSources?.founderUrls || [],
    keywords: signalSources?.keywords || [],
    // Left off entirely for agents without signals, so older agents and their
    // stored documents stay exactly as they were.
    ...(triggers.length ? { triggers, hiringRoles: signalSources?.hiringRoles || [] } : {}),
  };
}

function hashId(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function newAgentApiToken() {
  return `${AGENT_API_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

function agentTokenPrefix(token: string) {
  return `${token.slice(0, AGENT_API_TOKEN_PREFIX.length + 8)}...`;
}

function linkedInAccountLimit(billing: WorkspaceBilling | undefined) {
  return entitlementsFor({ billing }).limits.linkedInAccounts;
}

function limitMessage(resource: string, limit: number) {
  return `Your current plan supports up to ${limit} ${resource}${limit === 1 ? "" : "s"}.`;
}

async function countPlanResource(
  workspaceId: string,
  resource: "agent" | "campaign",
  fetchLimit: number,
) {
  const snap = await collection(resource === "agent" ? "agents" : "campaigns")
    .where("workspaceId", "==", workspaceId)
    .limit(fetchLimit)
    .get();
  return snap.size;
}

async function assertBelowPlanLimit(
  workspaceId: string,
  resource: "agent" | "campaign",
  limit: number,
) {
  if (!Number.isFinite(limit)) return;

  // Fetch limit + 1 so we can tell "at capacity" from "under capacity" without
  // loading every document for large workspaces.
  const size = await countPlanResource(workspaceId, resource, limit + 1);
  if (size >= limit) {
    throw new Error(limitMessage(resource, limit));
  }
}

function leadSignalId(input: Pick<LeadSignal, "workspaceId" | "agentId" | "personKey" | "signalType" | "signalSource" | "signalUrl" | "signalText">) {
  return `${input.workspaceId}-${hashId(
    [
      input.agentId,
      input.personKey,
      input.signalType,
      input.signalSource,
      input.signalUrl,
      input.signalText,
    ].join("|"),
  )}`;
}

export async function ensureWorkspace(userId: string, name = "Omentir workspace") {
  const ref = collection<Workspace>("workspaces").doc(userId);

  // Hot path: this runs on every authenticated page load, so avoid the cost of
  // a Firestore transaction (~2x the latency of a plain get) when there is
  // nothing to write. The transaction is only needed to create the workspace on
  // first touch or to backfill settings, both of which happen at most once.
  const snap = await ref.get();
  if (snap.exists) {
    const workspace = snap.data() as Workspace;
    if (hasAllSettings(workspace.settings) && !hasLegacySettings(workspace.settings)) {
      return workspace;
    }

    // Settings backfill is idempotent (withDefaultSettings only fills defaults),
    // so a plain update is safe here without transactional read-modify-write.
    const settings = withDefaultSettings(workspace.settings);
    await ref.update({ settings, updatedAt: nowIso() });
    return { ...workspace, settings };
  }

  // Create-on-first-touch stays transactional to avoid two concurrent loads
  // racing to create (and clobber) the same workspace document.
  const workspace = await getDb().runTransaction(async (transaction) => {
    const fresh = await transaction.get(ref);
    const timestamp = nowIso();

    if (!fresh.exists) {
      const workspace: Workspace = {
        id: userId,
        ownerId: userId,
        name,
        settings: DEFAULT_SETTINGS,
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      transaction.set(ref, workspace);
      return workspace;
    }

    const workspace = fresh.data() as Workspace;
    if (!hasAllSettings(workspace.settings) || hasLegacySettings(workspace.settings)) {
      const settings = withDefaultSettings(workspace.settings);
      transaction.update(ref, { settings, updatedAt: timestamp });
      return { ...workspace, settings };
    }

    return workspace;
  });
  return workspace;
}

export async function getWorkspace(userId: string) {
  return ensureWorkspace(userId);
}

export async function findWorkspace(workspaceId: string) {
  if (!workspaceId) return null;
  const snap = await collection<Workspace>("workspaces").doc(workspaceId).get();
  if (!snap.exists) return null;
  const workspace = snap.data() as Workspace;
  if (hasAllSettings(workspace.settings) && !hasLegacySettings(workspace.settings)) {
    return workspace;
  }
  const settings = withDefaultSettings(workspace.settings);
  await collection<Workspace>("workspaces").doc(workspaceId).update({
    settings,
    updatedAt: nowIso(),
  });
  return { ...workspace, settings };
}

export async function findOwnedWorkspace(ownerId: string, workspaceId: string) {
  const workspace = await findWorkspace(workspaceId);
  if (!workspace) return null;
  if (workspace.ownerId !== ownerId && workspace.id !== ownerId) return null;
  return workspace;
}

async function workspaceIdsForOwner(ownerId: string, workspaceId?: string) {
  const snap = await collection<Workspace>("workspaces").where("ownerId", "==", ownerId).select().get();
  const ids = new Set(ownerBillingWorkspaceIds(ownerId, workspaceId));
  for (const doc of snap.docs) ids.add(doc.id);
  return [...ids];
}

const FIRESTORE_IN_LIMIT = 30;

function chunkIds(ids: string[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += FIRESTORE_IN_LIMIT) {
    chunks.push(unique.slice(i, i + FIRESTORE_IN_LIMIT));
  }
  return chunks;
}

export async function listWorkspaceIdsSharingLinkedIn(source: string | Workspace) {
  if (typeof source === "string") {
    const workspace = await findWorkspace(source);
    if (!workspace) return [source];
    source = workspace;
  }
  return workspaceIdsForOwner(source.ownerId || source.id, source.id);
}

export async function ownerWorkspaceForBilling(workspace: Workspace) {
  const ownerId = workspace.ownerId || workspace.id;
  if (ownerId === workspace.id) return workspace;
  return (await findWorkspace(ownerId)) || workspace;
}

export async function workspaceForLinkedInAccountCap(workspaceId: string) {
  const workspace = (await findWorkspace(workspaceId)) || (await getWorkspace(workspaceId));
  return overlayOwnerExtraLinkedInSeats(workspace, await ownerWorkspaceForBilling(workspace));
}

async function listLinkedInAccountDocs(workspaceIds: string[], connectedOnly: boolean) {
  const chunks = chunkIds(workspaceIds);
  if (!chunks.length) return [];
  const snaps = await Promise.all(
    chunks.map((chunk) => {
      let query = collection<LinkedInAccount>("linkedinAccounts").where("workspaceId", "in", chunk);
      if (connectedOnly) query = query.where("status", "==", "connected");
      return query.get();
    }),
  );
  return snaps.flatMap((snap) => snap.docs.map((doc) => doc.data()));
}

export async function listWorkspacesForOwner(ownerId: string, primaryRead = ensureWorkspace(ownerId)) {
  try {
    const [primary, snap] = await Promise.all([
      primaryRead,
      collection<Workspace>("workspaces").where("ownerId", "==", ownerId).get(),
    ]);
    // The parallel query can predate first-touch creation or a settings backfill.
    const byId = new Map(snap.docs.map((doc) => [doc.id, doc.data()]));
    byId.set(primary.id, primary);
    return [...byId.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  } catch (error) {
    console.error("listWorkspacesForOwner failed", error);
    return [await primaryRead];
  }
}

export async function createOwnedWorkspace(
  ownerId: string,
  input: { name: string; faviconUrl?: string },
) {
  const primary = await ensureWorkspace(ownerId);
  // Uncapped on every plan except an AppSumo license, whose tier sets it.
  const workspaceLimit = entitlementsFor(primary).limits.workspaces;
  if (Number.isFinite(workspaceLimit)) {
    const owned = await workspaceIdsForOwner(ownerId);
    if (owned.length >= workspaceLimit) {
      throw new Error(limitMessage("workspace", workspaceLimit));
    }
  }
  const ref = collection<Workspace>("workspaces").doc();
  const timestamp = nowIso();
  const name = input.name.trim().slice(0, 80) || "Workspace";
  const workspace: Workspace = {
    id: ref.id,
    ownerId,
    name,
    ...(input.faviconUrl ? { faviconUrl: input.faviconUrl } : {}),
    ...(primary.notificationEmail ? { notificationEmail: primary.notificationEmail } : {}),
    ...(primary.timezone ? { timezone: primary.timezone } : {}),
    ...(primary.billing
      ? {
          billing: omitUndefined({
            ...primary.billing,
            extraLinkedInSeats: undefined,
            seatMembershipId: undefined,
            extraSeatMonthlyUsd: undefined,
          }) as WorkspaceBilling,
        }
      : {}),
    ...(primary.onboarding ? { onboarding: primary.onboarding } : {}),
    settings: {
      ...withDefaultSettings(primary.settings),
      dailyDigestEmailEnabled: DEFAULT_DAILY_DIGEST_EMAIL_ENABLED,
    },
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  await ref.set(workspace);
  return overlayOwnerExtraLinkedInSeats(workspace, primary);
}

const WORKSPACE_SCOPED_COLLECTIONS = [
  "agents",
  "groups",
  "leads",
  "leadSignals",
  "discoveryBacklog",
  "leadRejections",
  "campaigns",
  "campaignEnrollments",
  "conversations",
  "productProfiles",
  "agentApiKeys",
  "automationRuns",
  "activityDays",
  "activityEvents",
  OUTREACH_COLLECTION,
  BACKFEED_STATE_COLLECTION,
  "usageDays",
  "linkedInConnectTokens",
  "notificationLocks",
  "oauthCodes",
  "exclusions",
  "workspaceInvites",
  "workspaceMembers",
] as const;

async function deleteDocsForWorkspace(collectionName: string, workspaceId: string) {
  while (true) {
    const snap = await collection<FirebaseFirestore.DocumentData>(collectionName)
      .where("workspaceId", "==", workspaceId)
      .limit(450)
      .get();
    if (snap.empty) return;
    await commitInBatches(
      snap.docs.map((doc) => doc.ref),
      (batch, ref) => batch.delete(ref),
    );
    if (snap.size < 450) return;
  }
}

async function pauseWorkspaceOutreach(workspaceId: string) {
  const now = nowIso();
  const [agentSnap, campaignSnap] = await Promise.all([
    collection<Agent>("agents").where("workspaceId", "==", workspaceId).get(),
    collection<Campaign>("campaigns").where("workspaceId", "==", workspaceId).get(),
  ]);
  await commitInBatches(
    agentSnap.docs
      .filter((doc) => doc.data().status !== "paused")
      .map((doc) => doc.ref),
    (batch, ref) =>
      batch.update(ref, {
        status: "paused",
        runStartedAt: FieldValue.delete(),
        updatedAt: now,
      }),
  );
  await commitInBatches(
    campaignSnap.docs
      .filter((doc) => doc.data().status !== "paused")
      .map((doc) => doc.ref),
    (batch, ref) => batch.update(ref, { status: "paused", updatedAt: now }),
  );
}

// LinkedIn is owned by the person, not one extra workspace. Move the account
// rows onto the original workspace so deleting a leftover company does not
// disconnect LinkedIn everywhere.
async function rehomeLinkedInAccountsToPrimary(
  fromWorkspaceId: string,
  primaryWorkspaceId: string,
) {
  const accounts = await listAllLinkedInAccounts(fromWorkspaceId);
  if (!accounts.length) return;
  const timestamp = nowIso();
  for (const account of accounts) {
    await collection<LinkedInAccount>("linkedinAccounts").doc(account.id).set(
      { workspaceId: primaryWorkspaceId, updatedAt: timestamp },
      { merge: true },
    );
  }
}

export async function deleteOwnedWorkspace(ownerId: string, workspaceId: string) {
  const workspace = await findOwnedWorkspace(ownerId, workspaceId);
  if (!workspace) throw new Error("Workspace not found.");

  await pauseWorkspaceOutreach(workspaceId);

  // The original user-id workspace stays as an empty shell so billing is not
  // dropped when ensureWorkspace recreates it on the next request.
  if (isOriginalWorkspace(workspace, ownerId)) {
    for (const name of WORKSPACE_SCOPED_COLLECTIONS) {
      await deleteDocsForWorkspace(name, workspaceId);
    }
    await collection<Workspace>("workspaces").doc(workspaceId).set(
      {
        name: "Omentir workspace",
        faviconUrl: FieldValue.delete(),
        updatedAt: nowIso(),
      },
      { merge: true },
    );
    return;
  }

  await rehomeLinkedInAccountsToPrimary(workspaceId, workspace.ownerId || ownerId);
  for (const name of WORKSPACE_SCOPED_COLLECTIONS) {
    await deleteDocsForWorkspace(name, workspaceId);
  }
  await collection<Workspace>("workspaces").doc(workspaceId).delete();
}

// Settings > Data controls > Delete my Omentir account. The caller deletes
// LinkedIn first (deleteOwnerLinkedInData), so no row is rehomed here. Unlike
// deleteOwnedWorkspace, the original workspace goes too: there is no login
// left to keep billing for.
export async function deleteOwnerWorkspaces(ownerId: string) {
  const workspaces = await listWorkspacesForOwner(ownerId);
  for (const workspace of workspaces) {
    await deleteOwnedWorkspace(ownerId, workspace.id);
    await deleteDocsForWorkspace("workspaceLeadHistory", workspace.id);
    await collection<Workspace>("workspaces").doc(workspace.id).delete();
  }
  await getDb().collection("mailingList").doc(ownerId).delete();
  await getDb().collection("linkedinSeatLocks").doc(ownerId).delete();
}

export async function deleteOwnerWorkspaceDocument(ownerId: string) {
  await collection<Workspace>("workspaces").doc(ownerId).delete();
}

export async function updateWorkspaceIdentity(
  workspaceId: string,
  input: { name?: string; faviconUrl?: string },
) {
  const patch: Record<string, unknown> = { updatedAt: nowIso() };
  const name = input.name?.trim().slice(0, 80);
  if (name) patch.name = name;
  if (input.faviconUrl) patch.faviconUrl = input.faviconUrl;
  if (Object.keys(patch).length === 1) return;
  await collection<Workspace>("workspaces").doc(workspaceId).set(patch, { merge: true });
}

export async function createLinkedInConnectToken(workspaceId: string) {
  if (!(await findWorkspace(workspaceId))) throw new Error("Workspace not found.");
  const token = randomBytes(32).toString("base64url");
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  await collection<{
    workspaceId: string;
    createdAt: string;
    expiresAt: string;
    consumedAt?: string;
  }>("linkedInConnectTokens").doc(hashId(token)).set({ workspaceId, createdAt, expiresAt });
  return token;
}

export async function consumeLinkedInConnectToken(token: string) {
  if (!token) return null;
  const ref = collection<{
    workspaceId: string;
    createdAt: string;
    expiresAt: string;
    consumedAt?: string;
  }>("linkedInConnectTokens").doc(hashId(token));

  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const value = snap.data();
    if (!value || value.consumedAt || Date.parse(value.expiresAt) <= Date.now()) return null;
    transaction.update(ref, { consumedAt: nowIso() });
    return value.workspaceId;
  });
}

// Raw scan for tick-level features that visit every workspace (e.g. daily
// digests). Docs are returned as stored - callers needing default-filled
// settings should go through getWorkspace for that workspace instead.
export async function listWorkspaces(limit?: number) {
  let query: FirebaseFirestore.Query<Workspace> = collection<Workspace>("workspaces");
  if (limit != null && limit > 0) query = query.limit(limit);
  const snap = await query.get();
  return snap.docs.map((doc) => doc.data());
}

// The tick only works for workspaces on a paid plan. Reading every workspace
// to find them cost one read per signup on every run, and most signups never
// pay; this reads the paying ones only. A self-hosted install has no billing,
// so there every workspace counts.
export async function listSubscribedWorkspaces() {
  if (isLocalMode()) return listWorkspaces();
  const snap = await collection<Workspace>("workspaces")
    .where("billing.status", "in", ACTIVE_BILLING_STATUSES)
    .get();
  return snap.docs
    .map((doc) => doc.data())
    .filter((workspace) => entitlementsFor(workspace).subscriptionActive);
}

export async function listAgentApiKeys(workspaceId: string) {
  const snap = await collection<AgentApiKey>("agentApiKeys")
    .where("workspaceId", "==", workspaceId)
    .where("status", "==", "active")
    .get();
  return snap.docs.map((doc) => doc.data());
}

export async function createAgentApiKey(workspaceId: string, label: string) {
  const workspace = await ensureWorkspace(workspaceId);
  if (!planHasApiAccess(workspace.billing?.plan)) {
    throw new Error("API access is available on every paid Omentir plan.");
  }
  const token = newAgentApiToken();
  const timestamp = nowIso();
  const ref = collection<AgentApiKey>("agentApiKeys").doc();
  const key: AgentApiKey = {
    id: ref.id,
    workspaceId,
    label: label.trim() || "AI agent",
    tokenHash: hashAgentApiToken(token),
    tokenPrefix: agentTokenPrefix(token),
    status: "active",
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  await ref.set(key);
  return { key, token };
}

export async function revokeAgentApiKey(workspaceId: string, keyId: string) {
  const ref = collection<AgentApiKey>("agentApiKeys").doc(keyId);
  const snap = await ref.get();
  const key = snap.data();

  if (!key || key.workspaceId !== workspaceId) {
    throw new Error("Agent token not found.");
  }

  await ref.update({
    status: "revoked",
    updatedAt: nowIso(),
  });
}

export async function setAgentApiKeyWorkspace(
  keyId: string,
  currentWorkspaceId: string,
  targetWorkspaceId: string,
) {
  const ref = collection<AgentApiKey>("agentApiKeys").doc(keyId);
  const snap = await ref.get();
  const key = snap.data();

  if (!key || key.status !== "active" || key.workspaceId !== currentWorkspaceId) {
    throw new Error("Agent token not found.");
  }
  if (key.workspaceId === targetWorkspaceId) return;

  await ref.update({
    workspaceId: targetWorkspaceId,
    updatedAt: nowIso(),
  });
}

export async function authenticateAgentApiToken(token: string) {
  const cleanToken = token.trim();
  if (!cleanToken.startsWith(AGENT_API_TOKEN_PREFIX)) return null;

  const snap = await collection<AgentApiKey>("agentApiKeys")
    .where("tokenHash", "==", hashAgentApiToken(cleanToken))
    .where("status", "==", "active")
    .limit(1)
    .get();
  const doc = snap.docs[0];
  if (!doc) return null;

  const key = doc.data();
  // Throttled: agent clients call the API in bursts (MCP tools/list polling),
  // and a Firestore write per request would dominate auth latency and cost.
  const lastUsedMs = key.lastUsedAt ? Date.parse(key.lastUsedAt) : 0;
  if (!lastUsedMs || Date.now() - lastUsedMs > 5 * 60 * 1000) {
    await doc.ref.update({ lastUsedAt: nowIso(), updatedAt: nowIso() });
  }
  return { key, workspace: await getWorkspace(key.workspaceId) };
}

export async function registerOAuthClient(clientName: string, redirectUris: string[]) {
  const ref = collection<OAuthClient>("oauthClients").doc();
  const client: OAuthClient = {
    id: ref.id,
    clientName: clientName.trim().slice(0, 120) || "AI app",
    redirectUris,
    createdAt: nowIso(),
  };
  await ref.set(client);
  return client;
}

export async function getOAuthClient(clientId: string) {
  // Not cleanId: these are Firestore auto-ids, which are case-sensitive, and
  // lower-casing them makes every lookup miss.
  const id = clientId.trim();
  if (!id || id.length > 128 || id.includes("/")) return null;
  return (await collection<OAuthClient>("oauthClients").doc(id).get()).data() || null;
}

export async function createOAuthAuthorizationCode(input: {
  code: string;
  clientId: string;
  workspaceId: string;
  redirectUri: string;
  codeChallenge: string;
  ttlSeconds: number;
}) {
  const id = hashAgentApiToken(input.code);
  const record: OAuthAuthorizationCode = {
    id,
    clientId: input.clientId,
    workspaceId: input.workspaceId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    expiresAt: new Date(Date.now() + input.ttlSeconds * 1000).toISOString(),
    createdAt: nowIso(),
  };
  await collection<OAuthAuthorizationCode>("oauthCodes").doc(id).set(record);
  return record;
}

/**
 * Reads and deletes an authorization code in one transaction. Codes are
 * single-use by spec: a replayed code must fail even if two token requests
 * arrive at the same instant, which a read-then-delete would not guarantee.
 */
export async function consumeOAuthAuthorizationCode(code: string) {
  const ref = collection<OAuthAuthorizationCode>("oauthCodes").doc(hashAgentApiToken(code));
  const record = await getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const value = snap.data();
    if (!value) return null;
    transaction.delete(ref);
    return value;
  });

  if (!record) return null;
  if (Date.parse(record.expiresAt) <= Date.now()) return null;
  return record;
}

export async function updateWorkspaceSettings(
  workspaceId: string,
  settings: Partial<WorkspaceSettings>,
) {
  const workspace = await ensureWorkspace(workspaceId);
  const next = withDefaultSettings({ ...workspace.settings, ...settings });
  const ref = collection<Workspace>("workspaces").doc(workspaceId);
  const patch = { settings: next, updatedAt: nowIso() };
  if (settings.backfeedEnabled === false) {
    // Re-enabling before undo starts must never revive a plan from before
    // the switch-off. The tick will finish the undo if this request dies.
    const stateRef = collection<BackfeedState>(BACKFEED_STATE_COLLECTION).doc(workspaceId);
    await getDb().runTransaction(async (transaction) => {
      const state = (await transaction.get(stateRef)).data();
      transaction.update(ref, patch);
      if (state && state.mode !== "off") {
        transaction.update(stateRef, {
          mode: "off",
          reason: "switched_off",
          runId: FieldValue.delete(),
          restoreLeft: state.restoreLeft || 1,
          updatedAt: patch.updatedAt,
        });
      }
    });
  } else {
    await ref.update(patch);
  }
  return next;
}

// Workspaces whose outreach is switched off in Settings.
export async function listOutreachPausedWorkspaceIds() {
  const snap = await collection<Workspace>("workspaces")
    .where("settings.outreachPaused", "==", true)
    .select()
    .get();
  return new Set(snap.docs.map((doc) => doc.id));
}

// What Backfeed is doing in a workspace whose switch is on, for the Settings
// switch and the API. "paused" means it stopped itself and stays stopped until
// the switch goes off and on. A record that still says off is a workspace
// waiting for its first run, which only watches.
export async function getBackfeedMode(workspaceId: string) {
  const mode = (await collection<BackfeedState>(BACKFEED_STATE_COLLECTION).doc(workspaceId).get()).data()?.mode;
  return !mode || mode === "off" ? "watching" : mode;
}

// Workspaces with Backfeed on, as stored. The default is stored the first time
// a workspace is loaded, so one missing here has nothing running yet.
export async function listBackfeedWorkspaces() {
  const snap = await collection<Workspace>("workspaces")
    .where("settings.backfeedEnabled", "==", true)
    .get();
  return snap.docs.map((doc) => ({ ...doc.data(), id: doc.id }));
}

// The workspace timezone is what send windows, daily quota resets and every
// date shown in the app are expressed in, so an unparseable value is rejected
// rather than stored - a bad zone would silently reinterpret every schedule.
export async function updateWorkspaceTimezone(workspaceId: string, timezone: string) {
  if (!isValidTimeZone(timezone)) throw new Error("Unknown time zone.");
  await ensureWorkspace(workspaceId);
  await collection<Workspace>("workspaces").doc(workspaceId).set(
    {
      timezone,
      updatedAt: nowIso(),
    },
    { merge: true },
  );
  return timezone;
}

export async function updateWorkspaceNotificationEmail(workspaceId: string, email: string) {
  if (!email) return;
  await collection<Workspace>("workspaces").doc(workspaceId).set(
    {
      notificationEmail: email,
      updatedAt: nowIso(),
    },
    { merge: true },
  );
}

export async function updateOwnerAppTheme(userId: string, theme: AppTheme) {
  await collection<Workspace>("workspaces").doc(userId).update({
    ownerAppTheme: theme,
    updatedAt: nowIso(),
  });
}

export async function updateWorkspaceOwnerImage(workspaceId: string, imageUrl: string) {
  await ensureWorkspace(workspaceId);
  await collection<Workspace>("workspaces").doc(workspaceId).set(
    {
      ownerImageUrl: imageUrl,
      updatedAt: nowIso(),
    },
    { merge: true },
  );
}

export async function updateWorkspaceBilling(
  workspaceId: string,
  billing: Omit<WorkspaceBilling, "updatedAt">,
  options?: { ownerId?: string },
) {
  const target = await findWorkspace(workspaceId);
  const ownerId = options?.ownerId || target?.ownerId || workspaceId;
  await ensureWorkspace(ownerId);
  const owner = ownerId === workspaceId ? target : await findWorkspace(ownerId);
  const workspaceIds = await workspaceIdsForOwner(ownerId, workspaceId);
  const extraSeatSource =
    extraLinkedInSeatsCount(owner?.billing?.extraLinkedInSeats) >=
    extraLinkedInSeatsCount(target?.billing?.extraLinkedInSeats)
      ? owner?.billing
      : target?.billing;
  const next = omitUndefined({
    ...billing,
    ...mergeLinkedInSeatFields(extraSeatSource, billing),
    updatedAt: nowIso(),
  }) as WorkspaceBilling;

  await Promise.all(
    workspaceIds.map((id) => {
      const billingForDoc =
        id === ownerId
          ? next
          : (omitUndefined({
              ...next,
              extraLinkedInSeats: undefined,
              seatMembershipId: undefined,
              extraSeatMonthlyUsd: undefined,
            }) as WorkspaceBilling);
      return collection<Workspace>("workspaces").doc(id).set(
        {
          billing: billingForDoc,
          updatedAt: next.updatedAt,
        },
        { merge: true },
      );
    }),
  );

  // Digest opt-in is paid-only. Writing inactive billing here (Whop cancel,
  // period-end expiry, purge) must clear it so a later resubscribe does not
  // inherit a leftover on switch.
  if (!billingAllowsDailyDigestEmail(next.status)) {
    await Promise.all(
      workspaceIds.map((id) => updateWorkspaceSettings(id, { dailyDigestEmailEnabled: false })),
    );
  }

  return next;
}

export async function updateWorkspaceLinkedInSeats(
  workspaceId: string,
  input: {
    extraLinkedInSeats: number;
    seatMembershipId?: string | null;
    extraSeatMonthlyUsd?: number;
  },
  options?: { ownerId?: string },
) {
  const workspace = await findWorkspace(workspaceId);
  const ownerId = options?.ownerId || workspace?.ownerId || workspaceId;
  const owner =
    ownerId === workspace?.id ? workspace : (await findWorkspace(ownerId)) || workspace;
  const source = owner?.billing || workspace?.billing;
  if (!source) {
    throw new Error("Workspace billing is missing.");
  }

  return updateWorkspaceBilling(
    ownerId,
    {
      provider: source.provider,
      plan: source.plan,
      status: source.status,
      payerEmail: source.payerEmail,
      currentPeriodEnd: source.currentPeriodEnd,
      extraLinkedInSeats: input.extraLinkedInSeats,
      seatMembershipId: input.seatMembershipId || undefined,
      extraSeatMonthlyUsd: input.extraSeatMonthlyUsd,
    },
    { ownerId },
  );
}

export async function updateWorkspaceOnboarding(
  workspaceId: string,
  onboarding: Omit<WorkspaceOnboarding, "updatedAt">,
) {
  const next: WorkspaceOnboarding = {
    ...onboarding,
    updatedAt: nowIso(),
  };

  await collection<Workspace>("workspaces").doc(workspaceId).set(
    {
      onboarding: next,
      updatedAt: next.updatedAt,
    },
    { merge: true },
  );

  return next;
}

export async function getProductProfile(workspaceId: string) {
  const snap = await collection<ProductProfile>("productProfiles")
    .where("workspaceId", "==", workspaceId)
    .limit(1)
    .get();
  const doc = snap.docs[0];
  if (!doc) return null;

  const profile = doc.data() as LegacyProductProfile;
  const legacyFields = LEGACY_PRODUCT_PROFILE_FIELDS.filter((field) => field in profile);

  if (legacyFields.length > 0) {
    const timestamp = nowIso();
    const cleanup: Record<string, unknown> = { updatedAt: timestamp };
    for (const field of legacyFields) {
      cleanup[field] = FieldValue.delete();
    }

    await doc.ref.update(cleanup);
    return { ...removeLegacyProductProfileFields(profile), updatedAt: timestamp };
  }

  return profile;
}

export async function upsertProductProfile(
  workspaceId: string,
  input: Omit<ProductProfile, "id" | "workspaceId" | "createdAt" | "updatedAt">,
  // Callers that already read the profile (the form actions merge their fields
  // over the stored ones) pass it in so this doesn't repeat the query. Pass
  // null for "known to not exist"; omit to let this read it.
  knownExisting?: ProductProfile | null,
) {
  const existing = knownExisting === undefined ? await getProductProfile(workspaceId) : knownExisting;
  const timestamp = nowIso();
  const id = existing?.id || workspaceId;
  const profile: ProductProfile = {
    ...input,
    id,
    workspaceId,
    createdAt: existing?.createdAt || timestamp,
    updatedAt: timestamp,
  };

  await collection<ProductProfile>("productProfiles").doc(id).set(omitUndefined(profile), { merge: true });
  return profile;
}

// Focused partial update so the dashboard "deal size" modal can set the ticket
// size without having to round-trip the entire product profile.
export async function setAverageTicketSize(workspaceId: string, value: number) {
  const existing = await getProductProfile(workspaceId);
  const id = existing?.id || workspaceId;
  const timestamp = nowIso();
  const fallback: ProductProfile = {
    id,
    workspaceId,
    websiteUrl: "",
    description: "",
    companyName: "",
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
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  await collection<ProductProfile>("productProfiles")
    .doc(id)
    .set(
      existing
        ? { averageTicketSize: value, updatedAt: timestamp }
        : { ...fallback, averageTicketSize: value },
      { merge: true },
    );
}

export async function getLinkedInAccount(workspaceId: string) {
  const accounts = await listLinkedInAccounts(workspaceId);
  return accounts[0] || null;
}

export async function listLinkedInAccounts(workspace: string | Workspace) {
  return canonicalLinkedInAccountsByProvider(
    await listLinkedInAccountDocs(await listWorkspaceIdsSharingLinkedIn(workspace), true),
  );
}

export async function listAllLinkedInAccounts(workspaceId: string) {
  const snap = await collection<LinkedInAccount>("linkedinAccounts")
    .where("workspaceId", "==", workspaceId)
    .get();
  return snap.docs.map((doc) => doc.data());
}

// Every LinkedIn account row this login owns, connected or not, across all of
// its workspaces. Unlike listAllOwnedLinkedInAccounts, one row per document,
// so a deletion can reach each of them.
export async function listOwnerLinkedInAccountRows(workspace: string | Workspace) {
  return listLinkedInAccountDocs(await listWorkspaceIdsSharingLinkedIn(workspace), false);
}

// Deletes account rows and the send-spacing doc keyed by each row id. Rows
// are per login, so another login's row on the same LinkedIn is never here.
export async function deleteLinkedInAccountRows(ids: string[]) {
  await commitInBatches(
    ids.flatMap((id) => [
      collection<LinkedInAccount>("linkedinAccounts").doc(id),
      getDb().collection("actionSpacing").doc(id),
    ]),
    (batch, ref) => batch.delete(ref),
  );
}

// Connected accounts across every workspace: the tick's check on accounts left
// from the Unipile integration, and its reply sync for every live own account.
export async function listConnectedLinkedInAccountsEverywhere() {
  const snap = await collection<LinkedInAccount>("linkedinAccounts").where("status", "==", "connected").get();
  return snap.docs.map((doc) => doc.data());
}

export async function listAllOwnedLinkedInAccounts(workspaceId: string) {
  return canonicalLinkedInAccountsByProvider(await listLinkedInAccountDocs(await listWorkspaceIdsSharingLinkedIn(workspaceId), false));
}

export async function completeLinkedInAccountRetirement(accountDocId: string, retiredAccountId: string) {
  const account = (await collection<LinkedInAccount>("linkedinAccounts").doc(accountDocId).get()).data();
  if (!account) return;
  const rows = await collection<LinkedInAccount>("linkedinAccounts").where("accountId", "==", account.accountId).get();
  for (const doc of rows.docs) await doc.ref.update({ retiredUnipileAccountIds: FieldValue.arrayRemove(retiredAccountId), updatedAt: nowIso() });
}

// Includes disconnected and error rows so reconnect can reuse the LinkedIn
// account id after the session died. Looks across the owner's workspaces so a
// new workspace can reconnect the same LinkedIn instead of starting over.
export async function getLatestLinkedInAccount(workspaceId: string) {
  return (
    (await listLinkedInAccountDocs(await listWorkspaceIdsSharingLinkedIn(workspaceId), false)).sort(
      (a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt),
    )[0] || null
  );
}

async function linkedInAccountAllowedInWorkspace(account: LinkedInAccount, workspaceId: string) {
  if (account.workspaceId === workspaceId) return true;
  return linkedInAccountIsOnOwnedWorkspace(
    account.workspaceId,
    await listWorkspaceIdsSharingLinkedIn(workspaceId),
  );
}

export async function markLinkedInAccountDisconnected(
  workspaceId: string,
  linkedInAccountId: string,
) {
  const ref = collection<LinkedInAccount>("linkedinAccounts").doc(linkedInAccountId);
  const snap = await ref.get();
  const account = snap.data();
  if (!account || !(await linkedInAccountAllowedInWorkspace(account, workspaceId))) return null;
  if (account.status === "disconnected") return account;
  const timestamp = nowIso();
  await ref.set({ status: "disconnected", updatedAt: timestamp }, { merge: true });
  return { ...account, status: "disconnected" as const, updatedAt: timestamp };
}

// One LinkedIn account can be connected under several Omentir logins, all on
// the one stored session. True while a connection other than this one uses it.
export async function hasOtherLinkedInConnection(account: Pick<LinkedInAccount, "id" | "accountId">) {
  const snap = await collection<LinkedInAccount>("linkedinAccounts")
    .where("accountId", "==", account.accountId)
    .where("status", "==", "connected")
    .get();
  return snap.docs.some((doc) => doc.id !== account.id);
}

export async function getLinkedInAccountForWorkspace(
  workspaceId: string,
  linkedInAccountId?: string,
  options?: { fallbackToDefault?: boolean },
) {
  if (!linkedInAccountId) return getLinkedInAccount(workspaceId);

  const ref = collection<LinkedInAccount>("linkedinAccounts").doc(linkedInAccountId);
  const snap = await ref.get();
  const account = snap.data();
  const requested =
    account && (await linkedInAccountAllowedInWorkspace(account, workspaceId)) ? account : null;
  if (requested?.status === "connected") return requested;
  if (!options?.fallbackToDefault) return null;
  return resolveUsableLinkedInAccount(requested, await listLinkedInAccounts(workspaceId));
}

export async function saveLinkedInAccount(
  workspaceId: string,
  input: Pick<LinkedInAccount, "accountId" | "displayName" | "status"> & {
    avatarUrl?: string;
    ownSession?: OwnSession;
    // Set on a fresh connect. Profile refreshes leave the stored value alone.
    connectedByUserId?: string;
  },
) {
  const workspace = await workspaceForLinkedInAccountCap(workspaceId);
  const limit = linkedInAccountLimit(workspace.billing);
  const timestamp = nowIso();
  const allowedWorkspaceIds = await listWorkspaceIdsSharingLinkedIn(workspaceId);
  // The same LinkedIn account can be connected under another Omentir login,
  // which keeps its own row. Only this owner's row is reused.
  const sameAccount = await collection<LinkedInAccount>("linkedinAccounts").where("accountId", "==", input.accountId).get();
  const existingAccount = canonicalLinkedInAccountsByProvider(
    sameAccount.docs
      .map((doc) => doc.data())
      .filter((row) => linkedInAccountIsOnOwnedWorkspace(row.workspaceId, allowedWorkspaceIds)),
  )[0] || null;
  const id = existingAccount?.id || `${workspaceId}-${cleanId(input.accountId) || "linkedin"}`;
  const homeWorkspaceId = existingAccount?.workspaceId || workspaceId;
  const accountRef = collection<LinkedInAccount>("linkedinAccounts").doc(id);
  if (existingAccount?.status !== "connected" && input.status === "connected") {
    const connectedAccounts = await listLinkedInAccounts(workspaceId);
    if (connectedAccounts.length >= limit) {
      throw new Error(`Your current plan supports up to ${limit} LinkedIn account${limit === 1 ? "" : "s"}.`);
    }
  }
  const account: LinkedInAccount = {
    id,
    workspaceId: homeWorkspaceId,
    provider: isOwnLinkedInId(input.accountId) ? "own" : "unipile",
    ...(existingAccount?.retiredUnipileAccountIds?.length
      ? { retiredUnipileAccountIds: existingAccount.retiredUnipileAccountIds }
      : {}),
    accountId: input.accountId,
    displayName: input.displayName,
    ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
    ...(input.connectedByUserId ? { connectedByUserId: input.connectedByUserId } : {}),
    status: input.status,
    createdAt: existingAccount?.createdAt || timestamp,
    updatedAt: timestamp,
  };

  await getDb().runTransaction(async (transaction) => {
    const retired = await transaction.get(getDb().collection("linkedinRetiredAccounts").doc(retiredAccountKey(input.accountId)));
    if (retired.exists) throw new Error("This LinkedIn connection has been replaced. Refresh and try again.");
    let sessionWrite: { ref: FirebaseFirestore.DocumentReference; value: StoredLinkedInSession } | undefined;
    if (input.ownSession) {
      if (!isOwnLinkedInId(input.accountId) || input.ownSession.accountId !== input.accountId || memberIdFromOwnAccountId(input.accountId) !== input.ownSession.memberId) {
        throw new Error("LinkedIn session does not match the account.");
      }
      const sessionRef = getDb().collection("linkedinSessions").doc(input.accountId);
      const sessionSnap = await transaction.get(sessionRef);
      const stored = ownSessionDocument({
        ...input.ownSession, displayName: input.displayName,
      }, sessionSnap.data() as StoredLinkedInSession | undefined);
      sessionWrite = { ref: sessionRef, value: stored };
    }
    let seatLock: FirebaseFirestore.DocumentReference | undefined;
    if (existingAccount?.status !== "connected" && input.status === "connected") {
      seatLock = getDb().collection("linkedinSeatLocks").doc(workspace.ownerId || workspace.id);
      await transaction.get(seatLock);
      const connectedIds = new Set<string>();
      for (const ids of chunkIds(allowedWorkspaceIds)) {
        const rows = await transaction.get(collection<LinkedInAccount>("linkedinAccounts").where("workspaceId", "in", ids).where("status", "==", "connected"));
        for (const doc of rows.docs) if (doc.data().accountId !== input.accountId) connectedIds.add(doc.data().accountId);
      }
      if (connectedIds.size >= limit) throw new Error(`Your current plan supports up to ${limit} LinkedIn account${limit === 1 ? "" : "s"}.`);
    }
    if (seatLock) transaction.set(seatLock, { updatedAt: timestamp });
    if (sessionWrite) transaction.set(sessionWrite.ref, sessionWrite.value);
    transaction.set(accountRef, account, { merge: true });
  });
  if (input.ownSession) invalidateOwnSession(input.accountId);
  return account;
}

export async function disconnectLinkedInAccount(workspaceId: string, linkedInAccountId?: string) {
  const account = await getLinkedInAccountForWorkspace(workspaceId, linkedInAccountId);
  if (!account) return null;

  const timestamp = nowIso();
  await collection<LinkedInAccount>("linkedinAccounts").doc(account.id).set(
    {
      status: "disconnected",
      updatedAt: timestamp,
    },
    { merge: true },
  );

  return {
    ...account,
    status: "disconnected" as const,
    updatedAt: timestamp,
  };
}

export async function listAgents(workspaceId: string) {
  const snap = await collection<Agent>("agents").where("workspaceId", "==", workspaceId).get();
  return snap.docs.map((doc) => doc.data());
}

export async function listAgentsForWorkspaces(workspaceIds: string[]) {
  const snaps = await Promise.all(
    chunkIds(workspaceIds).map((chunk) =>
      collection<Agent>("agents").where("workspaceId", "in", chunk).get(),
    ),
  );
  return snaps.flatMap((snap) => snap.docs.map((doc) => doc.data()));
}

// Page gates only need existence; reading one doc keeps them off the full scan.
export async function hasAnyAgent(workspaceId: string) {
  const snap = await collection<Agent>("agents")
    .where("workspaceId", "==", workspaceId)
    .limit(1)
    .get();
  return !snap.empty;
}

export async function getAgent(workspaceId: string, agentId: string) {
  if (!agentId) return null;
  const snap = await collection<Agent>("agents").doc(agentId).get();
  const agent = snap.data();
  return agent && agent.workspaceId === workspaceId ? agent : null;
}

export async function getDueAgents(limit = 25) {
  const snap = await collection<Agent>("agents")
    .where("status", "in", ["active", "error", "running"])
    .get();
  return snap.docs
    .map((doc) => doc.data())
    .filter((agent) => agent.mode !== "outreach" && isAgentDueForRun(agent))
    .sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt))
    .slice(0, limit);
}

// An agent may not start without a complete targeting setup - every entry
// point (UI, agent API, MCP) funnels through createAgent/updateAgent, so this
// is the single gate. Partial setups produce network-biased, off-ICP leads.
function normalizeRunAtHour(hour: number | undefined) {
  if (hour === undefined || !Number.isFinite(hour)) return DEFAULT_AGENT_RUN_HOUR;
  return Math.min(23, Math.max(0, Math.trunc(hour)));
}

function assertAgentSetupComplete(input: CreateAgentInput) {
  if (input.mode === "outreach") return;

  const competitors = input.signalSources?.competitorUrls?.some((value) => value.trim());
  const founders = input.signalSources?.founderUrls?.some((value) => value.trim());
  // Steal Customers (or a create that forgot mode but still sent competitor
  // sources): no ICP form. Commenters are the pool; My Product fills the prompt.
  const isSteal =
    input.mode === "steal_customers" ||
    Boolean((competitors || founders) && !input.filters?.titles?.some((value) => value.trim()));

  if (isSteal) {
    const missing: string[] = [];
    if (!input.prompt?.trim()) missing.push("product profile context (prompt)");
    if (!competitors && !founders) {
      missing.push("competitor or founder/employee LinkedIn URLs");
    }
    if (missing.length) {
      throw new Error(
        `Steal Customers setup is incomplete. Fill in: ${missing.join(", ")}.`,
      );
    }
    return;
  }

  const missing: string[] = [];
  if (!input.prompt?.trim()) missing.push("prospect definition (prompt)");
  if (!input.filters?.titles?.some((value) => value.trim())) missing.push("job titles");
  if (!input.filters?.industries?.some((value) => value.trim())) missing.push("industries");
  if (!input.filters?.locations?.some((value) => value.trim())) missing.push("locations");
  if (!input.filters?.keywords?.some((value) => value.trim())) missing.push("keywords");

  if (missing.length) {
    throw new Error(
      `Agent setup is incomplete. Fill in: ${missing.join(", ")}. Every field is required before an agent can start.`,
    );
  }

  // A ticked signal with nothing to look for would run every day and find nobody.
  const triggers = cleanIntentSignalTriggers(input.signalSources?.triggers);
  if (triggers.length) {
    const problem = intentSignalSetupError({
      triggers,
      hiringRoles: input.signalSources?.hiringRoles || [],
      keywords: input.signalSources?.keywords || [],
      competitorUrls: input.signalSources?.competitorUrls || [],
      founderUrls: input.signalSources?.founderUrls || [],
    });
    if (problem) throw new Error(problem);
  }
}

function coerceAgentMode(input: CreateAgentInput): Agent["mode"] {
  if (input.mode === "outreach" || input.mode === "steal_customers") return input.mode;
  const competitors = input.signalSources?.competitorUrls?.some((value) => value.trim());
  const founders = input.signalSources?.founderUrls?.some((value) => value.trim());
  // Competitor/founder sources with no title ICP always mean Steal Customers.
  if ((competitors || founders) && !input.filters?.titles?.some((value) => value.trim())) {
    return "steal_customers";
  }
  return input.mode;
}

export async function createAgent(
  workspaceId: string,
  input: CreateAgentInput,
) {
  assertAgentSetupComplete(input);
  const mode = coerceAgentMode(input);
  const workspace = await getWorkspace(workspaceId);
  const agentLimit = entitlementsFor(workspace).limits.agents;
  await assertBelowPlanLimit(workspaceId, "agent", agentLimit);

  const group = await createOrGetGroup(workspaceId, input.targetGroupName, "Created by AI Agent");
  // Group ids are name-derived, so two agents with the same group name share a
  // bucket. A leads-only agent must never land on a group that already has
  // (or will get) outreach, and a full agent must never reuse a leads-only
  // group's bucket - enrollNewLeadsInCampaign would otherwise message people
  // the user only asked to have found.
  await assertAgentMayUseGroup(workspaceId, group, Boolean(input.leadsOnly));
  const timestamp = nowIso();
  const ref = collection<Agent>("agents").doc();
  const agent: Agent = {
    id: ref.id,
    workspaceId,
    name: input.name || input.targetGroupName,
    // Spread conditionally: Firestore rejects undefined values outright.
    ...(input.linkedInAccountId ? { linkedInAccountId: input.linkedInAccountId } : {}),
    mode,
    ...(input.leadsOnly ? { leadsOnly: true } : {}),
    prompt: input.prompt,
    filters: input.filters,
    signalSources: withDefaultSignalSources(input.signalSources),
    // Setup no longer asks when to look for leads: the agent starts working the
    // moment it is created and repeats at that time every day. nextRunAt is now
    // so the next automation tick picks it up instead of leaving the user in
    // front of an empty lead group until some scheduled hour.
    runAnchorAt: timestamp,
    targetGroupId: group.id,
    targetGroupName: group.name,
    status: "active",
    nextRunAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  await ref.set(agent);

  // Concurrent creates can both pass the pre-check. Re-count after write and
  // roll back the excess so plan limits stay hard even under parallel submits.
  if (Number.isFinite(agentLimit)) {
    const size = await countPlanResource(workspaceId, "agent", agentLimit + 1);
    if (size > agentLimit) {
      await ref.delete();
      throw new Error(limitMessage("agent", agentLimit));
    }
  }

  await capturePostHogEvent({
    event: "agent_activated",
    distinctId: workspaceId,
    insertId: `agent_activated:${agent.id}`,
    properties: {
      agent_id: agent.id,
      mode: agent.mode,
      leads_only: Boolean(agent.leadsOnly),
    },
  });

  return agent;
}

export async function updateAgent(
  workspaceId: string,
  agentId: string,
  input: CreateAgentInput,
) {
  assertAgentSetupComplete(input);
  const mode = coerceAgentMode(input);
  const ref = collection<Agent>("agents").doc(agentId);
  const snap = await ref.get();
  const agent = snap.data();

  if (!agent || agent.workspaceId !== workspaceId) {
    throw new Error("Agent not found.");
  }

  const group =
    input.targetGroupName && input.targetGroupName !== agent.targetGroupName
      ? await renameGroup(workspaceId, agent.targetGroupId, input.targetGroupName)
      : { id: agent.targetGroupId, name: agent.targetGroupName };

  // Editing an agent never moves its daily run. nextRunAt used to be reset to
  // now on every save, so tweaking job titles at 11pm permanently moved
  // discovery to 11pm; the schedule now comes from creation time alone (or,
  // for older agents, the hour their owner picked back when setup asked).
  const patch: Partial<Agent> = {
    name: input.name || input.targetGroupName || agent.name,
    // Spread conditionally: Firestore rejects undefined values, and an update
    // without a selection should keep the agent's current account.
    ...(input.linkedInAccountId ? { linkedInAccountId: input.linkedInAccountId } : {}),
    mode,
    // Only ever set here, never cleared: re-preparing a leads-only agent must
    // not drop the flag. Clearing is explicit via allowOutreachOnAgent.
    ...(input.leadsOnly ? { leadsOnly: true } : {}),
    prompt: input.prompt,
    filters: input.filters,
    signalSources: withDefaultSignalSources(input.signalSources),
    targetGroupId: group.id,
    targetGroupName: group.name,
    status: agent.status === "paused" ? "paused" : "active",
    runStartedAt: FieldValue.delete() as unknown as string,
    updatedAt: nowIso(),
  };

  await ref.update(patch);
  return { ...agent, ...patch } as Agent;
}

// The UI can launch a second outreach agent. MCP/API attach outreach to the
// same finder when asked, so the leads-only lock has to come off first or
// createCampaign refuses the group.
export async function allowOutreachOnAgent(workspaceId: string, agentId: string) {
  const ref = collection<Agent>("agents").doc(agentId);
  const snap = await ref.get();
  const agent = snap.data();
  if (!agent || agent.workspaceId !== workspaceId) {
    throw new Error("Agent not found.");
  }
  if (!agent.leadsOnly) return agent;

  const timestamp = nowIso();
  await ref.update({
    leadsOnly: FieldValue.delete(),
    updatedAt: timestamp,
  });
  const { leadsOnly: _removed, ...rest } = agent;
  return { ...rest, updatedAt: timestamp } as Agent;
}

// The agent card's "Leads only" switch. Turning it on skips assertAgentMayUseGroup
// on purpose: an existing full agent always has a campaign on its group, which
// that check exists to refuse. It is safe anyway because the send paths key on
// the lead's source agent (isSourcedByLeadsOnlyAgent), not on the group, so the
// agent's leads stop being contacted in every group on the next tick.
export async function setAgentLeadsOnly(
  workspaceId: string,
  agentId: string,
  leadsOnly: boolean,
) {
  if (!leadsOnly) return allowOutreachOnAgent(workspaceId, agentId);

  const ref = collection<Agent>("agents").doc(agentId);
  const snap = await ref.get();
  const agent = snap.data();
  if (!agent || agent.workspaceId !== workspaceId) {
    throw new Error("Agent not found.");
  }
  if (agent.mode === "outreach") {
    throw new Error("Outreach-only agents do not find leads, so they cannot be leads only.");
  }
  if (agent.leadsOnly) return agent;

  const patch = { leadsOnly: true, updatedAt: nowIso() };
  await ref.update(patch);
  return { ...agent, ...patch } as Agent;
}

// Tomorrow's occurrence of the agent's daily discovery time: the wall-clock
// time it was created at, or - for agents from when setup asked for one - the
// hour their owner picked. Falls back to the old "+24h from the last slot"
// arithmetic if the workspace can't be read, so a transient Firestore error can
// never leave nextRunAt in the past (which would keep the agent due on every
// tick).
async function nextAgentSlot(agent: Agent) {
  try {
    const workspace = await getWorkspace(agent.workspaceId);
    return agent.runAnchorAt
      ? nextAnchoredAgentRunAt(agent.runAnchorAt, workspace.timezone)
      : nextLocalAgentRunAt(normalizeRunAtHour(agent.runAtHour), workspace.timezone);
  } catch {
    return nextDailyAgentRunAt(agent.nextRunAt);
  }
}

// The agent's daily slot on the workspace's next local day. Used once the daily
// lead filter cap is spent: a slot later today would only wake the agent to
// find the cap still used up, and the cap resets at local midnight.
export async function nextDayAgentSlot(agent: Agent) {
  try {
    const { timezone } = await getWorkspace(agent.workspaceId);
    const local = zonedParts(timezone, Date.now());
    const midnight = zonedTimeToUtc(timezone, {
      year: local.year,
      month: local.month,
      day: local.day + 1,
    });
    // One millisecond early so a slot at exactly 00:00 still lands tomorrow.
    const from = midnight - 1;
    return agent.runAnchorAt
      ? nextAnchoredAgentRunAt(agent.runAnchorAt, timezone, from)
      : nextLocalAgentRunAt(normalizeRunAtHour(agent.runAtHour), timezone, from);
  } catch {
    return nextDailyAgentRunAt(agent.nextRunAt);
  }
}

// Firestore update() throws NOT_FOUND (code 5) when the doc is gone. Agents can
// be deleted mid-tick (user deletes while discovery is still running, or the
// cascade finishes after getDueAgents already returned the row). Lifecycle
// writes must no-op rather than fail the whole agent phase and spam logs.
function isNotFoundError(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: number | string }).code;
  const message = (error as { message?: string }).message || "";
  return code === 5 || code === "5" || /NOT_FOUND|No document to update/i.test(message);
}

async function updateAgentDoc(agentId: string, patch: Record<string, unknown>): Promise<boolean> {
  try {
    await collection<Agent>("agents").doc(agentId).update(patch);
    return true;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw error;
  }
}

export async function markAgentRun(
  agent: Agent,
  ok: boolean,
  options?: { nextRunAt?: string },
) {
  return updateAgentDoc(agent.id, {
    status: ok ? "active" : "error",
    lastRunAt: nowIso(),
    runStartedAt: FieldValue.delete(),
    nextRunAt: options?.nextRunAt || (await nextAgentSlot(agent)),
    updatedAt: nowIso(),
  });
}

// Push an agent's next run to its next daily slot without recording a run or
// changing its status - for agents the tick skips (e.g. workspace without an
// active subscription). Leaving nextRunAt in the past keeps the agent due on
// every tick, re-reading its workspace forever for nothing.
export async function deferAgentRun(agent: Agent) {
  return updateAgentDoc(agent.id, {
    nextRunAt: await nextAgentSlot(agent),
    updatedAt: nowIso(),
  });
}

// Claims the run. The tick releases its lock once sends finish while
// discovery keeps going, so a later tick can run an agent that this tick's
// (now stale) due list still holds. Re-checking inside a transaction means
// only one of them starts it. False = gone, paused, or already run/running.
export async function markAgentStarted(agent: Agent) {
  const ref = collection<Agent>("agents").doc(agent.id);
  return getDb().runTransaction(async (transaction) => {
    const current = (await transaction.get(ref)).data();
    if (!current || !canClaimAgentRun(current)) return false;
    transaction.update(ref, {
      status: "running",
      runStartedAt: nowIso(),
      updatedAt: nowIso(),
    });
    return true;
  });
}

export async function updateAgentPeopleEngineCursor(agentId: string, sourceKey: string) {
  return updateAgentDoc(agentId, {
    peopleEngineCursor: {
      sourceKey,
      updatedAt: nowIso(),
    },
    updatedAt: nowIso(),
  });
}

export async function pauseAgent(workspaceId: string, agentId: string) {
  const ref = collection<Agent>("agents").doc(agentId);
  const snap = await ref.get();
  const agent = snap.data();

  if (!agent || agent.workspaceId !== workspaceId) {
    throw new Error("Agent not found.");
  }

  await ref.update({
    status: "paused",
    runStartedAt: FieldValue.delete(),
    updatedAt: nowIso(),
  });

  await capturePostHogEvent({
    event: "agent_paused",
    distinctId: workspaceId,
    properties: { agent_id: agentId },
  });
}

export async function resumeAgent(workspaceId: string, agentId: string) {
  const ref = collection<Agent>("agents").doc(agentId);
  const snap = await ref.get();
  const agent = snap.data();

  if (!agent || agent.workspaceId !== workspaceId) {
    throw new Error("Agent not found.");
  }

  // Resume deliberately runs once straight away - the user just pressed
  // Resume and expects to see activity. Unlike the old updateAgent behaviour
  // this is not a permanent re-anchor: markAgentRun snaps the following run
  // back to the agent's chosen local hour.
  // Clears error status the same way as paused: a failed discovery run must
  // not trap the agent forever when the user hits resume.
  await ref.update({
    status: "active",
    runStartedAt: FieldValue.delete(),
    nextRunAt: nowIso(),
    updatedAt: nowIso(),
  });

  await capturePostHogEvent({
    event: "agent_activated",
    distinctId: workspaceId,
    properties: { agent_id: agentId, source: "resume" },
  });
  // Mirrors the tick: pause parks the enrollments of every lead this agent
  // sourced, leads-only included, so resume has to wake them or they idle for
  // the full 24-hour pause defer. Enrollments a leads-only agent must never
  // drive (its own group) are stopped outright by the tick, not parked, so
  // waking cannot re-queue those.
  //
  // Never fail the resume itself if enrollment wake fails: the agent is
  // already active and due. A large campaignEnrollments scan can time out or
  // hit transient Firestore errors; that must not surface as "resume failed"
  // and flip the UI back to Error/Paused.
  try {
    await wakeAgentPausedEnrollments(workspaceId, agent);
  } catch (error) {
    console.error(
      `[data] resumeAgent wake enrollments failed for ${agentId}:`,
      error instanceof Error ? error.message : error,
    );
  }
}

// The tick parks enrollments of a paused agent's leads a day out (marked with
// pausedDeferredAt, like a paused campaign's), so resume must pull them back
// into the due window or the agent's outreach sits idle for up to a day.
// Waking an enrollment whose campaign is itself paused is harmless: the next
// tick re-parks it.
async function wakeAgentPausedEnrollments(workspaceId: string, agent: Agent) {
  const leads = await listLeads(workspaceId, agent.targetGroupId, 5000);
  const leadIds = new Set(
    leads.filter((lead) => lead.sourceAgentId === agent.id).map((lead) => lead.id),
  );
  if (leadIds.size === 0) return 0;

  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .get();
  const parked = snap.docs.filter((doc) => {
    const enrollment = doc.data();
    return Boolean(enrollment.pausedDeferredAt) && leadIds.has(enrollment.leadId);
  });

  const now = nowIso();
  for (let index = 0; index < parked.length; index += 450) {
    const batch = getDb().batch();
    parked.slice(index, index + 450).forEach((doc) =>
      batch.update(doc.ref, {
        nextActionAt: now,
        pausedDeferredAt: FieldValue.delete(),
        updatedAt: now,
      }),
    );
    await batch.commit();
  }
  return parked.length;
}

// Deleting an agent removes everything it drives, permanently: outreach to
// every lead it sourced stops (in whatever campaign it sits), and its lead
// group plus the campaigns contacting that group are deleted. If another
// agent still feeds the same group, the group and its campaigns belong to
// that agent and are kept. Otherwise deleteGroup permanently removes the
// group's leads and related outreach rows.
export async function deleteAgent(workspaceId: string, agentId: string) {
  const ref = collection<Agent>("agents").doc(agentId);
  const snap = await ref.get();
  const agent = snap.data();

  if (!agent || agent.workspaceId !== workspaceId) {
    throw new Error("Agent not found.");
  }

  // Pause before anything else so a tick running mid-delete can't start new
  // sends for this agent's leads while the cascade below is still writing.
  await ref.update({
    status: "paused",
    runStartedAt: FieldValue.delete(),
    updatedAt: nowIso(),
  });
  await stopEnrollmentsForAgentLeads(workspaceId, agentId);
  await ref.delete();
  await collection("discoveryBacklog").doc(agentId).delete();
  await collection("leadRejections").doc(agentId).delete();

  const groupStillFed = (await listAgents(workspaceId)).some(
    (other) => other.id !== agentId && other.targetGroupId === agent.targetGroupId,
  );
  if (groupStillFed) return;

  const campaigns = await listCampaigns(workspaceId);
  for (const campaign of campaigns) {
    if (campaign.groupId === agent.targetGroupId) {
      await deleteCampaign(workspaceId, campaign.id);
    }
  }
  await deleteGroup(workspaceId, agent.targetGroupId);
}

// A deleted agent must leave no outreach behind. Stop every non-stopped
// enrollment of the leads it sourced - including "replied" ones, which the
// unibox webhook would otherwise re-arm into another AI reply when the lead
// writes back.
async function stopEnrollmentsForAgentLeads(workspaceId: string, agentId: string) {
  const leads = await listLeads(workspaceId, undefined, 5000);
  const leadIds = new Set(
    leads.filter((lead) => lead.sourceAgentId === agentId).map((lead) => lead.id),
  );
  if (leadIds.size === 0) return 0;

  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .get();
  const live = snap.docs.filter((doc) => {
    const enrollment = doc.data();
    return leadIds.has(enrollment.leadId) && enrollment.status !== "stopped";
  });

  const now = nowIso();
  for (let index = 0; index < live.length; index += 450) {
    const batch = getDb().batch();
    live.slice(index, index + 450).forEach((doc) =>
      batch.update(doc.ref, {
        status: "stopped",
        pendingAction: FieldValue.delete(),
        pausedDeferredAt: FieldValue.delete(),
        lastError: "The agent that sourced this lead was deleted; outreach stopped.",
        updatedAt: now,
      }),
    );
    await batch.commit();
  }
  return live.length;
}

export async function listGroups(workspaceId: string) {
  const snap = await collection<Group>("groups").where("workspaceId", "==", workspaceId).get();
  return snap.docs.map((doc) => doc.data());
}

export async function createOrGetGroup(workspaceId: string, name: string, description: string) {
  const normalized = cleanId(name) || "leads";
  const id = `${workspaceId}-${normalized}`;
  const ref = collection<Group>("groups").doc(id);
  const existing = await ref.get();
  if (existing.exists) return existing.data() as Group;

  const timestamp = nowIso();
  const group: Group = {
    id,
    workspaceId,
    name: name.trim(),
    description,
    leadCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  await ref.set(group);
  return group;
}

// Renames an agent's existing target group in place - keeps the group id, its
// leads, and any campaign attached to it. Used on agent edit so renaming the
// target does NOT orphan prior leads into a brand-new group. Falls back to
// creating a group only if the expected one is missing.
export async function renameGroup(workspaceId: string, groupId: string, name: string) {
  const ref = collection<Group>("groups").doc(groupId);
  const snap = await ref.get();
  const group = snap.data();

  if (!group || group.workspaceId !== workspaceId) {
    return createOrGetGroup(workspaceId, name, "Created by AI Agent");
  }

  const trimmed = name.trim();
  await ref.update({ name: trimmed, updatedAt: nowIso() });
  return { ...group, name: trimmed };
}

/** Commit deletes/updates in chunks of 450 (Firestore batch max is 500). */
async function commitInBatches(
  refs: FirebaseFirestore.DocumentReference[],
  apply: (batch: FirebaseFirestore.WriteBatch, ref: FirebaseFirestore.DocumentReference) => void,
) {
  for (let index = 0; index < refs.length; index += 450) {
    const batch = getDb().batch();
    refs.slice(index, index + 450).forEach((ref) => apply(batch, ref));
    await batch.commit();
  }
}

// Permanently delete leads in a group and their enrollments, conversations,
// and discovery signals. Used when a lead group is removed so nothing about
// those people stays in the workspace (no orphaned groupIds-only rows).
async function deleteLeadsBelongingToGroup(workspaceId: string, groupId: string) {
  const leads = await listLeads(workspaceId, groupId);
  if (!leads.length) return 0;

  const leadIds = leads.map((lead) => lead.id);
  const leadIdSet = new Set(leadIds);

  // Enrollments are keyed by campaign+lead; scan workspace and drop matches.
  const enrollmentSnap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .get();
  const enrollmentDocs = enrollmentSnap.docs.filter((doc) =>
    leadIdSet.has(doc.data().leadId),
  );
  const enrollments = enrollmentDocs.map((doc) => doc.data());

  // Conversations use `${workspaceId}-${leadId}`.
  const conversationRefs = leadIds.map((leadId) =>
    collection<Conversation>("conversations").doc(`${workspaceId}-${leadId}`),
  );
  const conversationSnaps = await Promise.all(conversationRefs.map((ref) => ref.get()));
  const conversations = conversationSnaps
    .map((snap) => snap.data())
    .filter((conversation): conversation is Conversation => Boolean(conversation));

  // Freeze this cohort's contribution into durable activity days BEFORE deletes
  // so the Activity Overview chart keeps history after agents are removed.
  await persistActivityTotals(
    workspaceId,
    buildActivityTotalsFromLive({ leads, enrollments, conversations }),
  ).catch((error) => {
    console.error(
      "[data] failed to snapshot activity before lead delete:",
      error instanceof Error ? error.message : error,
    );
  });

  await commitInBatches(
    enrollmentDocs.map((doc) => doc.ref),
    (batch, ref) => batch.delete(ref),
  );
  await commitInBatches(conversationRefs, (batch, ref) => batch.delete(ref));
  for (const ids of chunkIds(leadIds)) {
    const events = await getDb().collection(OUTREACH_COLLECTION)
      .where("leadKey", "in", ids.map((id) => outreachLeadKey(workspaceId, id)))
      .select().get();
    await commitInBatches(events.docs.map((doc) => doc.ref), (batch, ref) => batch.delete(ref));
  }

  // Discovery signals are tagged with the group's id.
  try {
    const signalSnap = await collection<LeadSignal>("leadSignals")
      .where("workspaceId", "==", workspaceId)
      .where("groupId", "==", groupId)
      .get();
    await commitInBatches(
      signalSnap.docs.map((doc) => doc.ref),
      (batch, ref) => batch.delete(ref),
    );
  } catch (error) {
    // Missing composite index must not block group delete; leads still go.
    console.error(
      "[data] deleteLeadsBelongingToGroup leadSignals cleanup failed:",
      error instanceof Error ? error.message : error,
    );
  }

  await commitInBatches(
    leadIds.map((id) => collection<Lead>("leads").doc(id)),
    (batch, ref) => batch.delete(ref),
  );

  return leads.length;
}

export async function deleteGroup(workspaceId: string, groupId: string) {
  const ref = collection<Group>("groups").doc(groupId);
  const snap = await ref.get();
  const group = snap.data();

  if (!group || group.workspaceId !== workspaceId) {
    throw new Error("Lead group not found.");
  }

  const [agents, campaigns] = await Promise.all([
    listAgents(workspaceId),
    listCampaigns(workspaceId),
  ]);
  if (agents.some((agent) => agent.targetGroupId === groupId)) {
    throw new Error("Delete or reassign the agent connected to this lead group first.");
  }
  if (campaigns.some((campaign) => campaign.groupId === groupId)) {
    throw new Error("Delete or reassign the campaign connected to this lead group first.");
  }

  await deleteLeadsBelongingToGroup(workspaceId, groupId);
  await ref.delete();
}

export async function listLeads(workspaceId: string, groupId?: string, limit?: number) {
  let query: FirebaseFirestore.Query<Lead> = collection<Lead>("leads").where(
    "workspaceId",
    "==",
    workspaceId,
  );
  if (groupId) query = query.where("groupIds", "array-contains", groupId);
  // No default page size: the Leads UI and group delete must see every lead.
  // Callers that need a bound can still pass limit.
  if (limit != null && Number.isFinite(limit) && limit > 0) {
    query = query.limit(limit);
  }
  const snap = await query.get();
  return snap.docs.map((doc) => doc.data());
}

// Leads of every workspace saved at or after `since`. Every lead write stamps
// updatedAt, so this is how the tick sees new and changed leads without
// reading whole groups. One field, so the automatic index serves it.
export async function listLeadsUpdatedSince(since: string) {
  const snap = await collection<Lead>("leads").where("updatedAt", ">=", since).get();
  return snap.docs.map((doc) => doc.data());
}

export async function listLeadPreviews(
  workspaceId: string,
  groupId?: string,
  // No default cap. A 500-page left Steal Customers groups half-empty on
  // Leads once a workspace grew large; load every preview for the UI.
  limit?: number,
): Promise<LeadPreview[]> {
  let query: FirebaseFirestore.Query<Lead> = collection<Lead>("leads").where(
    "workspaceId",
    "==",
    workspaceId,
  );
  if (groupId) query = query.where("groupIds", "array-contains", groupId);
  let projected = query.select(
    "id",
    "groupIds",
    "linkedInUrl",
    "avatarUrl",
    "name",
    "title",
    "company",
    "location",
    // summary and scoreReasons stay off the list: they were ~40% of its bytes
    // and only the CSV export reads them (exportLeadGroupCsvAction).
    "fitScore",
    "intent",
    "signalType",
    "signalText",
    "signalUrl",
    "signalObservedAt",
    "leadReason",
    "engagementContext",
    "sourceAgentId",
    "outreachStatus",
    "createdAt",
    "updatedAt",
  );
  if (limit != null && Number.isFinite(limit) && limit > 0) {
    projected = projected.limit(limit);
  }
  const snap = await projected.get();
  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }) as LeadPreview);
}

// Resolve specific leads by id in batches. List views load the full workspace
// set; this still exists for activity rows that only have a lead id.
export async function getLeadsByIds(workspaceId: string, ids: string[]): Promise<Lead[]> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return [];

  const leadsCollection = collection<Lead>("leads");
  const out: Lead[] = [];
  for (let i = 0; i < unique.length; i += 300) {
    const refs = unique.slice(i, i + 300).map((id) => leadsCollection.doc(id));
    const snaps = await getDb().getAll(...refs);
    for (const snap of snaps) {
      const data = snap.data() as Lead | undefined;
      // Guard against cross-workspace reads if an id is ever spoofed upstream.
      if (data && data.workspaceId === workspaceId) out.push(data);
    }
  }
  return out;
}

// Every lead one agent sourced. Equality on both fields merges the automatic
// single-field indexes, so no composite index is needed.
export async function listAgentLeads(workspaceId: string, agentId: string): Promise<Lead[]> {
  const snap = await collection<Lead>("leads")
    .where("workspaceId", "==", workspaceId)
    .where("sourceAgentId", "==", agentId)
    .get();
  return snap.docs.map((doc) => doc.data());
}

// Lightweight projection used for agent metrics. Selecting a single field makes
// this ~2-3x faster than listLeads because it avoids transferring full lead
// documents (which dominates the agents page load; see agents/page.tsx).
export async function listLeadAgentRefs(
  workspaceId: string,
  // Every lead has to come back: the Agents page attributes outreach by
  // sourceAgentId, so a truncated page silently drops those leads from each
  // agent's Contacted/Accepted/Messaged/Replied counts.
  limit?: number,
): Promise<LeadAgentRef[]> {
  let query: FirebaseFirestore.Query = collection<Lead>("leads")
    .where("workspaceId", "==", workspaceId)
    .select("sourceAgentId", "outreachStatus");
  if (limit != null && Number.isFinite(limit) && limit > 0) {
    query = query.limit(limit);
  }
  const snap = await query.get();
  return snap.docs.map((doc) => ({
    id: doc.id,
    sourceAgentId: (doc.data() as Partial<Lead>).sourceAgentId,
    outreachStatus: (doc.data() as Partial<Lead>).outreachStatus,
  }));
}

function looksLikeLinkedInProviderId(id: string | undefined): id is string {
  // LinkedIn account types do not share one stable provider-id prefix. The
  // workspace-scoped exact query is the safety boundary.
  return Boolean(id?.trim());
}

function linkedInPathIdentifier(value?: string) {
  const normalized = normalizeLinkedInProfileUrl(value);
  if (!normalized) return "";
  const parts = normalized.split("/").filter(Boolean);
  return parts[parts.length - 1] || "";
}

export async function findLeadForWorkspace(input: {
  workspaceId: string;
  leadId?: string;
  linkedInUrl?: string;
  providerProfileId?: string;
  publicIdentifier?: string;
}) {
  if (input.leadId) {
    const snap = await collection<Lead>("leads").doc(input.leadId).get();
    const lead = snap.data();
    if (lead?.workspaceId === input.workspaceId) return lead;
  }

  const providerProfileId = input.providerProfileId?.trim();
  const urlIdentifier = linkedInPathIdentifier(input.linkedInUrl);
  const publicIdentifier = input.publicIdentifier?.trim();
  const providerCandidates = [
    ...new Set(
      [providerProfileId, urlIdentifier, publicIdentifier].filter((id) =>
        looksLikeLinkedInProviderId(id),
      ),
    ),
  ];

  for (const id of providerCandidates) {
    const snap = await collection<Lead>("leads")
      .where("workspaceId", "==", input.workspaceId)
      .where("providerProfileId", "==", id)
      .limit(1)
      .get();
    if (snap.docs[0]) return snap.docs[0].data();
  }

  const linkedInCandidates = [
    ...new Set(
      [
        normalizeLinkedInProfileUrl(input.linkedInUrl),
        publicIdentifier
          ? normalizeLinkedInProfileUrl(`https://www.linkedin.com/in/${publicIdentifier}`)
          : "",
        providerProfileId
          ? normalizeLinkedInProfileUrl(`https://www.linkedin.com/in/${providerProfileId}`)
          : "",
      ].filter(Boolean),
    ),
  ];

  for (const linkedInUrl of linkedInCandidates) {
    const snap = await collection<Lead>("leads")
      .where("workspaceId", "==", input.workspaceId)
      .where("linkedInUrl", "==", linkedInUrl)
      .limit(1)
      .get();
    if (snap.docs[0]) return snap.docs[0].data();
  }

  return null;
}

// The Firestore document id upsertLead will use for this lead. Exported so
// discovery paths can check "do we already have this person" before spending
// an AI scoring call on a search result.
export function leadDocId(workspaceId: string, lead: Partial<Lead>) {
  const linkedInUrl = normalizeLinkedInProfileUrl(lead.linkedInUrl) || "";
  const identity =
    linkedInUrl ||
    lead.providerProfileId ||
    [lead.name, lead.title, lead.company].filter(Boolean).join("|") ||
    lead.name ||
    "lead";
  return `${workspaceId}-${cleanId(identity)}`;
}

export async function upsertLead(workspaceId: string, groupId: string, lead: Partial<Lead>, agent?: Agent) {
  const linkedInUrl = normalizeLinkedInProfileUrl(lead.linkedInUrl) || "";
  let id = leadDocId(workspaceId, lead);
  if (lead.providerProfileId || linkedInUrl) {
    const identityMatch = looksLikeLinkedInProviderId(lead.providerProfileId)
      ? await collection<Lead>("leads")
          .where("workspaceId", "==", workspaceId)
          .where("providerProfileId", "==", lead.providerProfileId)
          .limit(1)
          .get()
      : null;
    const urlMatch =
      identityMatch?.docs[0] || !linkedInUrl
        ? null
        : await collection<Lead>("leads")
            .where("workspaceId", "==", workspaceId)
            .where("linkedInUrl", "==", linkedInUrl)
            .limit(1)
            .get();
    if (identityMatch?.docs[0]) id = identityMatch.docs[0].id;
    else if (urlMatch?.docs[0]) id = urlMatch.docs[0].id;
  }
  const ref = collection<Lead>("leads").doc(id);
  const groupRef = collection<Group>("groups").doc(groupId);
  let created = false;

  const result = await getDb().runTransaction(async (transaction) => {
    created = false;
    const existing = await transaction.get(ref);
    const timestamp = nowIso();

    if (existing.exists) {
      const existingLead = existing.data() as Lead;
      const existingGroupIds = existingLead.groupIds || [];
      const alreadyInGroup = existingGroupIds.includes(groupId);

      // The first discovery owns this person in the workspace. Another agent
      // must not add a second group or replace the original profile evidence.
      if ((existingGroupIds.length && !alreadyInGroup) ||
          (lead.sourceAgentId && existingLead.sourceAgentId &&
           lead.sourceAgentId !== existingLead.sourceAgentId)) {
        return existingLead;
      }

      // Never let a re-discovery overwrite the outreach status of a lead that's
      // already being worked (invited/messaged/replied/stopped). Re-applying the
      // discovery default ("new") would reset history and re-contact someone
      // mid-sequence. Status transitions go through updateLead, not upsertLead.
      const leadFields = { ...lead };
      delete leadFields.outreachStatus;
      // First finder keeps ownership. A later leads-only re-discovery used to
      // steal sourceAgentId, so Actions / agent metrics attributed connect and
      // message work to an agent that is only allowed to find leads.
      if (existingLead.sourceAgentId) {
        delete leadFields.sourceAgentId;
      }
      // A later pass without a photo must not wipe one we already stored.
      const nextAvatarUrl = httpsAvatarUrl(leadFields.avatarUrl);
      if (nextAvatarUrl) leadFields.avatarUrl = nextAvatarUrl;
      else delete leadFields.avatarUrl;

      transaction.update(ref, omitUndefined({
        ...leadFields,
        groupIds: FieldValue.arrayUnion(groupId),
        updatedAt: timestamp,
      }));

      if (!alreadyInGroup) {
        transaction.update(groupRef, {
          leadCount: FieldValue.increment(1),
          updatedAt: timestamp,
        });
      }

      return {
        ...existingLead,
        ...leadFields,
        id,
        groupIds: alreadyInGroup ? existingGroupIds : [...existingGroupIds, groupId],
      };
    }

    created = true;
    const next = omitUndefined({
      id,
      workspaceId,
      groupIds: [groupId],
      linkedInUrl,
      providerProfileId: lead.providerProfileId,
      avatarUrl: httpsAvatarUrl(lead.avatarUrl),
      name: lead.name || "Unknown lead",
      title: lead.title || "",
      company: lead.company || "",
      location: lead.location || "",
      summary: lead.summary || "",
      profileContext: lead.profileContext,
      fitScore: lead.fitScore || 0,
      intent: lead.intent,
      scoreReasons: lead.scoreReasons || [],
      signalType: lead.signalType,
      signalSource: lead.signalSource,
      signalText: lead.signalText,
      signalUrl: lead.signalUrl,
      signalObservedAt: lead.signalObservedAt,
      leadReason: lead.leadReason,
      engagementContext: lead.engagementContext,
      linkedinActivityAt: lead.linkedinActivityAt,
      linkedinActivitySource: lead.linkedinActivitySource,
      sourceAgentId: lead.sourceAgentId,
      outreachStatus: lead.outreachStatus || "new",
      createdAt: timestamp,
      updatedAt: timestamp,
    }) as Lead;

    transaction.set(ref, next);
    transaction.update(groupRef, {
      leadCount: FieldValue.increment(1),
      updatedAt: timestamp,
    });
    return next;
  });
  if (created) {
    await recordOutreach({ kind: "discovered", workspaceId, leadId: result.id, lead: result, agent, at: result.createdAt });
    await recordActivityEvent(workspaceId, `lead-${result.id}`, "found", result.createdAt);
    await capturePostHogEvent({
      event: "lead_found",
      distinctId: workspaceId,
      insertId: `lead_found:${result.id}`,
      properties: {
        lead_id: result.id,
        source_agent_id: result.sourceAgentId,
      },
    });
  }
  queueLeadAvatarPersist(result.id, workspaceId, result.avatarUrl);
  return result;
}

export async function updateLead(workspaceId: string, id: string, patch: Partial<Lead>) {
  const ref = collection<Lead>("leads").doc(id);
  const safePatch = { ...patch };
  delete safePatch.id;
  delete safePatch.workspaceId;
  delete safePatch.createdAt;

  await getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const lead = snap.data();

    if (!lead || lead.workspaceId !== workspaceId) {
      throw new Error("Lead not found.");
    }

    transaction.update(ref, updatePatch({
      ...safePatch,
      workspaceId: lead.workspaceId,
      updatedAt: nowIso(),
    }));
  });
  queueLeadAvatarPersist(id, workspaceId, patch.avatarUrl);
}

export async function upsertLeadSignal(input: UpsertLeadSignalInput) {
  const timestamp = nowIso();
  const id = leadSignalId(input);
  const ref = collection<LeadSignal>("leadSignals").doc(id);
  const snap = await ref.get();
  const existing = snap.exists ? (snap.data() as LeadSignal) : null;
  const signal = omitUndefined({
    ...input,
    id,
    promotedToLead: input.promotedToLead ?? existing?.promotedToLead ?? false,
    createdAt: existing?.createdAt || timestamp,
    updatedAt: timestamp,
  }) as LeadSignal;

  await ref.set(signal, { merge: true });
  return { signal, isNew: !existing };
}

export async function markLeadSignalPromoted(
  signalId: string,
  input: { leadId: string; fitScore: number },
) {
  await collection<LeadSignal>("leadSignals").doc(signalId).set(
    {
      leadId: input.leadId,
      fitScore: input.fitScore,
      promotedToLead: true,
      updatedAt: nowIso(),
    },
    { merge: true },
  );
}

// Candidates a discovery run found but could not score because the workspace
// spent its daily lead filters. The agent's next run scores these first.
// Stored as one JSON string: candidates carry optional fields Firestore rejects
// as undefined, and the string length keeps the doc under Firestore's 1 MB.
const DISCOVERY_BACKLOG_MAX_CHARS = 800_000;

export async function saveDiscoveryBacklog(agent: Agent, candidates: unknown[]) {
  const kept: unknown[] = [];
  let size = 2;
  for (const candidate of candidates) {
    const length = JSON.stringify(candidate).length + 1;
    if (size + length > DISCOVERY_BACKLOG_MAX_CHARS) break;
    kept.push(candidate);
    size += length;
  }
  await collection("discoveryBacklog").doc(agent.id).set({
    workspaceId: agent.workspaceId,
    agentId: agent.id,
    candidatesJson: JSON.stringify(kept),
    savedAt: nowIso(),
  });
  return kept.length;
}

// Reads and clears the backlog. A run that hits the cap again saves whatever it
// still could not score, so taking it up front cannot drop work.
export async function takeDiscoveryBacklog<T>(agentId: string): Promise<T[]> {
  const ref = collection<{ candidatesJson?: string }>("discoveryBacklog").doc(agentId);
  const snap = await ref.get();
  if (!snap.exists) return [];
  await ref.delete();
  try {
    const parsed = JSON.parse(snap.data()?.candidatesJson || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Answers to intent signal web searches (src/lib/server/intent-signals.ts).
// They are public facts keyed by the question asked and hold no workspace
// data, so every agent asking the same question reuses one paid answer.
// expiresAt lets a Firestore TTL policy on this collection clear old answers.
export async function readSignalCache<T>(key: string, maxAgeMs: number): Promise<T | null> {
  const snap = await collection<{ json?: string; savedAt?: string }>("signalCache").doc(hashId(key)).get();
  const data = snap.data();
  if (!data?.json || !data.savedAt || Date.now() - Date.parse(data.savedAt) > maxAgeMs) return null;
  try {
    return JSON.parse(data.json) as T;
  } catch {
    return null;
  }
}

export async function writeSignalCache(key: string, value: unknown, maxAgeMs: number) {
  await collection("signalCache").doc(hashId(key)).set({
    key: key.slice(0, 300),
    json: JSON.stringify(value),
    savedAt: nowIso(),
    expiresAt: new Date(Date.now() + maxAgeMs),
  });
}

// People Jev rejected, one doc per agent mapping a hashed person identity to
// the question fingerprint it was rejected under. Read workspace-wide with no
// expiry (loadWorkspaceLeadRejections), so editing an agent does not re-judge.
type LeadRejectionEntry = { k: string; at: string };

function leadRejectionField(identity: string) {
  return hashId(identity).slice(0, 16);
}

// Honor rejections saved before workspace-wide history was introduced, across
// every agent and targeting fingerprint. Both discovery paths used different
// identity prefixes, so check their two legacy forms.
export async function loadWorkspaceLeadRejections(workspaceId: string) {
  const snapshot = await collection<{ entries?: Record<string, LeadRejectionEntry> }>("leadRejections")
    .where("workspaceId", "==", workspaceId).get();
  const rejected = new Set(snapshot.docs.flatMap((doc) => Object.keys(doc.data().entries || {})));
  return (identity: string) => {
    const personKey = identity.startsWith(`${workspaceId}-`)
      ? identity.slice(workspaceId.length + 1)
      : identity;
    return rejected.has(leadRejectionField(personKey)) ||
      rejected.has(leadRejectionField(`${workspaceId}-${personKey}`));
  };
}

// rejections maps person identity -> question fingerprint.
export async function saveLeadRejections(agent: Agent, rejections: Map<string, string>) {
  if (!rejections.size) return;
  const at = nowIso();
  await collection("leadRejections").doc(agent.id).set(
    {
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      entries: Object.fromEntries(
        [...rejections].map(([identity, k]) => [leadRejectionField(identity), { k, at }]),
      ),
    },
    { merge: true },
  );
}

export async function listCampaigns(workspaceId: string) {
  const snap = await collection<Campaign>("campaigns")
    .where("workspaceId", "==", workspaceId)
    .get();
  return snap.docs.map((doc) => doc.data());
}

export async function getCampaign(workspaceId: string, campaignId: string) {
  if (!campaignId) return null;
  const snap = await collection<Campaign>("campaigns").doc(campaignId).get();
  const campaign = snap.data();
  return campaign && campaign.workspaceId === workspaceId ? campaign : null;
}

// Provider sync (acceptances, replies) must keep dashboard state honest even
// when a campaign is paused. Pausing stops new sends; it must not freeze
// LinkedIn activity that already happened.
export async function getCampaignsForProviderSync(limit?: number) {
  let query: FirebaseFirestore.Query<Campaign> = collection<Campaign>("campaigns")
    .where("status", "in", ["active", "paused"]);
  if (limit != null && limit > 0) query = query.limit(limit);
  const snap = await query.get();
  return snap.docs.map((doc) => doc.data());
}

// Every campaign of the given workspaces, whatever its status. The tick reads
// campaigns through this with the paying workspaces only: a status query over
// all campaigns returned hundreds that belong to workspaces with no plan.
export async function listCampaignsForWorkspaces(workspaceIds: string[]) {
  const snaps = await Promise.all(
    chunkIds(workspaceIds).map((chunk) =>
      collection<Campaign>("campaigns").where("workspaceId", "in", chunk).get(),
    ),
  );
  return snaps.flatMap((snap) => snap.docs.map((doc) => doc.data()));
}

// Reuses listAgents rather than a targetGroupId query: agents are plan-limited
// to a handful per workspace, so the filter is cheap and needs no index.
async function assertGroupAllowsOutreach(workspaceId: string, groupId: string) {
  if (!groupId) return;
  const agents = await listAgents(workspaceId);
  const owner = agents.find(
    (agent) => agent.leadsOnly && agent.targetGroupId === groupId,
  );
  if (!owner) return;
  throw new Error(
    `The lead group "${owner.targetGroupName}" belongs to "${owner.name}", a leads-only agent set up to find leads without messaging them. Use a different lead group name for outreach, or delete that agent first.`,
  );
}

// createOrGetGroup reuses groups by normalized name. A leads-only agent sharing
// a group with a campaign (or a full agent that will create one) silently feeds
// people into outreach. Block that mix at agent creation.
async function assertAgentMayUseGroup(
  workspaceId: string,
  group: Pick<Group, "id" | "name">,
  leadsOnly: boolean,
) {
  if (!group.id) return;
  if (leadsOnly) {
    const [campaigns, agents] = await Promise.all([
      listCampaigns(workspaceId),
      listAgents(workspaceId),
    ]);
    if (campaigns.some((campaign) => campaign.groupId === group.id)) {
      throw new Error(
        `The lead group "${group.name}" already has outreach. Pick a different group name for a leads-only agent so those people are not messaged automatically.`,
      );
    }
    const fullOwner = agents.find(
      (agent) => agent.targetGroupId === group.id && !agent.leadsOnly,
    );
    if (fullOwner) {
      throw new Error(
        `The lead group "${group.name}" belongs to "${fullOwner.name}", which can run outreach. Pick a different group name for a leads-only agent.`,
      );
    }
    return;
  }
  await assertGroupAllowsOutreach(workspaceId, group.id);
}

// True when a leads-only agent sourced this lead: those people must never enter
// connect/message sequences. Deliberately group-independent - the check used to
// also require the campaign to sit on the agent's own group, which let a lead
// that belongs to a second group be invited and messaged by that group's
// campaign, exactly the outreach the user opted out of when picking "Only Lead".
export function isSourcedByLeadsOnlyAgent(
  lead: Pick<Lead, "sourceAgentId">,
  agents: Array<Pick<Agent, "id" | "leadsOnly">>,
) {
  if (!lead.sourceAgentId) return false;
  const source = agents.find((agent) => agent.id === lead.sourceAgentId);
  return Boolean(source?.leadsOnly);
}

export async function createCampaign(
  workspaceId: string,
  input: Omit<Campaign, "id" | "workspaceId" | "createdAt" | "updatedAt">,
) {
  // A leads-only agent's group must never gain a campaign: enrollNewLeadsInCampaign
  // sweeps in every lead in the group, so one campaign here silently messages
  // people the user asked only to have found. Two routes reach this - the
  // plan-limit resume flow in agents/new, and createOrGetGroup handing a new
  // agent the same group because the name matched - so the check lives at the
  // single choke point rather than on each caller.
  await assertGroupAllowsOutreach(workspaceId, input.groupId);

  const workspace = await getWorkspace(workspaceId);
  const campaignLimit = entitlementsFor(workspace).limits.campaigns;
  await assertBelowPlanLimit(workspaceId, "campaign", campaignLimit);

  const timestamp = nowIso();
  const generatedId = Math.floor(1000000000 + Math.random() * 9000000000).toString();
  const ref = collection<Campaign>("campaigns").doc(generatedId);
  const campaign: Campaign = {
    ...input,
    id: ref.id,
    workspaceId,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  await ref.set(omitUndefined(campaign));

  // Same post-write reconcile as createAgent: concurrent submits can both clear
  // the pre-check, so re-count and roll back the excess to keep the cap hard.
  if (Number.isFinite(campaignLimit)) {
    const size = await countPlanResource(workspaceId, "campaign", campaignLimit + 1);
    if (size > campaignLimit) {
      await ref.delete();
      throw new Error(limitMessage("campaign", campaignLimit));
    }
  }

  return campaign;
}

export async function updateCampaign(
  workspaceId: string,
  campaignId: string,
  patch: Partial<
    Pick<
      Campaign,
      | "name"
      | "status"
      | "steps"
      | "linkedInAccountId"
      | "senderAccountIds"
      | "replyHandling"
      | "bookingLink"
      | "sendWindow"
      | "notifyOnReply"
      | "messageTone"
      | "campaignGoal"
      | "writingInstructions"
      | "writingRulesEnabled"
      | "replyWritingRules"
      | "skipExistingConnections"
    >
  >,
) {
  const ref = collection<Campaign>("campaigns").doc(campaignId);
  const snap = await ref.get();
  const campaign = snap.data();

  if (!campaign || campaign.workspaceId !== workspaceId) {
    throw new Error("Campaign not found.");
  }

  const draftChanged =
    (patch.writingRulesEnabled !== undefined && patch.writingRulesEnabled !== campaign.writingRulesEnabled) ||
    (patch.writingInstructions !== undefined &&
      patch.writingInstructions !== (campaign.writingInstructions || "")) ||
    (patch.steps && !isDeepStrictEqual(patch.steps, campaign.steps));
  const next = omitUndefined({
    ...patch,
    ...(draftChanged ? { draftRevision: randomBytes(12).toString("hex") } : {}),
    updatedAt: nowIso(),
  });

  await ref.update(next);
  if (patch.steps) {
    await remapCampaignEnrollments(workspaceId, campaignId, campaign.steps, patch.steps);
  }
  if (draftChanged) await clearMessageDrafts(workspaceId, campaignId);
  return { ...campaign, ...next } as Campaign;
}

// Leads already waiting have a message drafted under the old instructions.
// The send path writes a new one when there is no stored draft.
async function clearMessageDrafts(workspaceId: string, campaignId: string) {
  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("campaignId", "==", campaignId)
    .get();
  const drafted = snap.docs.filter((doc) => doc.data().nextMessageDraft);

  for (let index = 0; index < drafted.length; index += 400) {
    const batch = getDb().batch();
    for (const doc of drafted.slice(index, index + 400)) {
      batch.update(doc.ref, { nextMessageDraft: FieldValue.delete() });
    }
    await batch.commit();
  }
}

// The agent editor owns the send window, but the window lives on the campaign
// (each campaign's actions are checked against its own window). An agent drives
// every campaign built on its lead group, so a window change on the edit form
// applies to all of them - otherwise the picker silently does nothing once the
// agent exists, which is exactly what it did before this.
export async function setSendWindowForGroup(
  workspaceId: string,
  groupId: string,
  sendWindow: SendWindow,
) {
  if (!groupId) return 0;
  const campaigns = (await listCampaigns(workspaceId)).filter(
    (campaign) => campaign.groupId === groupId && (campaign.sendWindow || "always") !== sendWindow,
  );

  await Promise.all(
    campaigns.map((campaign) => updateCampaign(workspaceId, campaign.id, { sendWindow })),
  );
  return campaigns.length;
}

// Same ownership model as the send-window picker: reply handling, booking link,
// and handoff email preference live on campaigns, but the agent editor applies
// them to every sequence built on the agent's lead group.
export async function setOutreachPolicyForGroup(
  workspaceId: string,
  groupId: string,
  patch: Partial<
    Pick<
      Campaign,
      | "replyHandling"
      | "bookingLink"
      | "notifyOnReply"
      | "steps"
      | "sendWindow"
      | "messageTone"
      | "campaignGoal"
      | "writingInstructions"
      | "writingRulesEnabled"
      | "replyWritingRules"
      | "skipExistingConnections"
    >
  >,
) {
  if (!groupId) return 0;
  const campaigns = (await listCampaigns(workspaceId)).filter(
    (campaign) => campaign.groupId === groupId,
  );
  if (!campaigns.length) return 0;

  await Promise.all(
    campaigns.map((campaign) => updateCampaign(workspaceId, campaign.id, patch)),
  );
  return campaigns.length;
}

// After a campaign's steps are edited, realign every in-flight enrollment's
// currentStepIndex (which indexes the OLD steps array) to the matching step in
// the NEW array, so leads mid-sequence resume on the right step instead of
// drifting. Terminal enrollments (stopped/replied) are left alone.
export async function remapCampaignEnrollments(
  workspaceId: string,
  campaignId: string,
  oldSteps: CampaignStep[],
  newSteps: CampaignStep[],
) {
  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("campaignId", "==", campaignId)
    .get();

  const batch = getDb().batch();
  let remapped = 0;

  for (const doc of snap.docs) {
    const enrollment = doc.data();
    if (enrollment.status === "stopped" || enrollment.status === "replied") continue;

    const nextIndex = remapStepIndex(oldSteps, newSteps, enrollment.currentStepIndex);
    if (nextIndex !== enrollment.currentStepIndex) {
      batch.update(doc.ref, { currentStepIndex: nextIndex, updatedAt: nowIso() });
      remapped += 1;
    }
  }

  if (remapped > 0) await batch.commit();
  return remapped;
}

export async function pauseCampaign(workspaceId: string, campaignId: string) {
  const ref = collection<Campaign>("campaigns").doc(campaignId);
  const snap = await ref.get();
  const campaign = snap.data();

  if (!campaign || campaign.workspaceId !== workspaceId) {
    throw new Error("Campaign not found.");
  }

  await ref.update({
    status: "paused",
    updatedAt: nowIso(),
  });
}

export async function resumeCampaign(workspaceId: string, campaignId: string) {
  const ref = collection<Campaign>("campaigns").doc(campaignId);
  const snap = await ref.get();
  const campaign = snap.data();

  if (!campaign || campaign.workspaceId !== workspaceId) {
    throw new Error("Campaign not found.");
  }

  await ref.update({
    status: "active",
    updatedAt: nowIso(),
  });
  await wakePausedCampaignEnrollments(workspaceId, campaignId);
}

// The tick parks a paused campaign's due enrollments a day out (marking them
// with pausedDeferredAt), so on resume they must be pulled back into the due
// window or the campaign sits idle for up to a day. Only marked enrollments
// are touched - a nextActionAt that encodes a real wait step or send pacing
// stays as scheduled.
export async function wakePausedCampaignEnrollments(workspaceId: string, campaignId: string) {
  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("campaignId", "==", campaignId)
    .get();

  const now = nowIso();
  const batch = getDb().batch();
  let woken = 0;

  for (const doc of snap.docs) {
    const enrollment = doc.data();
    if (!enrollment.pausedDeferredAt) continue;
    batch.update(doc.ref, {
      nextActionAt: now,
      pausedDeferredAt: FieldValue.delete(),
      updatedAt: now,
    });
    woken += 1;
  }

  if (woken > 0) await batch.commit();
  return woken;
}

export async function deleteCampaign(workspaceId: string, campaignId: string) {
  const ref = collection<Campaign>("campaigns").doc(campaignId);
  const snap = await ref.get();
  const campaign = snap.data();

  if (!campaign || campaign.workspaceId !== workspaceId) {
    throw new Error("Campaign not found.");
  }

  const enrollmentSnap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("campaignId", "==", campaignId)
    .get();
  const enrollments = enrollmentSnap.docs.map((doc) => doc.data());
  // Contacted counts for Activity Overview come from enrollments. Snapshot
  // before delete so the chart does not lose outreach history.
  if (enrollments.length) {
    await persistActivityTotals(
      workspaceId,
      buildActivityTotalsFromLive({ leads: [], enrollments, conversations: [] }),
    ).catch((error) => {
      console.error(
        "[data] failed to snapshot activity before campaign delete:",
        error instanceof Error ? error.message : error,
      );
    });
  }
  for (let index = 0; index < enrollmentSnap.docs.length; index += 450) {
    const batch = getDb().batch();
    enrollmentSnap.docs.slice(index, index + 450).forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
  }

  await ref.delete();
}

// Enrolls every group lead that isn't already enrolled in this campaign and
// hasn't already entered outreach elsewhere. Used both at campaign creation and
// every tick (so leads the agent discovers later get contacted too). Existence
// is checked per-lead by document id, so it is exact regardless of how many
// enrollments a campaign has, and it never re-writes - and thus never resets -
// an in-progress enrollment.
// `candidates` narrows the check to leads the caller already holds (the tick
// passes the ones that changed since its last run). Without it the whole group
// is read. Every rule below applies the same either way.
export async function enrollNewLeadsInCampaign(
  workspaceId: string,
  campaign: Campaign,
  candidates?: Lead[],
) {
  const leads = candidates ?? (await listLeads(workspaceId, campaign.groupId));
  if (leads.length === 0) return 0;

  // Leads-only agents can share a group name with a campaign when older data
  // predates the create-time guard. Never pull their people into connect /
  // message sequences - createCampaign already refuses new campaigns on those
  // groups; this is the runtime backstop for existing ones.
  const agents = await listAgents(workspaceId);
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));

  // A lead whose agent is paused or deleted must not START outreach here.
  // The tick's own guard only defers or stops enrollments once they exist, so
  // without this a deleted agent's lead sitting in a second group was enrolled
  // fresh - and messaged - after the delete had already stopped its outreach.
  const sourceAgentStopsOutreach = (lead: Lead) => {
    if (!lead.sourceAgentId) return false;
    const source = agentsById.get(lead.sourceAgentId);
    return !source || source.status === "paused";
  };

  // Blocked people, companies and countries are never enrolled. A read failure
  // throws, so this tick enrolls nobody rather than ignoring the list.
  const blacklist = await getExclusionKeys(workspaceId);

  const refs = leads.map((lead) =>
    collection<CampaignEnrollment>("campaignEnrollments").doc(`${campaign.id}-${lead.id}`),
  );
  const snaps = await getDb().getAll(...refs);

  const timestamp = nowIso();
  const pending = snaps
    .map((snap, index) => ({ snap, ref: refs[index], lead: leads[index] }))
    // Skip if already enrolled in this campaign, or already being contacted by
    // any campaign (prevents the same person getting hit by two campaigns).
    // Also skip every lead a leads-only agent sourced, including ones that
    // reached this group by also belonging to it.
    .filter(
      ({ snap, lead }) =>
        !snap.exists &&
        canEnrollLeadForOutreach(lead.outreachStatus) &&
        !isSourcedByLeadsOnlyAgent(lead, agents) &&
        !sourceAgentStopsOutreach(lead) &&
        !isLeadExcluded(lead, blacklist),
    );

  if (pending.length === 0) return 0;

  // Every new enrollment gets its real send time up front, from the same
  // planner the Actions page reads. The old ladder stamped `now + position *
  // 10min` regardless of the daily cap, so with a 10/day limit lead 40 of 75
  // advertised a slot 6.5 hours out that it could not possibly hit, then
  // churned on hourly defers for days. The planner spreads them across as many
  // local days as the caps and the send window actually require.
  const startsWithConnect = campaign.steps[0]?.type === "connect";
  const workspace = await getWorkspace(workspaceId);

  // Sender rotation: each new lead goes to the connected sender with the
  // fewest leads in this campaign, and stays with it for the whole sequence.
  // A disconnected sender gets no new leads; its existing ones wait for it.
  const senderById = new Map<string, string | undefined>();
  if (rotatesSenders(campaign)) {
    const connected = new Set((await listLinkedInAccounts(workspaceId)).map((account) => account.id));
    const senders = campaignSenderIds(campaign).filter((id) => connected.has(id));
    const existing = await collection<CampaignEnrollment>("campaignEnrollments")
      .where("workspaceId", "==", workspaceId)
      .where("campaignId", "==", campaign.id)
      .select("linkedInAccountId")
      .get();
    const counts: Record<string, number> = {};
    for (const doc of existing.docs) {
      const sender = doc.data().linkedInAccountId || campaign.linkedInAccountId || "";
      counts[sender] = (counts[sender] ?? 0) + 1;
    }
    const assigned = assignSenders(pending.length, senders, counts);
    pending.forEach(({ ref }, index) => senderById.set(ref.id, assigned[index]));
  }

  // Caps and spacing are per sender, so each sender's leads are planned on
  // that sender's own line.
  const bySender = new Map<string, typeof pending>();
  for (const entry of pending) {
    const sender = senderById.get(entry.ref.id) || "";
    bySender.set(sender, [...(bySender.get(sender) ?? []), entry]);
  }
  const plan = new Map<string, number>();
  for (const [sender, entries] of bySender) {
    const senderPlan = await planActionSlots({
      workspace,
      campaign,
      linkedInAccountId: sender || undefined,
      actions: entries.map(({ ref, lead }) => ({
        id: ref.id,
        kind: startsWithConnect ? "invite" : "message",
        earliestAt: Date.parse(timestamp),
        // Each lead's own window: a queue spanning several timezones spreads
        // across each recipient's morning, not all into the workspace's.
        timezone: sendWindowTimeZoneForLead(lead.location, workspace.timezone),
      })),
    });
    for (const [id, slot] of senderPlan) plan.set(id, slot);
  }

  // Chunked at 450: Firestore rejects a batch of more than 500 writes, and a
  // group large enough to exceed that is exactly the case this path exists for.
  for (let index = 0; index < pending.length; index += 450) {
    const batch = getDb().batch();
    const events: OutreachInput[] = [];
    for (const { ref, lead } of pending.slice(index, index + 450)) {
      const enrollment: CampaignEnrollment = {
        id: ref.id,
        workspaceId,
        campaignId: campaign.id,
        leadId: lead.id,
        ...(senderById.get(ref.id) ? { linkedInAccountId: senderById.get(ref.id) } : {}),
        status: "queued",
        currentStepIndex: 0,
        nextActionAt: new Date(plan.get(ref.id) ?? Date.parse(timestamp)).toISOString(),
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      batch.set(ref, enrollment);
      events.push({
        kind: "enrolled", workspaceId, leadId: lead.id, lead, campaign, enrollment,
        agent: agentsById.get(lead.sourceAgentId || ""), at: timestamp, scheduledFor: enrollment.nextActionAt,
      });
    }
    await batch.commit();
    await recordOutreach(events);
  }

  return pending.length;
}

// Future slots already reserved on a LinkedIn account's line, so a new plan
// never lands on top of outreach that is already scheduled. Scoped to the
// account rather than the campaign because the spacing rule is per-account:
// two campaigns sharing one LinkedIn account share one drip.
//
// connection_sent is excluded: those nextActionAt values are give-up dates,
// not send times. Counting them as reserved slots packed the planner around
// 21-day parks that will never send. queuedSendKind drops the other times that
// are not sends.
//
// Read earliest-first, so a queue deeper than this loses its far tail. That is
// where leftover invites go, and days the planner cannot see look empty to it,
// so this has to stay above the deepest real queue (about 2,600 rows in
// December 2026). Only rows that exist are read.
const RESERVED_SLOT_SCAN_LIMIT = 5000;
const RESERVED_SEND_FIELDS = [
  "campaignId",
  "nextActionAt",
  "status",
  "currentStepIndex",
  "pausedDeferredAt",
  "linkedInAccountId",
] as const;

async function listReservedSends(
  workspaceId: string,
  linkedInAccountId?: string,
): Promise<ReservedSend[]> {
  const campaigns = await listCampaigns(workspaceId);
  // A campaign with no stored account sends from the workspace default, and
  // the send path passes that default's real id. Resolve it so both name the
  // same account; comparing raw fields missed every such campaign.
  const defaultId =
    !linkedInAccountId || campaigns.some((entry) => !entry.linkedInAccountId)
      ? (await getLinkedInAccount(workspaceId))?.id || ""
      : "";
  const target = linkedInAccountId || defaultId;
  const primaryOf = (campaign: Campaign) => campaign.linkedInAccountId || defaultId;
  const campaignsById = new Map(campaigns.map((entry) => [entry.id, entry]));
  // With rotation a campaign's enrollments are spread over several accounts,
  // so the campaign filter only narrows the query; each enrollment's own
  // sender decides whose line it is on.
  const sharingAccount = new Set(
    campaigns
      .filter(
        (entry) => primaryOf(entry) === target || campaignSenderIds(entry).includes(target),
      )
      .map((entry) => entry.id),
  );
  if (sharingAccount.size === 0) return [];
  const onThisAccount = (data: FirebaseFirestore.DocumentData) => {
    const enrollment = data as Pick<CampaignEnrollment, "campaignId" | "linkedInAccountId">;
    const campaign = campaignsById.get(enrollment.campaignId);
    return Boolean(campaign) && (enrollment.linkedInAccountId || primaryOf(campaign!)) === target;
  };
  const toReservedSend = (doc: FirebaseFirestore.QueryDocumentSnapshot): ReservedSend[] => {
    const enrollment = doc.data() as CampaignEnrollment;
    const campaign = campaignsById.get(enrollment.campaignId);
    if (!campaign || !onThisAccount(enrollment)) return [];
    if (["stopped", "replied", "connection_sent"].includes(enrollment.status)) return [];
    const kind = queuedSendKind(enrollment, campaign);
    const at = Date.parse(enrollment.nextActionAt);
    return kind && Number.isFinite(at) ? [{ id: doc.id, at, kind }] : [];
  };

  try {
    // The campaign filter runs IN the query, not after it. Filtering a
    // workspace-wide limit in memory meant a workspace with more future
    // enrollments than that spread across campaigns silently lost this
    // account's reservations - the planner then happily double-booked slots it
    // simply could not see. Chunked because Firestore caps `in` at 30 values.
    // The `in` field must lead the composite index:
    // (campaignId ASC, workspaceId ASC, nextActionAt ASC).
    const campaignIds = [...sharingAccount];
    const chunks: string[][] = [];
    for (let index = 0; index < campaignIds.length; index += 30) {
      chunks.push(campaignIds.slice(index, index + 30));
    }

    const since = nowIso();
    const results = await Promise.all(
      chunks.map((chunk) =>
        collection<CampaignEnrollment>("campaignEnrollments")
          .where("workspaceId", "==", workspaceId)
          .where("campaignId", "in", chunk)
          .where("nextActionAt", ">=", since)
          .orderBy("nextActionAt", "asc")
          .select(...RESERVED_SEND_FIELDS)
          .limit(RESERVED_SLOT_SCAN_LIMIT)
          .get(),
      ),
    );

    if (results.some((snap) => snap.docs.length === RESERVED_SLOT_SCAN_LIMIT)) {
      console.warn(
        `[data] workspace ${workspaceId} has more than ${RESERVED_SLOT_SCAN_LIMIT} queued rows; ` +
          "days past the last one read may be booked over their cap",
      );
    }
    return results.flatMap((snap) => snap.docs.flatMap(toReservedSend));
  } catch (error) {
    // Keep the schedule accurate while the composite index is still building.
    // This equality-only query uses Firestore's automatic single-field index;
    // filtering in memory costs extra reads briefly, but returning no
    // reservations would let every scheduler tick book another action at
    // "now" and make the Actions timeline contradict the five-minute send gate.
    console.warn(
      "[data] reserved slot lookup failed; using index-free fallback:",
      error instanceof Error ? error.message : error,
    );
    const fallback = await collection<CampaignEnrollment>("campaignEnrollments")
      .where("workspaceId", "==", workspaceId)
      .select(...RESERVED_SEND_FIELDS)
      .get();
    const now = Date.now();
    return fallback.docs
      .flatMap(toReservedSend)
      .filter((send) => send.at >= now)
      .sort((a, b) => a.at - b.at)
      .slice(0, RESERVED_SLOT_SCAN_LIMIT);
  }
}

// The Firestore half of planning: queued sends plus today's spent quota.
// Split out from planActionSlots so a caller processing many enrollments (the
// tick) can fetch it ONCE per account and reuse it. Doing it per enrollment
// meant two queries for every deferral, every two minutes.
export type SchedulingContext = {
  reservedSends: ReservedSend[];
  usedByDay: Record<string, { invites: number; messages: number }>;
};

// Caps and spacing are per sending account, so the context is too: pass the
// account the action sends from (an enrollment's own sender under rotation).
// Without one it is the campaign's account, or the workspace default.
export async function loadSchedulingContext(
  workspace: Workspace,
  campaign: Campaign,
  linkedInAccountId?: string,
): Promise<SchedulingContext> {
  const accountId =
    linkedInAccountId ||
    campaign.linkedInAccountId ||
    (await getLinkedInAccount(workspace.id))?.id ||
    undefined;
  const [reservedSends, usedByDay] = await Promise.all([
    listReservedSends(workspace.id, accountId),
    getDailyQuotaUsage(workspace.id, workspace.timezone, accountId),
  ]);
  return { reservedSends, usedByDay };
}

// Single entry point for "when should these actions actually fire". Gathers the
// live constraints (window, timezone, caps, already-spent quota, reserved
// slots) and hands them to the pure planner.
export async function planActionSlots(input: {
  workspace: Workspace;
  campaign: Campaign;
  // `timezone` is the recipient's, for the send window. Callers derive it with
  // sendWindowTimeZoneForLead; omitting it means "use the workspace's zone".
  actions: PlannedAction[];
  // Extra sends planned earlier in the same tick that are not yet persisted.
  additionalReserved?: ReservedSend[];
  // Pre-fetched context, to avoid re-reading it per enrollment.
  context?: SchedulingContext;
  // The account these actions send from. Defaults to the campaign's.
  linkedInAccountId?: string;
}) {
  const { workspace, campaign } = input;
  const context =
    input.context || (await loadSchedulingContext(workspace, campaign, input.linkedInAccountId));

  return planSendSchedule({
    nowMs: Date.now(),
    timezone: workspace.timezone,
    window: campaign.sendWindow || "always",
    dailyInviteLimit: workspace.settings.dailyInviteLimit,
    dailyMessageLimit: workspace.settings.dailyMessageLimit,
    usedByDay: context.usedByDay,
    reservedSends: [...context.reservedSends, ...(input.additionalReserved || [])],
    actions: input.actions,
  });
}

// Brings queued messages forward to the slot the planner gives them now, for
// the ones booked days behind a queue of invites before invites stopped holding
// them back. Never moves one later, or ahead of its wait step. Planned as one
// batch per campaign and sender, so the spacing, send window and daily message
// cap spread them out like any other sends.
export async function bringQueuedMessagesForward(workspaceId: string) {
  const [workspace, campaigns, snap] = await Promise.all([
    getWorkspace(workspaceId),
    listCampaigns(workspaceId),
    collection<CampaignEnrollment>("campaignEnrollments")
      .where("workspaceId", "==", workspaceId)
      .where("status", "in", ["connected", "message_sent"])
      .where("nextActionAt", ">", nowIso())
      .orderBy("nextActionAt")
      .get(),
  ]);
  const campaignsById = new Map(campaigns.map((campaign) => [campaign.id, campaign]));

  const groups = new Map<
    string,
    { campaign: Campaign; sender?: string; entries: { doc: (typeof snap.docs)[number]; earliestAt: number }[] }
  >();
  for (const doc of snap.docs) {
    const enrollment = doc.data();
    const campaign = campaignsById.get(enrollment.campaignId);
    const earliestAt = campaign && queuedMessageEarliestAt(enrollment, campaign);
    if (!campaign || earliestAt === undefined) continue;
    const sender = enrollmentSenderId(campaign, enrollment);
    const key = `${campaign.id} ${sender || ""}`;
    const group = groups.get(key) ?? { campaign, sender, entries: [] };
    group.entries.push({ doc, earliestAt });
    groups.set(key, group);
  }

  let moved = 0;
  for (const { campaign, sender, entries } of groups.values()) {
    const leads = await getLeadsByIds(workspaceId, entries.map(({ doc }) => doc.data().leadId));
    const locations = new Map(leads.map((lead) => [lead.id, lead.location]));
    const context = await loadSchedulingContext(workspace, campaign, sender);
    // A message that would not go any earlier stays where it is, and so keeps
    // its slot and its place in that day's cap. Plan the others again around it
    // until every message left in the plan moves.
    let moving = entries;
    let plan = new Map<string, number>();
    for (let planned = -1; moving.length && moving.length !== planned; ) {
      planned = moving.length;
      plan = await planActionSlots({
        workspace,
        campaign,
        linkedInAccountId: sender,
        context,
        actions: moving.map(({ doc, earliestAt }) => ({
          id: doc.id,
          kind: "message",
          earliestAt,
          timezone: sendWindowTimeZoneForLead(
            locations.get(doc.data().leadId),
            workspace.timezone,
          ),
        })),
      });
      moving = moving.filter(
        ({ doc }) => plan.get(doc.id)! < Date.parse(doc.data().nextActionAt),
      );
    }
    for (const { doc } of moving) {
      const slot = plan.get(doc.id)!;
      try {
        // Skipped if a reply, a stop or a manual send changed it meanwhile.
        await doc.ref.update(
          { nextActionAt: new Date(slot).toISOString(), updatedAt: nowIso() },
          { lastUpdateTime: doc.updateTime },
        );
        moved += 1;
      } catch (error) {
        console.warn(
          `[data] left queued message ${doc.id} at its old time:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  }
  return moved;
}

// Initial enrollment at campaign creation is just the incremental enroller with
// no existing enrollments yet.
export async function enrollGroupInCampaign(workspaceId: string, campaign: Campaign) {
  return enrollNewLeadsInCampaign(workspaceId, campaign);
}

export async function listCampaignEnrollments(workspaceId: string) {
  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .get();
  return snap.docs.map((doc) => doc.data());
}

// A workspace's enrollments in the given states only. Most enrollments sit in
// "queued" for weeks, so a caller that can only use a few states reads a
// fraction of what listCampaignEnrollments does.
export async function listCampaignEnrollmentsWithStatus(
  workspaceId: string,
  statuses: CampaignEnrollment["status"][],
) {
  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("status", "in", statuses)
    .get();
  return snap.docs.map((doc) => doc.data());
}

// Enrollments of a known set of leads, for views scoped to one agent. Reading
// the workspace-wide list and filtering it pulled 6k enrollments to keep a
// handful. Chunked because Firestore caps `in` at 30 values; leadId alone uses
// the automatic single-field index, like listLeadEnrollments.
export async function listEnrollmentsForLeads(workspaceId: string, leadIds: string[]) {
  const unique = [...new Set(leadIds.filter(Boolean))];
  const chunks: string[][] = [];
  for (let index = 0; index < unique.length; index += 30) {
    chunks.push(unique.slice(index, index + 30));
  }
  const results = await Promise.all(
    chunks.map((chunk) =>
      collection<CampaignEnrollment>("campaignEnrollments").where("leadId", "in", chunk).get(),
    ),
  );
  return results
    .flatMap((snap) => snap.docs.map((doc) => doc.data()))
    .filter((enrollment) => enrollment.workspaceId === workspaceId);
}

export async function listLeadEnrollments(workspaceId: string, leadId: string) {
  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("leadId", "==", leadId)
    .get();
  return snap.docs
    .map((doc) => doc.data())
    .filter((enrollment) => enrollment.workspaceId === workspaceId);
}

export async function getCampaignEnrollment(workspaceId: string, enrollmentId: string) {
  if (!enrollmentId) return null;
  const snap = await collection<CampaignEnrollment>("campaignEnrollments").doc(enrollmentId).get();
  const enrollment = snap.data();
  return enrollment && enrollment.workspaceId === workspaceId ? enrollment : null;
}

// A manual send may move past a wait step, but it must not race an automation
// tick or overwrite a send that has already been claimed.
export async function prepareEnrollmentActionNow(input: {
  workspaceId: string;
  id: string;
  expectedStepIndex: number;
  actionStepIndex: number;
}) {
  const ref = collection<CampaignEnrollment>("campaignEnrollments").doc(input.id);
  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const enrollment = snap.data();

    if (!enrollment || enrollment.workspaceId !== input.workspaceId) return null;
    if (enrollment.currentStepIndex !== input.expectedStepIndex || enrollment.pendingAction) {
      return null;
    }

    const timestamp = nowIso();
    transaction.update(ref, {
      currentStepIndex: input.actionStepIndex,
      nextActionAt: timestamp,
      updatedAt: timestamp,
    });
    return {
      ...enrollment,
      currentStepIndex: input.actionStepIndex,
      nextActionAt: timestamp,
      updatedAt: timestamp,
    };
  });
}

export async function listCampaignEnrollmentPreviews(
  workspaceId: string,
): Promise<CampaignEnrollmentPreview[]> {
  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .select(
      "id",
      "workspaceId",
      "campaignId",
      "leadId",
      "status",
      "lastError",
      "connectionSentAt",
      "abVariant",
      "linkedInAccountId",
      "createdAt",
      "updatedAt",
    )
    .get();
  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }) as CampaignEnrollmentPreview);
}

const DUE_ENROLLMENT_STATUSES: CampaignEnrollment["status"][] = [
  "queued",
  "connection_sent",
  "connected",
  "message_sent",
  "reply_received",
  // Recoverable failures (e.g. unconfirmed pendingAction) used to park here
  // forever because "error" was excluded from the due query.
  "error",
];

function dueEnrollmentsFromSnapshot(
  snap: FirebaseFirestore.QuerySnapshot<CampaignEnrollment>,
  now: string,
) {
  return snap.docs
    .map((doc) => doc.data())
    .filter(
      (enrollment) =>
        DUE_ENROLLMENT_STATUSES.includes(enrollment.status) && enrollment.nextActionAt <= now,
    )
    .sort(compareDueEnrollments);
}

function compareDueEnrollments(a: CampaignEnrollment, b: CampaignEnrollment) {
  // A waiting prospect outranks a packed invite queue inside the due page.
  const reply = Number(b.status === "reply_received") - Number(a.status === "reply_received");
  if (reply !== 0) return reply;
  return a.nextActionAt.localeCompare(b.nextActionAt);
}

// Firestore raises FAILED_PRECONDITION (code 9) when a query needs a composite
// index that doesn't exist yet, and INVALID_ARGUMENT (code 3) when it can't run
// as written. Either way we degrade to an unordered scan so a missing or
// still-building index can never break the live automation tick.
function isUnsupportedQueryError(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: number | string }).code;
  const message = (error as { message?: string }).message || "";
  return code === 9 || code === 3 || /requires an index|FAILED_PRECONDITION/i.test(message);
}

// Selects a workspace's due enrollments oldest-first. Prefers an indexed
// orderBy(nextActionAt) so the soonest-due rows are returned even when a
// workspace holds more enrollments than the page size - closing the starvation
// gap of an unordered page. Falls back to the original unordered scan until the
// composite (workspaceId, status, nextActionAt) index on campaignEnrollments is
// in place, then activates automatically once it is.
// Logged to automationRuns once per process: the unordered fallback can starve
// genuinely-due enrollments once a workspace holds more due-eligible rows than
// the page size, so a missing index must be visible in the activity ground
// truth, not only in stdout.
let dueIndexFallbackReported = false;

async function dueEnrollmentsForWorkspace(workspaceId: string, now: string, limit: number) {
  const base = collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("status", "in", DUE_ENROLLMENT_STATUSES);

  try {
    // Bounded at `now` so a workspace with nothing due costs one read. Without
    // the bound this returned its `limit` soonest rows on every run, due or
    // not, only for them to be dropped in memory.
    const snap = await base
      .where("nextActionAt", "<=", now)
      .orderBy("nextActionAt")
      .limit(limit)
      .get();
    return dueEnrollmentsFromSnapshot(snap, now);
  } catch (error) {
    if (!isUnsupportedQueryError(error)) throw error;
    console.warn(
      "[data] getDueEnrollments fell back to an unordered scan; create composite index " +
        "(workspaceId ASC, status ASC, nextActionAt ASC) on campaignEnrollments to fix the " +
        "due-selection ceiling.",
    );
    if (!dueIndexFallbackReported) {
      dueIndexFallbackReported = true;
      logAutomationRun({
        kind: "cron",
        status: "error",
        message:
          "campaignEnrollments composite index (workspaceId, status, nextActionAt) is missing; " +
          "due enrollments are selected from an unordered scan and can be starved. Deploy " +
          "firestore.indexes.json (firebase deploy --only firestore:indexes).",
      }).catch((logError) => {
        console.error("[data] failed to report missing due-enrollment index:", logError);
      });
    }
    const snap = await base.limit(limit).get();
    return dueEnrollmentsFromSnapshot(snap, now);
  }
}

function roundRobinEnrollmentsByWorkspace(enrollments: CampaignEnrollment[], limit: number) {
  const byWorkspace = new Map<string, CampaignEnrollment[]>();

  for (const enrollment of enrollments) {
    const queue = byWorkspace.get(enrollment.workspaceId) || [];
    queue.push(enrollment);
    byWorkspace.set(enrollment.workspaceId, queue);
  }

  const queues = Array.from(byWorkspace.values())
    .map((queue) => queue.sort(compareDueEnrollments))
    .sort((a, b) => compareDueEnrollments(a[0], b[0]));
  const result: CampaignEnrollment[] = [];

  while (result.length < limit && queues.length) {
    for (let index = 0; index < queues.length && result.length < limit; ) {
      const next = queues[index].shift();
      if (next) result.push(next);
      if (queues[index].length === 0) {
        queues.splice(index, 1);
      } else {
        index += 1;
      }
    }
  }

  return result;
}

// All of a workspace's invites still waiting on acceptance. Read by the
// per-account acceptance sweep, which detects accepted invites in one batched
// sent-invitations comparison instead of a live profile view per pending lead.
export async function listConnectionSentEnrollments(workspaceId: string, limit?: number) {
  let query: FirebaseFirestore.Query<CampaignEnrollment> = collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("status", "==", "connection_sent");
  if (limit != null && limit > 0) query = query.limit(limit);
  const snap = await query.get();
  return snap.docs.map((doc) => doc.data());
}

// Invites the sequence gave up on that the lead may still accept. Equality
// filters only, so no composite index is needed.
export async function listExpiredInviteEnrollments(workspaceId: string) {
  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("inviteExpired", "==", true)
    .where("status", "==", "stopped")
    .get();
  return snap.docs.map((doc) => doc.data());
}

// AI replies must not wait behind a page of older due invites. A separate
// query (status == reply_received) also pulls in enrollments the old planner
// parked past the 15-minute pause, which `orderBy(nextActionAt).limit` would
// otherwise keep off the due page until tomorrow morning.
async function dueReplyEnrollmentsForWorkspace(workspaceId: string, limit: number) {
  const nowMs = Date.now();
  const base = collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("status", "==", "reply_received");

  try {
    const snap = await base.limit(limit).get();
    return snap.docs.map((doc) => doc.data()).filter((enrollment) => aiReplyIsDue(enrollment.nextActionAt, nowMs));
  } catch (error) {
    if (!isUnsupportedQueryError(error)) throw error;
    const snap = await collection<CampaignEnrollment>("campaignEnrollments")
      .where("workspaceId", "==", workspaceId)
      .limit(500)
      .get();
    return snap.docs
      .map((doc) => doc.data())
      .filter(
        (enrollment) =>
          enrollment.status === "reply_received" && aiReplyIsDue(enrollment.nextActionAt, nowMs),
      )
      .slice(0, limit);
  }
}

export async function getDueReplyEnrollments(limit = 50, workspaceIds?: string[]) {
  const uniqueWorkspaceIds = Array.from(new Set((workspaceIds || []).filter(Boolean)));

  if (uniqueWorkspaceIds.length) {
    const perWorkspace = await Promise.all(
      uniqueWorkspaceIds.map((workspaceId) => dueReplyEnrollmentsForWorkspace(workspaceId, limit)),
    );
    return roundRobinEnrollmentsByWorkspace(perWorkspace.flat(), limit);
  }

  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("status", "==", "reply_received")
    .limit(200)
    .get();
  const nowMs = Date.now();
  return snap.docs
    .map((doc) => doc.data())
    .filter((enrollment) => aiReplyIsDue(enrollment.nextActionAt, nowMs))
    .sort(compareDueEnrollments)
    .slice(0, limit);
}

export async function getDueEnrollments(limit = 50, workspaceIds?: string[]) {
  const now = nowIso();
  const uniqueWorkspaceIds = Array.from(new Set((workspaceIds || []).filter(Boolean)));

  if (uniqueWorkspaceIds.length) {
    const perWorkspaceLimit = Math.max(limit, 50);
    const perWorkspace = await Promise.all(
      uniqueWorkspaceIds.map((workspaceId) =>
        dueEnrollmentsForWorkspace(workspaceId, now, perWorkspaceLimit),
      ),
    );
    return roundRobinEnrollmentsByWorkspace(perWorkspace.flat(), limit);
  }

  // Fetch a wide candidate window and pick the oldest-due in memory. Avoids a
  // composite (status + nextActionAt) index, at the cost of this ceiling: if a
  // workspace ever exceeds this many active-status enrollments, paginate or add
  // the index instead.
  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("status", "in", DUE_ENROLLMENT_STATUSES)
    .limit(2000)
    .get();
  return roundRobinEnrollmentsByWorkspace(dueEnrollmentsFromSnapshot(snap, now), limit);
}

export async function updateEnrollment(
  workspaceId: string,
  id: string,
  patch: Partial<CampaignEnrollment>,
) {
  const ref = collection<CampaignEnrollment>("campaignEnrollments").doc(id);
  const safePatch = { ...patch };
  delete safePatch.id;
  delete safePatch.workspaceId;
  delete safePatch.campaignId;
  delete safePatch.leadId;
  delete safePatch.createdAt;

  await getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const enrollment = snap.data();

    if (!enrollment || enrollment.workspaceId !== workspaceId) {
      throw new Error("Enrollment not found.");
    }

    transaction.update(ref, updatePatch({
      ...safePatch,
      workspaceId: enrollment.workspaceId,
      updatedAt: nowIso(),
    }));
  });
}

export async function claimEnrollmentAction(input: {
  expectedCampaignUpdatedAt: string;
  workspaceId: string;
  id: string;
  expectedStatus: CampaignEnrollment["status"];
  expectedStepIndex: number;
  kind: NonNullable<CampaignEnrollment["pendingAction"]>["kind"];
}) {
  const ref = collection<CampaignEnrollment>("campaignEnrollments").doc(input.id);
  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const enrollment = snap.data();

    if (!enrollment || enrollment.workspaceId !== input.workspaceId) return false;
    if (enrollment.status !== input.expectedStatus) return false;
    if (enrollment.currentStepIndex !== input.expectedStepIndex) return false;
    if (enrollment.pendingAction) return false;
    // A tick can hold an old campaign while the user edits its writing rules.
    const campaign = (await transaction.get(collection<Campaign>("campaigns").doc(enrollment.campaignId))).data();
    if (!campaign || campaign.updatedAt !== input.expectedCampaignUpdatedAt) return false;

    transaction.update(ref, {
      pendingAction: {
        kind: input.kind,
        stepIndex: input.expectedStepIndex,
        startedAt: nowIso(),
      },
      lastError: FieldValue.delete(),
      updatedAt: nowIso(),
    });
    return true;
  });
}

type BackfeedSlotRow = Pick<
  CampaignEnrollment,
  "workspaceId" | "status" | "nextActionAt" | "pendingAction" | "pausedDeferredAt" | "inviteCooldownParkedAt"
>;

// A waiting row whose time is still the send slot someone planned from. A
// send in flight, a stop, a park or a re-plan all fail this.
function waitsAtSlot(row: BackfeedSlotRow | undefined, workspaceId: string, slot: string) {
  return Boolean(
    row &&
      row.workspaceId === workspaceId &&
      row.status === "queued" &&
      row.nextActionAt === slot &&
      !row.pendingAction &&
      !row.pausedDeferredAt &&
      !row.inviteCooldownParkedAt,
  );
}

// Backfeed: two waiting invites of one LinkedIn account trade their slots.
// Both rows are read again here and nothing is written unless each still waits
// at the slot and step the plan saw, so the tick always wins a race. The two
// times only change hands, so the account's daily cap and spacing are as they
// were. Returns false when the trade was dropped.
export async function swapBackfeedSlots(input: {
  workspaceId: string;
  runId: string;
  sender: string;
  promote: { id: string; campaignId: string; slot: string; stepIndex: number };
  demote: { id: string; campaignId: string; slot: string; stepIndex: number };
}) {
  const sides = [input.promote, input.demote];
  const refs = sides.map((side) => collection<CampaignEnrollment>("campaignEnrollments").doc(side.id));
  return getDb().runTransaction(async (transaction) => {
    // The plan can outlive a switch-off, a pause or a newer daily claim.
    const state = (await transaction.get(collection<BackfeedState>(BACKFEED_STATE_COLLECTION).doc(input.workspaceId))).data();
    if (!state || state.runId !== input.runId || (state.mode !== "watching" && state.mode !== "acting")) return false;
    const workspace = (await transaction.get(collection<Workspace>("workspaces").doc(input.workspaceId))).data();
    if (workspace?.settings?.backfeedEnabled !== true || workspace.settings.outreachPaused || !entitlementsFor(workspace).subscriptionActive) return false;
    const rows = [(await transaction.get(refs[0])).data(), (await transaction.get(refs[1])).data()];
    for (const [index, row] of rows.entries()) {
      if (!row || !waitsAtSlot(row, input.workspaceId, sides[index].slot)) return false;
      if (row.currentStepIndex !== sides[index].stepIndex || row.campaignId !== sides[index].campaignId) return false;
      const campaign = (await transaction.get(collection<Campaign>("campaigns").doc(row.campaignId))).data();
      if (!campaign || campaign.workspaceId !== input.workspaceId || queuedSendKind(row, campaign) !== "invite") return false;
    }
    const at = nowIso();
    for (const [index, row] of rows.entries()) {
      const slot = sides[1 - index].slot;
      // A row that still holds a Backfeed slot goes back, on an undo, to where
      // it was before that earlier trade.
      const moved = row!.backfeed?.to === row!.nextActionAt ? row!.backfeed : undefined;
      transaction.update(refs[index], {
        nextActionAt: slot,
        backfeed: { from: moved?.from ?? row!.nextActionAt, to: slot, sender: input.sender, at },
        // Written once and never cleared: see backfeedFirstSlot in types.ts.
        backfeedFirstSlot: row!.backfeedFirstSlot ?? row!.nextActionAt,
        updatedAt: at,
      });
    }
    return true;
  });
}

// Backfeed: puts back the waiting invites it moved in this workspace and
// clears their markers (see planBackfeedRestore). A row that anything else
// re-planned since keeps the time it has now. Each sender's slots change hands
// together or keep their markers for the next call. windowCheck checks the
// send windows of rows that may change time (see planBackfeedRestore).
export async function restoreBackfeedSlots(
  workspaceId: string,
  windowCheck?: (
    rows: Array<{ id: string; campaignId: string; leadId: string }>,
  ) => Promise<(id: string, slot: string) => boolean>,
) {
  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("status", "==", "queued")
    .select(
      "workspaceId", "status", "nextActionAt", "backfeed", "backfeedFirstSlot", "pendingAction", "pausedDeferredAt",
      "inviteCooldownParkedAt", "campaignId", "leadId",
    )
    .get();
  const marked = snap.docs
    .map((doc) => ({ doc, row: doc.data() as CampaignEnrollment }))
    .filter(({ row }) => row.backfeed);
  const inPlace = marked.filter(({ row }) => waitsAtSlot(row, workspaceId, row.backfeed!.to));
  const canTake =
    windowCheck && inPlace.length
      ? await windowCheck(inPlace.map(({ doc, row }) => ({ id: doc.id, campaignId: row.campaignId, leadId: row.leadId })))
      : undefined;
  const plan = new Map(
    planBackfeedRestore(
      inPlace.map(({ doc, row }) => ({
        id: doc.id,
        sender: row.backfeed!.sender,
        slot: row.nextActionAt,
        from: row.backfeed!.from,
        firstSlot: row.backfeedFirstSlot,
      })),
      canTake,
    ).map(({ id, slot }) => [id, slot]),
  );
  // A restore can permute more than two slots. Splitting a sender's batch
  // on a size boundary could leave two invites holding the same slot.
  const bySender = new Map<string, typeof marked>();
  for (const item of marked) {
    const sender = item.row.backfeed!.sender;
    const group = bySender.get(sender) ?? [];
    group.push(item);
    bySender.set(sender, group);
  }
  let moved = 0;
  let left = 0;
  for (const group of bySender.values()) {
    const batch = getDb().batch();
    let changes = 0;
    for (const { doc, row } of group) {
      const slot = plan.get(doc.id) ?? row.nextActionAt;
      batch.update(doc.ref, { nextActionAt: slot, backfeed: FieldValue.delete(), updatedAt: nowIso() }, { lastUpdateTime: doc.updateTime });
      if (slot !== row.nextActionAt) changes += 1;
    }
    try {
      await batch.commit();
      moved += changes;
    } catch (error) {
      left += group.length;
      console.warn(`[backfeed] could not restore ${group.length} invites together:`, error instanceof Error ? error.message : error);
    }
  }
  return { moved, left };
}

// Stops every live sequence for this lead. Sequence-complete enrollments stay
// stopped so a later inbound can still be answered; user-stopped ones get a
// lastError that enrollmentBlocksAiReply recognizes, so AI does not keep talking.
export async function stopLeadOutreach(workspaceId: string, leadId: string, reason = USER_STOPPED_OUTREACH_ERROR) {
  const lead = await findLeadForWorkspace({ workspaceId, leadId });
  if (!lead) throw new Error("Lead not found.");

  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("leadId", "==", leadId)
    .get();
  const live = snap.docs.filter((doc) => {
    const enrollment = doc.data();
    return (
      enrollment.workspaceId === workspaceId &&
      (reason === OWNER_MESSAGED_OUTREACH_ERROR ||
       (enrollment.status !== "stopped" && enrollment.status !== "replied"))
    );
  });

  const now = nowIso();
  for (let index = 0; index < live.length; index += 450) {
    const batch = getDb().batch();
    live.slice(index, index + 450).forEach((doc) =>
      batch.update(doc.ref, {
        status: "stopped",
        pendingAction: FieldValue.delete(),
        pausedDeferredAt: FieldValue.delete(),
        lastError: reason,
        updatedAt: now,
      }),
    );
    await batch.commit();
    const stopped = live.slice(index, index + 450).map((doc) => doc.data())
      .filter((item) => item.status !== "stopped" || item.lastError !== reason);
    if (stopped.length) await recordOutreach(stopped.map((enrollment) => ({
      kind: "decision", workspaceId, leadId, enrollment, at: now,
      result: reason === OWNER_MESSAGED_OUTREACH_ERROR ? "owner-takeover" : "user-stopped",
    })));
  }

  // enrollNewLeadsInCampaign only picks outreachStatus === "new". Leave invited /
  // connected / messaged as-is so agent metrics keep the stage already reached.
  if (lead.outreachStatus === "new" || reason === OWNER_MESSAGED_OUTREACH_ERROR) {
    await updateLead(workspaceId, lead.id, { outreachStatus: "stopped" });
  }

  return live.length;
}

// One-shot claim per (workspace, kind, day) so notifications triggered from
// the automation tick, such as the daily digest and invite-limit alert, send exactly
// once per day even across overlapping or restarted ticks.
export async function claimDailyNotification(workspaceId: string, kind: string, day: string) {
  const ref = getDb()
    .collection("notificationLocks")
    .doc(`${workspaceId}-${kind}-${day}`);

  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    if (snap.exists) return false;
    transaction.set(ref, { workspaceId, kind, day, lastSentAt: Date.now(), updatedAt: nowIso() });
    return true;
  });
}

export async function releaseDailyNotification(workspaceId: string, kind: string, day: string) {
  await getDb()
    .collection("notificationLocks")
    .doc(`${workspaceId}-${kind}-${day}`)
    .delete();
}

// A calendar-day lock can send twice only hours apart across midnight. This
// stable lock enforces an actual elapsed interval. The legacy day documents
// are read during migration so a recent digest is not duplicated on deploy.
export async function claimNotificationAfterInterval(
  workspaceId: string,
  kind: string,
  day: string,
  intervalMs: number,
) {
  const locks = getDb().collection("notificationLocks");
  const ref = locks.doc(`${workspaceId}-${kind}`);
  const currentDayRef = locks.doc(`${workspaceId}-${kind}-${day}`);
  const previousDay = new Date(`${day}T00:00:00.000Z`);
  previousDay.setUTCDate(previousDay.getUTCDate() - 1);
  const previousDayRef = locks.doc(
    `${workspaceId}-${kind}-${previousDay.toISOString().slice(0, 10)}`,
  );
  const now = Date.now();

  return getDb().runTransaction(async (transaction) => {
    const stableSnap = await transaction.get(ref);
    const currentDaySnap = await transaction.get(currentDayRef);
    const previousDaySnap = await transaction.get(previousDayRef);
    const lastSentAt = Math.max(
      Number(stableSnap.data()?.lastSentAt || 0),
      Number(currentDaySnap.data()?.lastSentAt || 0),
      Number(previousDaySnap.data()?.lastSentAt || 0),
    );
    if (!hasIntervalElapsed(lastSentAt, intervalMs, now)) return false;

    transaction.set(ref, {
      workspaceId,
      kind,
      day,
      lastSentAt: now,
      updatedAt: nowIso(),
    });
    return true;
  });
}

export async function releaseNotificationAfterInterval(workspaceId: string, kind: string) {
  await getDb()
    .collection("notificationLocks")
    .doc(`${workspaceId}-${kind}`)
    .delete();
}

export async function claimReplyNotification(
  workspaceId: string,
  leadId: string,
  throttleMs = 10 * 60 * 1000,
) {
  const ref = getDb().collection("notificationLocks").doc(`${workspaceId}-${leadId}-reply`);
  const now = Date.now();

  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const lastSentAt = snap.exists ? Number(snap.data()?.lastSentAt || 0) : 0;
    if (lastSentAt && now - lastSentAt < throttleMs) return false;

    transaction.set(ref, {
      workspaceId,
      leadId,
      kind: "reply",
      lastSentAt: now,
      updatedAt: nowIso(),
    });
    return true;
  });
}

export async function releaseReplyNotification(workspaceId: string, leadId: string) {
  await getDb()
    .collection("notificationLocks")
    .doc(`${workspaceId}-${leadId}-reply`)
    .delete();
}

const OWNER_REQUEST_LOCK_HISTORY = 50;

function ownerRequestLockRef(workspaceId: string, leadId: string) {
  return getDb().collection("notificationLocks").doc(`${workspaceId}-${leadId}-owner-request`);
}

function ownerRequestLockMessageIds(data: FirebaseFirestore.DocumentData | undefined): string[] {
  return Array.isArray(data?.messageIds) ? data.messageIds : [];
}

// A lead can ask for different things over time, so this is once per reply,
// not once per lead. Reply sync reads the same reply again on every pass, long
// after newer replies arrived, so the lock remembers each reply it emailed.
export async function claimOwnerRequestNotification(
  workspaceId: string,
  leadId: string,
  messageId: string,
) {
  const ref = ownerRequestLockRef(workspaceId, leadId);
  return getDb().runTransaction(async (transaction) => {
    const messageIds = ownerRequestLockMessageIds((await transaction.get(ref)).data());
    if (messageIds.includes(messageId)) return false;

    transaction.set(ref, {
      workspaceId,
      leadId,
      kind: "owner-request",
      messageIds: [...messageIds, messageId].slice(-OWNER_REQUEST_LOCK_HISTORY),
      lastSentAt: Date.now(),
      updatedAt: nowIso(),
    });
    return true;
  });
}

// The AI reply asks this before it may write "I'll send it over": the promise
// is only safe when the owner really was emailed about that reply.
export async function ownerWasEmailedAboutRequest(
  workspaceId: string,
  leadId: string,
  messageId: string,
) {
  const snap = await ownerRequestLockRef(workspaceId, leadId).get();
  return ownerRequestLockMessageIds(snap.data()).includes(messageId);
}

// Only this reply is released: a failed send must not reopen older ones.
export async function releaseOwnerRequestNotification(
  workspaceId: string,
  leadId: string,
  messageId: string,
) {
  const ref = ownerRequestLockRef(workspaceId, leadId);
  await getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    if (!snap.exists) return;
    transaction.update(ref, {
      messageIds: ownerRequestLockMessageIds(snap.data()).filter((id) => id !== messageId),
      updatedAt: nowIso(),
    });
  });
}

// Once per lead and outcome: a hot-interest email must not consume the later
// confirmed-booking notification. Both remain individually idempotent.
export async function claimLeadOutcomeNotification(
  workspaceId: string,
  leadId: string,
  kind: LeadOutcomeNotificationKind,
) {
  const ref = getDb()
    .collection("notificationLocks")
    .doc(leadOutcomeNotificationLockId(workspaceId, leadId, kind));

  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    if (snap.exists) return false;
    transaction.set(ref, {
      workspaceId,
      leadId,
      kind,
      lastSentAt: Date.now(),
      updatedAt: nowIso(),
    });
    return true;
  });
}

export async function releaseLeadOutcomeNotification(
  workspaceId: string,
  leadId: string,
  kind: LeadOutcomeNotificationKind,
) {
  await getDb()
    .collection("notificationLocks")
    .doc(leadOutcomeNotificationLockId(workspaceId, leadId, kind))
    .delete();
}

export async function createConversationMessage(input: {
  analytics?: MessageContext;
  fallbackMessageId?: string;
  workspaceId: string;
  leadId: string;
  campaignId?: string;
  userId: string;
  senderName: string;
  body: string;
  direction?: "inbound" | "outbound";
  outboundSource?: ConversationMessage["outboundSource"];
  // Stable provider message id. When set, a message that reply sync reads
  // again is recognized and skipped instead of appending a duplicate.
  providerMessageId?: string;
  // Optional intent classification for the latest inbound reply.
  replyIntent?: Conversation["replyIntent"];
  replyIntentReason?: string;
  replyIntentConfidence?: number;
  replyIntentNextStepHint?: string;
}) {
  const id = `${input.workspaceId}-${input.leadId}`;
  const timestamp = nowIso();
  const ref = collection<Conversation>("conversations").doc(id);
  const inserted = await getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);

    const existingConversation = snap.data();
    if (existingConversation && input.providerMessageId) {
      const existingMessages = existingConversation.messages || [];
      const existingMessage = existingMessages.find(
        (message) => message.id === input.providerMessageId,
      );
      if (existingMessage) {
        const eventId = `message-${input.providerMessageId}`;
        const activityEventRef = getDb()
          .collection("activityEvents")
          .doc(`${input.workspaceId}-${eventId}`);
        transaction.set(
          activityEventRef,
          activityEventData(
            input.workspaceId,
            existingMessage.direction === "outbound" ? "contacted" : "replies",
            existingMessage.createdAt,
          ),
          { merge: true },
        );

        // If the original booking event was lost after the conversation write,
        // a retried webhook can recreate it without counting unrelated later
        // messages as another booking.
        if (existingConversation.meetingBookedAt === existingMessage.createdAt) {
          const meetingEventRef = getDb()
            .collection("activityEvents")
            .doc(`${input.workspaceId}-${eventId}-meeting`);
          transaction.set(
            meetingEventRef,
            activityEventData(
              input.workspaceId,
              "meetingsBooked",
              existingMessage.createdAt,
            ),
            { merge: true },
          );
        }
        return false;
      }
    }

    const message: ConversationMessage = {
      id: input.providerMessageId || input.fallbackMessageId || `${Date.now()}`,
      direction: input.direction || "inbound",
      senderName: input.senderName,
      body: input.body,
      createdAt: timestamp,
      ...(input.direction === "outbound" ? { outboundSource: input.outboundSource || "manual" } : {}),
    };

    const intentPatch =
      input.replyIntent && (input.direction || "inbound") === "inbound"
        ? {
            replyIntent: input.replyIntent,
            replyIntentReason: input.replyIntentReason || "",
            replyIntentConfidence: input.replyIntentConfidence ?? 0,
            replyIntentNextStepHint: input.replyIntentNextStepHint || "",
            replyIntentAt: timestamp,
            ...(input.replyIntent === "meeting_booked" &&
            (input.replyIntentConfidence ?? 1) >= MEETING_BOOKED_CONFIDENCE
              ? { meetingBookedAt: timestamp }
              : {}),
          }
        : {};

    if (snap.exists) {
      transaction.update(ref, {
        status: "open",
        messages: FieldValue.arrayUnion(message),
        updatedAt: timestamp,
        ...intentPatch,
      });
    } else {
      transaction.set(ref, {
        id,
        workspaceId: input.workspaceId,
        leadId: input.leadId,
        ...(input.campaignId === undefined ? {} : { campaignId: input.campaignId }),
        userId: input.userId,
        status: "open",
        messages: [message],
        createdAt: timestamp,
        updatedAt: timestamp,
        ...intentPatch,
      } satisfies Conversation);
    }

    const eventId = `message-${input.providerMessageId || `${input.leadId}-${timestamp}`}`;
    const activityEventRef = getDb()
      .collection("activityEvents")
      .doc(`${input.workspaceId}-${eventId}`);
    transaction.set(
      activityEventRef,
      activityEventData(
        input.workspaceId,
        input.direction === "outbound" ? "contacted" : "replies",
        timestamp,
      ),
      { merge: true },
    );
    if (
      input.replyIntent === "meeting_booked" &&
      (input.replyIntentConfidence ?? 1) >= MEETING_BOOKED_CONFIDENCE
    ) {
      const meetingEventRef = getDb()
        .collection("activityEvents")
        .doc(`${input.workspaceId}-${eventId}-meeting`);
      transaction.set(
        meetingEventRef,
        activityEventData(input.workspaceId, "meetingsBooked", timestamp),
        { merge: true },
      );
    }

    return { message, previous: existingConversation?.messages || [], campaignId: existingConversation?.campaignId };
  });
  if (input.direction === "outbound" && input.outboundSource !== "automation") {
    await stopLeadOutreach(input.workspaceId, input.leadId, OWNER_MESSAGED_OUTREACH_ERROR);
  }
  if (inserted) {
    await recordOutreach({
      ...input.analytics,
      workspaceId: input.workspaceId, leadId: input.leadId,
      campaignId: input.campaignId || inserted.campaignId,
      kind: inserted.message.direction, at: timestamp, messageId: inserted.message.id,
      body: input.body, previous: inserted.previous,
    });
  }
  return Boolean(inserted);
}

export async function setConversationReplyIntent(
  workspaceId: string,
  leadId: string,
  intent: {
    intent: NonNullable<Conversation["replyIntent"]>;
    reason: string;
    confidence: number;
    nextStepHint?: string;
    ownerRequest?: string;
  },
) {
  const id = `${workspaceId}-${leadId}`;
  const timestamp = nowIso();
  const conversationRef = collection<Conversation>("conversations").doc(id);
  const batch = getDb().batch();
  batch.set(
    conversationRef,
    {
      replyIntent: intent.intent,
      replyIntentReason: intent.reason,
      replyIntentConfidence: intent.confidence,
      replyIntentNextStepHint: intent.nextStepHint || "",
      // Always written, so a later reply that asks for nothing clears it.
      replyOwnerRequest: intent.ownerRequest || "",
      replyIntentAt: timestamp,
      ...(intent.intent === "meeting_booked" &&
      intent.confidence >= MEETING_BOOKED_CONFIDENCE
        ? { meetingBookedAt: timestamp }
        : {}),
      updatedAt: timestamp,
    },
    { merge: true },
  );

  if (intent.intent === "meeting_booked" && intent.confidence >= MEETING_BOOKED_CONFIDENCE) {
    const activityEventRef = getDb()
      .collection("activityEvents")
      .doc(`${workspaceId}-conversation-${leadId}-meeting`);
    batch.set(
      activityEventRef,
      activityEventData(workspaceId, "meetingsBooked", timestamp),
      { merge: true },
    );
  }
  await batch.commit();
}

export async function completeConversationManualFollowUp(workspaceId: string, leadId: string) {
  const timestamp = nowIso();
  await collection<Conversation>("conversations")
    .doc(`${workspaceId}-${leadId}`)
    .update({
      manualFollowUpCompletedAt: timestamp,
      updatedAt: timestamp,
    });
  await recordOutreach({ kind: "follow_up", workspaceId, leadId, at: timestamp });
}

export async function listConversations(workspaceId: string, limit = 100) {
  const capped = Math.min(Math.max(limit, 1), 500);
  try {
    const snap = await collection<Conversation>("conversations")
      .where("workspaceId", "==", workspaceId)
      .orderBy("updatedAt", "desc")
      .limit(capped)
      .get();
    return snap.docs.map((doc) => doc.data());
  } catch (error) {
    console.warn(
      "[data] ordered conversation query failed; using capped scan:",
      error instanceof Error ? error.message : error,
    );
    const snap = await collection<Conversation>("conversations")
      .where("workspaceId", "==", workspaceId)
      .limit(capped)
      .get();
    return snap.docs
      .map((doc) => doc.data())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}

/** Server-side paginated conversation read for complete activity aggregation. */
export async function listConversationsForActivity(workspaceId: string) {
  const conversations: Conversation[] = [];
  const pageSize = 250;
  let lastDoc: FirebaseFirestore.QueryDocumentSnapshot<Conversation> | undefined;

  while (true) {
    let query: FirebaseFirestore.Query<Conversation> = collection<Conversation>("conversations")
      .where("workspaceId", "==", workspaceId)
      .orderBy("__name__", "asc")
      .limit(pageSize);
    if (lastDoc) query = query.startAfter(lastDoc);
    const snap = await query.get();
    conversations.push(...snap.docs.map((doc) => doc.data()));
    if (snap.size < pageSize) break;
    lastDoc = snap.docs[snap.docs.length - 1];
  }

  return conversations;
}

export async function getConversation(workspaceId: string, leadId: string) {
  const snap = await collection<Conversation>("conversations")
    .doc(`${workspaceId}-${leadId}`)
    .get();
  return snap.exists ? snap.data() || null : null;
}

// Sequence sends and the latest inbound, per lead. The Actions / Leads
// schedule marks completed steps with real send times, and must ignore
// outbound rows after the first reply so an AI answer cannot look like the
// next canned follow-up already went out.
export type OutreachConversationFacts = {
  sequenceOutboundAts: string[];
  // The last message Omentir sent, not one the owner typed.
  lastAutomatedAt?: string;
  lastInboundAt?: string;
  lastInboundBody?: string;
};

export async function getOutreachConversationFactsByLeadIds(
  workspaceId: string,
  leadIds: string[],
): Promise<Map<string, OutreachConversationFacts>> {
  const unique = [...new Set(leadIds.filter(Boolean))];
  const out = new Map<string, OutreachConversationFacts>();
  if (!unique.length) return out;

  const conversations = collection<Conversation>("conversations");
  for (let i = 0; i < unique.length; i += 300) {
    const refs = unique.slice(i, i + 300).map((leadId) => conversations.doc(`${workspaceId}-${leadId}`));
    const snaps = await getDb().getAll(...refs);
    for (const snap of snaps) {
      const data = snap.data() as Conversation | undefined;
      if (!data || data.workspaceId !== workspaceId) continue;
      const inbound = lastInboundMessage(data.messages || []);
      out.set(data.leadId, {
        sequenceOutboundAts: sequenceOutboundMessageTimes(data.messages || []),
        lastAutomatedAt: (data.messages || []).findLast(
          (message) => message.direction === "outbound" && message.outboundSource !== "manual",
        )?.createdAt,
        lastInboundAt: inbound?.createdAt,
        lastInboundBody: inbound?.body,
      });
    }
  }
  return out;
}

export async function logAutomationRun(run: Omit<AutomationRun, "id" | "createdAt">) {
  const ref = collection<AutomationRun>("automationRuns").doc();
  // Callers pass workspaceId: undefined for global events (e.g. webhook events
  // that arrive without one); Firestore rejects undefined properties outright.
  await ref.set(omitUndefined({ ...run, id: ref.id, createdAt: nowIso() }));
}

// Cap is intentional: activity feeds and digests only need recent runs. A
// full-collection scan per workspace previously loaded 10k+ docs (30s–300s)
// and surfaced as browser "TypeError: network error" when the tunnel/SSR
// request died mid-flight.
const AUTOMATION_RUNS_MAX_LIMIT = 2000;

export async function listAutomationRuns(workspaceId: string, limit = 100) {
  const capped = Math.min(Math.max(limit, 1), AUTOMATION_RUNS_MAX_LIMIT);
  const fields = ["id", "workspaceId", "kind", "status", "message", "createdAt"] as const;

  try {
    // Requires composite index (workspaceId ASC, createdAt DESC).
    const snap = await collection<AutomationRun>("automationRuns")
      .where("workspaceId", "==", workspaceId)
      .orderBy("createdAt", "desc")
      .limit(capped)
      .select(...fields)
      .get();
    return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }) as AutomationRun);
  } catch (error) {
    // Index may still be building after deploy. Never fall back to an unbounded
    // scan - that is the failure mode that hung page loads for minutes.
    console.warn(
      "[data] listAutomationRuns ordered query failed; using capped scan:",
      error instanceof Error ? error.message : error,
    );
    const scanLimit = Math.min(Math.max(capped, 100), 500);
    const snap = await collection<AutomationRun>("automationRuns")
      .where("workspaceId", "==", workspaceId)
      .select(...fields)
      .limit(scanLimit)
      .get();
    return snap.docs
      .map((doc) => ({ id: doc.id, ...doc.data() }) as AutomationRun)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, capped);
  }
}

// Durable Activity Overview: per-day found/contacted/replies/bookings that outlive
// agent and lead deletes. Docs are never deleted with agents; merge uses max()
// so a later live recompute cannot shrink history after a delete snapshot.
type ActivityMetric = "found" | "contacted" | "replies" | "meetingsBooked";

function activityEventData(
  workspaceId: string,
  metric: ActivityMetric,
  timestamp: string,
) {
  return {
    workspaceId,
    day: timestamp.slice(0, 10),
    metric,
    createdAt: timestamp,
  };
}

async function recordActivityEvent(
  workspaceId: string,
  eventId: string,
  metric: ActivityMetric,
  timestamp = nowIso(),
) {
  await getDb()
    .collection("activityEvents")
    .doc(`${workspaceId}-${eventId}`)
    .set(activityEventData(workspaceId, metric, timestamp), { merge: true });
}

export async function listActivityDays(workspaceId: string, limit = 120) {
  const activityDaysLimit = Math.max(1, Math.min(limit, 400));
  const [snap, eventSnap] = await Promise.all([
    (async () => {
      try {
        return await getDb()
          .collection("activityDays")
          .where("workspaceId", "==", workspaceId)
          .orderBy("day", "desc")
          .limit(activityDaysLimit)
          .get();
      } catch (error) {
        console.warn(
          "[data] ordered activity-day query failed; using capped scan:",
          error instanceof Error ? error.message : error,
        );
        return getDb()
          .collection("activityDays")
          .where("workspaceId", "==", workspaceId)
          .limit(activityDaysLimit)
          .get();
      }
    })(),
    (async (): Promise<{ docs: Array<{ data(): FirebaseFirestore.DocumentData }> }> => {
      try {
        return await getDb()
          .collection("activityEvents")
          .where("workspaceId", "==", workspaceId)
          .orderBy("createdAt", "desc")
          .limit(5000)
          .get();
      } catch (error) {
        // An unordered limit(5000) is a random subset and was taking ~20s on
        // Overview. activityDays already holds durable totals; skip events
        // until the workspaceId+createdAt index is serving.
        console.warn(
          "[data] ordered activity-event query failed; using activityDays only:",
          error instanceof Error ? error.message : error,
        );
        return { docs: [] };
      }
    })(),
  ]);

  const days = snap.docs
    .map((doc) => {
      const data = doc.data() as ActivityDay;
      return {
        id: doc.id,
        workspaceId: data.workspaceId || workspaceId,
        day: data.day || "",
        found: Number(data.found || 0),
        contacted: Number(data.contacted || 0),
        replies: Number(data.replies || 0),
        meetingsBooked: Number(data.meetingsBooked || 0),
        updatedAt: data.updatedAt || "",
      } satisfies ActivityDay;
    })
    .filter((day) => Boolean(day.day))
    .sort((a, b) => a.day.localeCompare(b.day));
  const byDay = new Map(days.map((day) => [day.day, day]));
  const eventCounts = new Map<string, Record<string, number>>();
  for (const doc of eventSnap.docs) {
    const event = doc.data();
    if (!event.day || !event.metric) continue;
    const counts = eventCounts.get(event.day) || {};
    counts[event.metric] = (counts[event.metric] || 0) + 1;
    eventCounts.set(event.day, counts);
  }
  for (const [day, counts] of eventCounts) {
    const current = byDay.get(day) || {
      id: `${workspaceId}-${day}`,
      workspaceId,
      day,
      found: 0,
      contacted: 0,
      replies: 0,
      meetingsBooked: 0,
      updatedAt: "",
    };
    for (const metric of ["found", "contacted", "replies", "meetingsBooked"] as const) {
      current[metric] = Math.max(current[metric], counts[metric] || 0);
    }
    byDay.set(day, current);
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

async function mapInBatches<T>(
  items: T[],
  batchSize: number,
  fn: (item: T) => Promise<void>,
) {
  const size = Math.max(1, batchSize);
  for (let index = 0; index < items.length; index += size) {
    await Promise.all(items.slice(index, index + size).map((item) => fn(item)));
  }
}

/** Max-merge day totals into activityDays. Safe to call before deletes. */
export async function persistActivityTotals(
  workspaceId: string,
  points: ActivityDayTotals[],
) {
  if (!points.length) return 0;

  let written = 0;
  await mapInBatches(points, 8, async (point) => {
    if (!point.dateKey) return;
    const ref = getDb().collection("activityDays").doc(`${workspaceId}-${point.dateKey}`);
    let didWrite = false;
    await getDb().runTransaction(async (transaction) => {
      const snap = await transaction.get(ref);
      const existing = snap.exists ? (snap.data() as ActivityDay) : null;
      const next = {
        workspaceId,
        day: point.dateKey,
        found: Math.max(Number(existing?.found || 0), Number(point.found || 0)),
        contacted: Math.max(Number(existing?.contacted || 0), Number(point.contacted || 0)),
        replies: Math.max(Number(existing?.replies || 0), Number(point.replies || 0)),
        meetingsBooked: Math.max(
          Number(existing?.meetingsBooked || 0),
          Number(point.meetingsBooked || 0),
        ),
        updatedAt: nowIso(),
      };
      if (
        existing &&
        Number(existing.found || 0) === next.found &&
        Number(existing.contacted || 0) === next.contacted &&
        Number(existing.replies || 0) === next.replies &&
        Number(existing.meetingsBooked || 0) === next.meetingsBooked
      ) {
        return;
      }
      transaction.set(ref, next, { merge: true });
      didWrite = true;
    });
    if (didWrite) written += 1;
  });
  return written;
}

/**
 * Recompute durable activity from whatever CRM rows still exist and max-merge.
 * Safe to call on dashboard load: never shrinks history after a prior snapshot.
 */
export async function reconcileActivityFromLive(
  workspaceId: string,
  input: {
    leads: Array<Pick<Lead, "id" | "createdAt" | "updatedAt" | "outreachStatus">>;
    enrollments: Array<
      Pick<CampaignEnrollment, "leadId" | "status" | "createdAt" | "updatedAt">
    >;
    conversations: Array<
      Pick<Conversation, "messages" | "replyIntent" | "replyIntentAt" | "meetingBookedAt">
    >;
  },
) {
  const points = buildActivityTotalsFromLive(input);
  if (!points.length) return 0;
  return persistActivityTotals(workspaceId, points);
}

// The quota day is the workspace's LOCAL calendar day. Keying on the UTC day
// meant a US workspace's "daily" allowance reset mid-afternoon, and because
// quota-blocked enrollments retry hourly, the whole day's volume resumed the
// moment the UTC boundary passed - a ~100-minute burst at 00:00 UTC (20:00
// local in New York, 05:30 in Kolkata) rather than a drip through the day.
// The doc id keeps its `${workspaceId}-YYYY-MM-DD` shape; only the date it
// resolves to moves, so a workspace may get one extra partial day's allowance
// on rollout. Under-sending is the only alternative and a single day's overlap
// is the cheaper side of that trade.
//
// `timezone` is required on every caller rather than defaulting to UTC: a
// caller that forgets it would silently count against a DIFFERENT usageDays
// document than the automation tick, so the same day's limit could be spent
// twice. Pass `undefined` explicitly only where no workspace is in scope.
function quotaDayKey(timezone: string | undefined) {
  return zonedParts(timezone, Date.now()).dayKey;
}

// Invite and message caps are per LinkedIn account: LinkedIn rate-limits each
// account, and sender rotation only spreads volume if every sender gets its
// own allowance. They count in `sender-<account>-<day>` docs. The old
// workspace-wide doc is still added on read: on the day this shipped it held
// that day's sends, and every day after it has no invites or messages left in
// it, so adding it can only under-send. "leadFilters" stays per workspace.
function usageRefs(
  workspaceId: string,
  day: string,
  kind: "invites" | "messages" | "leadFilters",
  linkedInAccountId?: string,
) {
  const workspaceRef = getDb().collection("usageDays").doc(`${workspaceId}-${day}`);
  const senderRef =
    linkedInAccountId && kind !== "leadFilters"
      ? getDb().collection("usageDays").doc(`sender-${cleanId(linkedInAccountId)}-${day}`)
      : null;
  return { workspaceRef, senderRef };
}

export async function hasDailyQuotaRemaining(
  workspaceId: string,
  kind: "invites" | "messages" | "leadFilters",
  limit: number,
  timezone: string | undefined,
  linkedInAccountId?: string,
) {
  const today = quotaDayKey(timezone);
  const { workspaceRef, senderRef } = usageRefs(workspaceId, today, kind, linkedInAccountId);
  const [workspaceSnap, senderSnap] = await Promise.all([
    workspaceRef.get(),
    senderRef ? senderRef.get() : null,
  ]);
  const current =
    Number(workspaceSnap.data()?.[kind] || 0) + Number(senderSnap?.data()?.[kind] || 0);
  return current < limit;
}

// How much of each local day's allowance is already spent, for the planner's
// usedByDay input. Only today is read: nothing has been sent on a future day,
// and the planner counts what is queued there from the reserved sends. Pass the
// sending account for its own count; without one this is the old workspace-wide
// total.
export async function getDailyQuotaUsage(
  workspaceId: string,
  timezone: string | undefined,
  linkedInAccountId?: string,
) {
  const today = quotaDayKey(timezone);
  const { workspaceRef, senderRef } = usageRefs(workspaceId, today, "invites", linkedInAccountId);
  const [workspaceSnap, senderSnap] = await Promise.all([
    workspaceRef.get(),
    senderRef ? senderRef.get() : null,
  ]);
  const data = workspaceSnap.data() || {};
  const sender = senderSnap?.data() || {};
  return {
    [today]: {
      invites: Number(data.invites || 0) + Number(sender.invites || 0),
      messages: Number(data.messages || 0) + Number(sender.messages || 0),
    },
  };
}

// The daily discovered-lead target is per agent, not per workspace: a
// workspace running three agents should get three agents' worth of leads, and
// one agent's early-morning run must not starve the others. Keyed like the
// per-account profile-view budget (`account-...` docs) in the same collection.
export async function getDailyLeadDiscoveryUsage(
  agentId: string,
  timezone: string | undefined,
) {
  const day = quotaDayKey(timezone);
  const snap = await getDb().collection("usageDays").doc(`agent-${agentId}-${day}`).get();
  const data = snap.data() || {};
  return {
    day,
    discoveredLeads: Math.max(0, Number(data.discoveredLeads || 0)),
    attempts: Math.max(0, Number(data.leadDiscoveryAttempts || 0)),
  };
}

export async function recordDailyLeadDiscoveryRun(
  workspaceId: string,
  agentId: string,
  timezone: string | undefined,
  leadsAdded: number,
) {
  const day = quotaDayKey(timezone);
  const ref = getDb().collection("usageDays").doc(`agent-${agentId}-${day}`);

  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const data = snap.exists ? snap.data() || {} : {};
    const discoveredLeads =
      Math.max(0, Number(data.discoveredLeads || 0)) + Math.max(0, leadsAdded);
    const attempts = Math.max(0, Number(data.leadDiscoveryAttempts || 0)) + 1;

    transaction.set(
      ref,
      {
        workspaceId,
        agentId,
        day,
        discoveredLeads,
        leadDiscoveryAttempts: attempts,
        updatedAt: nowIso(),
      },
      { merge: true },
    );

    return { day, discoveredLeads, attempts };
  });
}

// Reserves one unit of today's quota. Call this only after the LinkedIn send
// succeeds - failed LinkedIn sends must not burn the daily budget, or the
// rest of the day is stuck on invite-limit / message-limit with zero outreach.
// "leadFilters" is the exception: it caps model spend, so it is reserved before
// the Jev call, which keeps parallel agents from overshooting the cap.
export async function consumeDailyQuota(
  workspaceId: string,
  kind: "invites" | "messages" | "leadFilters",
  limit: number,
  timezone: string | undefined,
  linkedInAccountId?: string,
) {
  const today = quotaDayKey(timezone);
  const { workspaceRef, senderRef } = usageRefs(workspaceId, today, kind, linkedInAccountId);
  const ref = senderRef ?? workspaceRef;

  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const legacy = senderRef ? await transaction.get(workspaceRef) : null;
    const data = snap.exists ? snap.data() || {} : {};
    const current = Number(data[kind] || 0);

    if (current + Number(legacy?.data()?.[kind] || 0) >= limit) return false;

    transaction.set(
      ref,
      {
        workspaceId,
        day: today,
        ...(senderRef ? { linkedInAccountId } : {}),
        [kind]: current + 1,
        updatedAt: nowIso(),
      },
      { merge: true },
    );
    return true;
  });
}

// Live LinkedIn profile views (/users/{id} reads) are the access pattern
// LinkedIn's "high volume of profile data" enforcement flags, so they share a
// persistent per-account daily budget. Firestore-backed (unlike the old
// in-process counter) so restarts and multiple server processes cannot reset
// or multiply the one limit protecting the customer's account. Any failure
// reads as "budget spent" - under-viewing is the safe direction.
export async function consumeProfileViewBudget(accountId: string, limit: number) {
  const today = new Date().toISOString().slice(0, 10);
  const ref = getDb()
    .collection("usageDays")
    .doc(`account-${cleanId(accountId)}-${today}`);

  try {
    return await getDb().runTransaction(async (transaction) => {
      const snap = await transaction.get(ref);
      const current = Number(snap.data()?.profileViews || 0);
      if (current >= limit) return false;

      transaction.set(
        ref,
        {
          accountId,
          day: today,
          profileViews: current + 1,
          updatedAt: nowIso(),
        },
        { merge: true },
      );
      return true;
    });
  } catch (error) {
    console.error("[data] profile view budget check failed:", error);
    return false;
  }
}

const AVATAR_VIEW_MIN_SPACING_MS = 2_000;

export type AvatarViewBudgetResult = "ok" | "throttled" | "exhausted";

export async function consumeAvatarViewBudget(
  accountId: string,
  limit: number,
): Promise<AvatarViewBudgetResult> {
  const today = new Date().toISOString().slice(0, 10);
  const ref = getDb()
    .collection("usageDays")
    .doc(`account-${cleanId(accountId)}-${today}`);

  try {
    return await getDb().runTransaction(async (transaction) => {
      const snap = await transaction.get(ref);
      const current = Number(snap.data()?.avatarViews || 0);
      if (current >= limit) return "exhausted";

      const now = Date.now();
      const lastAt = Number(snap.data()?.lastAvatarViewAt || 0);
      // In-process waits do not serialize across PM2 workers. Opening /leads
      // used to fire dozens of profile visits at once on production.
      if (lastAt && now - lastAt < AVATAR_VIEW_MIN_SPACING_MS) return "throttled";

      transaction.set(
        ref,
        {
          accountId,
          day: today,
          avatarViews: current + 1,
          lastAvatarViewAt: now,
          updatedAt: nowIso(),
        },
        { merge: true },
      );
      return "ok";
    });
  } catch (error) {
    console.error("[data] avatar view budget check failed:", error);
    return "throttled";
  }
}

// Where the tick's enrollment sync left off. See enrollment-sync.ts.
export async function getEnrollmentSyncState(): Promise<EnrollmentSyncState> {
  const locks = getDb().collection("automationLocks");
  const [stateSnap, requestsSnap] = await getDb().getAll(
    locks.doc(ENROLLMENT_SYNC_STATE_ID),
    locks.doc(ENROLLMENT_RESYNC_REQUESTS_ID),
  );
  const data = stateSnap.data() || {};
  const map = (value: unknown) => (value && typeof value === "object" ? value : {});
  return {
    cursorAt: typeof data.cursorAt === "string" ? data.cursorAt : undefined,
    fullSyncAt: Number(data.fullSyncAt) || undefined,
    workspaceKeys: map(data.workspaceKeys) as Record<string, string>,
    retryAt: map(data.retryAt) as Record<string, number>,
    resyncRequestedAt: map(requestsSnap.data()?.requestedAt) as Record<string, string>,
  };
}

// Replaces the whole record: a workspace left out of workspaceKeys must lose
// its key, so that it is read in full the next time it is synced.
export async function saveEnrollmentSyncState(
  state: Required<Omit<EnrollmentSyncState, "resyncRequestedAt">>,
) {
  await getDb()
    .collection("automationLocks")
    .doc(ENROLLMENT_SYNC_STATE_ID)
    .set({ ...state, updatedAt: nowIso() });
}

// Interval claim for recurring background tasks (webhook registration, the
// per-account acceptance sweep, reply sync). Returns null while the interval
// since the last run has not elapsed; on a successful claim returns the
// previous run's epoch ms (0 for the first run) so pollers can use it as a
// change cursor.
export async function claimSystemTask(taskId: string, intervalMs: number) {
  const ref = getDb().collection("automationLocks").doc(`task-${cleanId(taskId)}`);

  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const lastRunAt = snap.exists ? Number(snap.data()?.lastRunAt || 0) : 0;
    const now = Date.now();

    if (lastRunAt && now - lastRunAt < intervalMs) return null;

    transaction.set(ref, { taskId, lastRunAt: now, updatedAt: nowIso() });
    return { previousRunAt: lastRunAt, claimedAt: now };
  });
}

export async function releaseSystemTask(taskId: string, restore?: { previousRunAt: number; claimedAt: number }) {
  const ref = getDb().collection("automationLocks").doc(`task-${cleanId(taskId)}`);
  if (!restore) return ref.delete();
  await getDb().runTransaction(async (transaction) => {
    const current = await transaction.get(ref);
    if (current.data()?.lastRunAt !== restore.claimedAt) return;
    transaction.set(ref, { taskId, lastRunAt: restore.previousRunAt, updatedAt: nowIso() });
  });
}

// Persistent per-account action drip: at most one outbound action per account
// per SPACING_MINUTES, across ticks, webhooks and manual runs. This used to
// cover invites only, so messages and AI replies had no spacing at all and
// went 1-3 per two-minute tick. Now invites, follow-ups and replies share one
// line, which is what the planner in send-schedule.ts allocates against.
// Claimed transactionally before the send; returns null when the slot is
// claimed, or the ISO time the next action is allowed. A claimed slot that
// ends up not sending under-sends rather than over-sends - the safe direction.
//
// Scoped per LinkedIn account, not per workspace: the spacing exists to look
// human to LinkedIn, which rate-checks per account.
export async function claimActionSlot(workspaceId: string, linkedInAccountId: string) {
  // Distinct from the old `inviteSpacing` collection: the semantics changed
  // (all actions, not just invites), so starting a fresh doc avoids inheriting
  // an invite-only cursor. Worst case one extra action in the first window
  // after rollout.
  const ref = getDb().collection("actionSpacing").doc(linkedInAccountId);
  const intervalMs = SPACING_MINUTES * 60 * 1000;

  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const lastSentAt = snap.exists ? Number(snap.data()?.lastSentAt || 0) : 0;
    const now = Date.now();

    if (lastSentAt && now - lastSentAt < intervalMs) {
      return new Date(lastSentAt + intervalMs).toISOString();
    }

    transaction.set(ref, {
      workspaceId,
      linkedInAccountId,
      lastSentAt: now,
      updatedAt: nowIso(),
    });
    return null;
  });
}

// A person replying from the Messages inbox is a normal conversation, not
// automation, so it never waits on the spacing gate. It still records the send
// so the next automated action on this account waits a full interval.
export async function recordManualActionSlot(workspaceId: string, linkedInAccountId: string) {
  await getDb().collection("actionSpacing").doc(linkedInAccountId).set(
    {
      workspaceId,
      linkedInAccountId,
      lastSentAt: Date.now(),
      updatedAt: nowIso(),
    },
    { merge: true },
  );
}

// Last send per LinkedIn account row, automated or manual, read from the docs
// the two functions above write. An account that never sent is absent.
export async function listLastActionTimes(linkedInAccountIds: string[]) {
  const ids = [...new Set(linkedInAccountIds.filter(Boolean))];
  const times = new Map<string, number>();
  if (!ids.length) return times;
  const snaps = await getDb().getAll(
    ...ids.map((id) => getDb().collection("actionSpacing").doc(id)),
  );
  for (const snap of snaps) {
    const lastSentAt = Number(snap.data()?.lastSentAt || 0);
    if (lastSentAt) times.set(snap.id, lastSentAt);
  }
  return times;
}

// Single-flight lock for the automation tick so overlapping cron runs (a long
// run still in progress when the next fires) can't double-send invites or
// messages. Scheduled callers can also enforce a minimum start interval so
// multiple PM2 processes or cron sources do not multiply the send cadence.
// The lock auto-expires after ttlMs so a crashed tick can't wedge it.
export async function acquireTickLock(
  lockId: string,
  ttlMs: number,
  minimumStartIntervalMs = 0,
): Promise<string | null> {
  const ref = getDb().collection("automationLocks").doc(lockId);
  const now = Date.now();
  const ownerToken = randomBytes(24).toString("hex");

  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const lockedAt = snap.exists ? Number(snap.data()?.lockedAt || 0) : 0;
    const lastStartedAt = snap.exists ? Number(snap.data()?.lastStartedAt || 0) : 0;

    if (lockedAt && now - lockedAt < ttlMs) return null;
    if (minimumStartIntervalMs && lastStartedAt && now - lastStartedAt < minimumStartIntervalMs) {
      return null;
    }

    transaction.set(ref, {
      lockedAt: now,
      lastStartedAt: now,
      ownerToken,
      updatedAt: nowIso(),
    });
    return ownerToken;
  });
}

export async function renewTickLock(lockId: string, ownerToken: string) {
  const ref = getDb().collection("automationLocks").doc(lockId);
  const now = Date.now();

  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    if (snap.data()?.ownerToken !== ownerToken) return false;
    transaction.update(ref, { lockedAt: now, updatedAt: nowIso() });
    return true;
  });
}

export async function releaseTickLock(lockId: string, ownerToken: string) {
  const ref = getDb().collection("automationLocks").doc(lockId);
  await getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    if (snap.data()?.ownerToken !== ownerToken) return;
    transaction.update(ref, {
      lockedAt: 0,
      ownerToken: FieldValue.delete(),
      updatedAt: nowIso(),
    });
  });
}

function inviteSafetyLockId(
  kind: "invite-cooldown" | "invite-limit-signals",
  workspaceId: string,
  linkedInAccountId: string,
) {
  return `${kind}-${workspaceId}-${cleanId(linkedInAccountId)}`;
}

export type InviteCooldownRecord = {
  until: string;
  stage: number;
  active: boolean;
};

function inviteCooldownStage(value: unknown) {
  return typeof value === "number" && value >= 1 ? Math.min(value, 2) : 1;
}

// LinkedIn invitation restrictions are per connected account, not per
// workspace. Keeping the breaker account-scoped prevents one restricted
// account from freezing outreach on every other connected account.
export async function setInviteCooldown(
  workspaceId: string,
  linkedInAccountId: string,
  until: string,
  stage = 1,
) {
  // Full replace so a new window wipes probedAt and the next pause gets one
  // fresh probe.
  await getDb()
    .collection("automationLocks")
    .doc(inviteSafetyLockId("invite-cooldown", workspaceId, linkedInAccountId))
    .set({
      workspaceId,
      linkedInAccountId,
      until,
      stage: inviteCooldownStage(stage),
      updatedAt: nowIso(),
    });
}

// Includes an expired window so the next arm can escalate from 6 hours to
// 3 days / next Monday instead of repeating the short pause forever.
export async function getInviteCooldownRecord(workspaceId: string, linkedInAccountId: string) {
  const snap = await getDb()
    .collection("automationLocks")
    .doc(inviteSafetyLockId("invite-cooldown", workspaceId, linkedInAccountId))
    .get();
  const until = snap.data()?.until;
  if (typeof until !== "string") return null;
  return {
    until,
    stage: inviteCooldownStage(snap.data()?.stage),
    active: until > nowIso(),
  } satisfies InviteCooldownRecord;
}

export async function getInviteCooldown(workspaceId: string, linkedInAccountId: string) {
  const record = await getInviteCooldownRecord(workspaceId, linkedInAccountId);
  return record?.active ? record.until : null;
}

// One live invite attempt per cooldown window. A successful probe clears the
// breaker (see clearInviteCooldown). Without this, a false pause would sit
// idle for hours while the LinkedIn app still accepted Connect.
export async function claimInviteCooldownProbe(workspaceId: string, linkedInAccountId: string) {
  const ref = getDb()
    .collection("automationLocks")
    .doc(inviteSafetyLockId("invite-cooldown", workspaceId, linkedInAccountId));

  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const until = snap.data()?.until;
    if (typeof until !== "string" || until <= nowIso()) return false;
    if (typeof snap.data()?.probedAt === "string") return false;
    transaction.update(ref, { probedAt: nowIso(), updatedAt: nowIso() });
    return true;
  });
}

export async function clearInviteCooldown(workspaceId: string, linkedInAccountId: string) {
  try {
    const ref = getDb()
      .collection("automationLocks")
      .doc(inviteSafetyLockId("invite-cooldown", workspaceId, linkedInAccountId));
    // Runs after every successful invite, so only pay for the wake when a
    // breaker was actually lifted early.
    const snap = await ref.get();
    if (!snap.exists) return;
    await ref.delete();
    const until = snap.data()?.until;
    if (typeof until === "string" && until > nowIso()) {
      await wakeInviteCooldownParkedEnrollments(workspaceId);
    }
  } catch (error) {
    console.error("[automation] failed to clear invite cooldown:", error);
  }
}

// Invites parked until a breaker's end (inviteCooldownParkedAt) come back into
// the due window as soon as the breaker lifts. Enrollments on another account
// that is still cooling just re-park on their next run.
async function wakeInviteCooldownParkedEnrollments(workspaceId: string) {
  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("status", "in", DUE_ENROLLMENT_STATUSES)
    .get();
  const now = nowIso();
  const parked = snap.docs.filter((doc) => doc.data().inviteCooldownParkedAt);
  for (let index = 0; index < parked.length; index += 400) {
    const batch = getDb().batch();
    for (const doc of parked.slice(index, index + 400)) {
      batch.update(doc.ref, {
        nextActionAt: now,
        inviteCooldownParkedAt: FieldValue.delete(),
        updatedAt: now,
      });
    }
    await batch.commit();
  }
}

// Rolling tally of distinct leads whose invite was rejected with
// cannot_resend_yet; see addInviteLimitSignal for why one rejection must not
// arm the account cooldown. Signals are isolated per LinkedIn account. Returns
// the distinct-lead count so the caller can compare it against the threshold.
export async function recordInviteLimitSignal(
  workspaceId: string,
  linkedInAccountId: string,
  leadId: string,
) {
  const ref = getDb()
    .collection("automationLocks")
    .doc(inviteSafetyLockId("invite-limit-signals", workspaceId, linkedInAccountId));
  const snap = await ref.get();
  const prior = (snap.data()?.signals as Record<string, string> | undefined) ?? {};
  const signals = addInviteLimitSignal(prior, leadId, nowIso());
  await ref.set({ workspaceId, linkedInAccountId, signals, updatedAt: nowIso() });
  return Object.keys(signals).length;
}

// A successful invite proves the account is not invite-limited, so pending
// rejection signals are stale. Never throws: the invite already went out, and
// the caller must still record it on the enrollment.
export async function clearInviteLimitSignals(workspaceId: string, linkedInAccountId: string) {
  try {
    await getDb()
      .collection("automationLocks")
      .doc(inviteSafetyLockId("invite-limit-signals", workspaceId, linkedInAccountId))
      .delete();
  } catch (error) {
    console.error("[automation] failed to clear invite limit signals:", error);
  }
}
