import "server-only";
import { isDeepStrictEqual } from "node:util";

import { createHash, randomBytes } from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import { hashAgentApiToken } from "@/lib/agent-api-token";
import { DEFAULT_APP_THEME, isAppTheme, type AppTheme } from "@/lib/app-theme";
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
import { unreadablePlaces } from "./geo";
import { sendWindowTimeZoneForLead } from "./lead-time-zone";
import { capturePostHogEvent } from "@/lib/posthog-server";
import { OUTREACH_COLLECTION, outreachLeadKey, recordOutreach, type MessageContext, type OutreachInput } from "./outreach-events";
import { workspaceLeadHistoryRefs } from "./workspace-lead-history";
import { addInviteLimitSignal } from "./outreach-rules";
import { intentProduct } from "./intent-scoring";
import { BACKFEED_RESULTS_COLLECTION, BACKFEED_STATE_COLLECTION, MISSING_ACCOUNT_ERROR, planBackfeedRestore, type BackfeedState } from "./backfeed";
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
import { isOriginalWorkspace, ownerBillingWorkspaceIds, workspaceBelongsToOwner } from "@/lib/workspace-ownership";
import {
  extraLinkedInSeatsCount,
  mergeLinkedInSeatFields,
  overlayOwnerExtraLinkedInSeats,
} from "@/lib/linkedin-seat-pricing";
import { httpsAvatarUrl } from "@/lib/lead-avatar";
import { lastInboundMessage, sequenceOutboundMessageTimes } from "./action-timeline";
import { queueLeadAvatarPersist } from "./lead-avatar-cache";
import { checksWanted, shareLeadChecks, type AgentToCome, type LeadCheckUse } from "./lead-check-share";
import {
  canEnrollLeadForOutreach,
  enrollmentBlocksAiReply,
  enrollmentIsTerminalForSequence,
  leadOutcomeNotificationLockId,
  isHotReply,
  MEETING_BOOKED_CONFIDENCE,
  LEADS_ONLY_OUTREACH_ERROR,
  UNCONFIRMED_PROVIDER_SEND_PREFIX,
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
import {
  campaignGoalForAgentForm,
  messageToneForAgentForm,
  writingRulesEnabledFor,
} from "@/lib/agent-setup-defaults";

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

// Owner operations and background work share the owner's pool. A teammate
// acting through the app gets only connections made in the invited workspace.
export async function listWorkspaceIdsSharingLinkedIn(source: string | Workspace, viewerId?: string) {
  if (typeof source === "string") {
    const workspace = await findWorkspace(source);
    if (!workspace) return [source];
    source = workspace;
  }
  if (viewerId !== undefined && !workspaceBelongsToOwner(source, viewerId)) return [source.id];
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
  "workspaceLeadHistory",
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
  BACKFEED_RESULTS_COLLECTION,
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
  await ensureWorkspace(workspaceId);
  const ref = collection<Workspace>("workspaces").doc(workspaceId);
  const stateRef = collection<BackfeedState>(BACKFEED_STATE_COLLECTION).doc(workspaceId);
  const updatedAt = nowIso();
  // Read and written together. Two saves at the same moment used to start from
  // the same old settings, and the later one undid the other: a pause of all
  // outreach could be lost, or Backfeed could switch itself back on.
  let placesChanged = false;
  let moreMessages = false;
  const saved = await getDb().runTransaction(async (transaction) => {
    const workspace = (await transaction.get(ref)).data();
    const state = settings.backfeedEnabled === false ? (await transaction.get(stateRef)).data() : undefined;
    const next = withDefaultSettings({ ...workspace?.settings, ...settings });
    placesChanged =
      next.dailyInviteLimit !== workspace?.settings?.dailyInviteLimit ||
      Boolean(workspace?.settings?.outreachPaused && !next.outreachPaused);
    moreMessages = next.dailyMessageLimit > (workspace?.settings?.dailyMessageLimit ?? Infinity);
    transaction.update(ref, { settings: next, updatedAt });
    // Re-enabling before undo starts must never revive a plan from before
    // the switch-off. The tick will finish the undo if this request dies.
    if (state && state.mode !== "off") {
      transaction.update(stateRef, {
        mode: "off",
        reason: "switched_off",
        runId: FieldValue.delete(),
        restoreLeft: state.restoreLeft || 1,
        updatedAt,
      });
    }
    return next;
  });
  if (placesChanged) await replanQueuedInvites(workspaceId);
  if (moreMessages) await moveMessagesUp(workspaceId);
  return saved;
}

// For when the owner makes room for messages: a higher daily limit or wider
// send hours. Never fails the change itself.
async function moveMessagesUp(workspaceId: string) {
  await bringQueuedMessagesForward(workspaceId).catch((error) => {
    console.error(`[data] waiting messages of ${workspaceId} keep their times:`, error);
  });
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

export async function getOwnerAppTheme(userId: string): Promise<AppTheme> {
  const [account] = await getDb().getAll(collection<Workspace>("workspaces").doc(userId), {
    fieldMask: ["ownerAppTheme"],
  });
  const theme = account.data()?.ownerAppTheme;
  return isAppTheme(theme) ? theme : DEFAULT_APP_THEME;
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
          // A renewal can omit its end date. A nested merge would keep
          // the previous plan's expiry and the next purge would end access.
          billing: next.provider === "whop" && next.status === "active" && !next.currentPeriodEnd
            ? { ...billingForDoc, currentPeriodEnd: FieldValue.delete() }
            : billingForDoc,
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

export function canClaimCancelOffer(workspace: Workspace | undefined) {
  if (!workspace) return false;
  const { billing } = workspace;
  // An AppSumo license already gives them everything the monthly plan would.
  return billing?.provider !== "appsumo" && !billing?.cancelOffer && !billing?.cancelOfferPending;
}

// Reserve the offer on the original account before calling Whop. Concurrent
// requests from different tabs or workspaces share the same document.
export async function claimCancelOffer(ownerId: string, membershipId: string) {
  const ref = collection<Workspace>("workspaces").doc(ownerId);
  return getDb().runTransaction(async (transaction) => {
    const workspace = (await transaction.get(ref)).data();
    if (!canClaimCancelOffer(workspace)) return false;
    transaction.update(ref, { "billing.cancelOfferPending": membershipId });
    return true;
  });
}

export async function releaseCancelOffer(ownerId: string) {
  await collection<Workspace>("workspaces").doc(ownerId).update({ "billing.cancelOfferPending": FieldValue.delete() });
}

export async function saveCancelOffer(
  ownerId: string,
  cancelOffer: NonNullable<WorkspaceBilling["cancelOffer"]> & { membershipId: string },
  seatMonthlyUsd?: number,
) {
  const billing = seatMonthlyUsd !== undefined
    ? { seatCancelOffer: { ...cancelOffer, monthlyUsd: seatMonthlyUsd } }
    : { cancelOffer, cancelOfferPending: FieldValue.delete() };
  const workspaceIds = await workspaceIdsForOwner(ownerId, ownerId);
  await Promise.all(
    workspaceIds.map((id) =>
      collection<Workspace>("workspaces").doc(id).set({ billing }, { merge: true }),
    ),
  );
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

export async function getLinkedInAccount(workspaceId: string, viewerId?: string) {
  const accounts = await listLinkedInAccounts(workspaceId, viewerId);
  return accounts[0] || null;
}

export async function listLinkedInAccounts(workspace: string | Workspace, viewerId?: string) {
  return canonicalLinkedInAccountsByProvider(
    await listLinkedInAccountDocs(await listWorkspaceIdsSharingLinkedIn(workspace, viewerId), true),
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
export async function listOwnerLinkedInAccountRows(workspace: string | Workspace, viewerId?: string) {
  return listLinkedInAccountDocs(await listWorkspaceIdsSharingLinkedIn(workspace, viewerId), false);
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

async function linkedInAccountAllowedInWorkspace(account: LinkedInAccount, workspaceId: string, viewerId?: string) {
  if (account.workspaceId === workspaceId) return true;
  return linkedInAccountIsOnOwnedWorkspace(
    account.workspaceId,
    await listWorkspaceIdsSharingLinkedIn(workspaceId, viewerId),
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
  options?: { fallbackToDefault?: boolean; viewerId?: string },
) {
  if (!linkedInAccountId) return getLinkedInAccount(workspaceId, options?.viewerId);

  const ref = collection<LinkedInAccount>("linkedinAccounts").doc(linkedInAccountId);
  const snap = await ref.get();
  const account = snap.data();
  const requested =
    account && (await linkedInAccountAllowedInWorkspace(account, workspaceId, options?.viewerId)) ? account : null;
  if (requested?.status === "connected") return requested;
  if (options?.viewerId !== undefined && !requested) return null;
  if (!options?.fallbackToDefault) return null;
  return resolveUsableLinkedInAccount(requested, await listLinkedInAccounts(workspaceId, options.viewerId));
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
  if (existingAccount && existingAccount.workspaceId !== workspaceId &&
      input.connectedByUserId && !workspaceBelongsToOwner(workspace, input.connectedByUserId)) {
    throw new Error("This LinkedIn account belongs to another workspace.");
  }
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
  if (existingAccount?.status !== "connected" && input.status === "connected") {
    await Promise.all(allowedWorkspaceIds.map(replanQueuedInvites));
  }
  return account;
}

export async function disconnectLinkedInAccount(workspaceId: string, linkedInAccountId?: string, viewerId?: string) {
  const account = await getLinkedInAccountForWorkspace(workspaceId, linkedInAccountId, { viewerId });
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

async function assertAgentSetupComplete(workspaceId: string, input: CreateAgentInput) {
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

  const unreadable = unreadablePlaces(input.filters?.locations ?? []);
  if (unreadable.length) {
    throw new Error(`Write these target locations in English, such as "Tokyo": ${unreadable.join(", ")}.`);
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
    // Everyone these agents find is judged against the product, so without one
    // every run fails.
    if (!intentProduct(await getProductProfile(workspaceId))) {
      throw new Error("Describe your product in Workspace before running Intent Signals.");
    }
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
  await assertAgentSetupComplete(workspaceId, input);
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
  await getDb().runTransaction(async (transaction) => {
    // Both launches must touch the same document even when the query still
    // finds no agents. A competing launch then retries against the winner.
    const groupRef = collection<Group>("groups").doc(group.id);
    const current = (await transaction.get(groupRef)).data();
    if (!current || current.workspaceId !== workspaceId || current.name !== group.name) {
      throw new Error("The lead group changed. Choose the group again.");
    }
    await assertAgentMayUseGroup(transaction, workspaceId, group, Boolean(input.leadsOnly));
    transaction.update(groupRef, { updatedAt: timestamp });
    transaction.set(ref, agent);
  });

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
  await assertAgentSetupComplete(workspaceId, input);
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
    updatedAt: nowIso(),
  };

  return getDb().runTransaction(async (transaction) => {
    const current = (await transaction.get(ref)).data();
    if (!current) throw new Error("Agent not found.");
    // An edit clears an error. It leaves a pause and a search in progress alone,
    // also one that began while the group was being renamed: marking a searching
    // agent active made it due again, so the next tick started a second search.
    const saved = { ...patch, ...(current.status === "error" ? { status: "active" as const } : {}) };
    // The problem was the search as it was. The next run says it again if it holds.
    transaction.update(ref, { ...saved, searchProblem: FieldValue.delete(), deadLinks: FieldValue.delete() });
    return { ...current, ...saved, searchProblem: undefined, deadLinks: undefined };
  });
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

  // Outreach ended for the people it found so far. A row whose turn did not
  // come while the switch was on is still waiting and would go out now.
  await stopEnrollmentsForAgentLeads(workspaceId, agentId, LEADS_ONLY_OUTREACH_ERROR);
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
// the lead's source agent (isSourcedByLeadsOnlyAgent), not on the group. The
// flag comes first, so nothing new starts while the rows are being stopped.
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
  await stopEnrollmentsForAgentLeads(workspaceId, agentId, LEADS_ONLY_OUTREACH_ERROR);
  await replanQueuedInvites(workspaceId);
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

// The local day a lead search counts for: the one it was due on, also when it
// starts or ends after midnight. Counted on the next day it used up that day's
// leads, and nothing was left to look for when the agent's own hour came.
export function leadDiscoveryDay(agent: Agent, timezone: string | undefined) {
  return zonedParts(timezone, Date.parse(agent.nextRunAt));
}

// The agent's daily slot on the local day after this run's. Used once the daily
// lead filter cap is spent: a slot later today would only wake the agent to
// find the cap still used up, and the cap resets at local midnight.
export async function nextDayAgentSlot(agent: Agent) {
  try {
    const { timezone } = await getWorkspace(agent.workspaceId);
    const local = leadDiscoveryDay(agent, timezone);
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

// Ends the run `agent` was claimed for (markAgentStarted). False = the agent is
// gone, or was started again since and that newer run owns it now.
export async function markAgentRun(
  agent: Agent,
  ok: boolean,
  options?: { nextRunAt?: string; searchProblem?: Agent["searchProblem"]; deadLinks?: string[] },
) {
  const nextRunAt = options?.nextRunAt || (await nextAgentSlot(agent));
  const ref = collection<Agent>("agents").doc(agent.id);
  return getDb().runTransaction(async (transaction) => {
    const current = (await transaction.get(ref)).data();
    if (!current || current.runStartedAt !== agent.runStartedAt) return false;
    transaction.update(ref, {
      // A search takes up to 15 minutes. Paused in that time stays paused.
      ...(current.status === "paused" ? {} : { status: ok ? "active" : "error" }),
      lastRunAt: nowIso(),
      runStartedAt: FieldValue.delete(),
      searchProblem: options?.searchProblem || FieldValue.delete(),
      // Only a search that ran says something about the links.
      ...(options?.deadLinks ? { deadLinks: options.deadLinks.length ? options.deadLinks : FieldValue.delete() } : {}),
      nextRunAt,
      updatedAt: nowIso(),
    });
    return true;
  });
}

// Look again in an hour, without recording a run or changing the status - for
// agents the tick skips (e.g. workspace without an active subscription).
// Leaving nextRunAt in the past keeps the agent due on every tick, re-reading
// its workspace forever for nothing. Its next daily slot is too late: a
// customer who paid again waited up to a day for the first search.
export async function deferAgentRun(agent: Agent) {
  const ref = collection<Agent>("agents").doc(agent.id);
  await getDb().runTransaction(async (transaction) => {
    const current = (await transaction.get(ref)).data();
    if (!current || !canClaimAgentRun(current)) return;
    transaction.update(ref, {
      // Only a run that a restart cut off is due while "running", and it stays
      // due on every tick until that status is gone.
      ...(current.status === "running" ? { status: "active", runStartedAt: FieldValue.delete() } : {}),
      nextRunAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      updatedAt: nowIso(),
    });
  });
}

// Claims the run. The tick releases its lock once sends finish while
// discovery keeps going, so a later tick can run an agent that this tick's
// (now stale) due list still holds. Re-checking inside a transaction means
// only one of them starts it. Returns the agent as stored now, so the run uses
// edits saved while it waited its turn. Null = gone, paused, or already
// run/running.
export async function markAgentStarted(agent: Agent) {
  const ref = collection<Agent>("agents").doc(agent.id);
  return getDb().runTransaction(async (transaction) => {
    const current = (await transaction.get(ref)).data();
    if (!current || !canClaimAgentRun(current)) return null;
    const started = { status: "running" as const, runStartedAt: nowIso(), updatedAt: nowIso() };
    transaction.update(ref, started);
    return { ...current, ...started };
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

  // runStartedAt stays: a search under way runs to its end, and resumeAgent
  // must not start a second one next to it.
  await ref.update({ status: "paused", updatedAt: nowIso() });

  await capturePostHogEvent({
    event: "agent_paused",
    distinctId: workspaceId,
    properties: { agent_id: agentId },
  });
  // The agent is paused already, so nothing goes out whatever happens here.
  try {
    await parkWaitingInvites(workspaceId, agentId);
  } catch (error) {
    console.error(
      `[data] pauseAgent could not free the places of ${agentId}:`,
      error instanceof Error ? error.message : error,
    );
  }
  await replanQueuedInvites(workspaceId);
}

// The campaign rows of the leads an agent found, or only of the ones nobody has
// contacted yet.
async function listAgentLeadRows(workspaceId: string, agentId: string, notContacted = false) {
  let query = collection<Lead>("leads")
    .where("workspaceId", "==", workspaceId)
    .where("sourceAgentId", "==", agentId);
  if (notContacted) query = query.where("outreachStatus", "==", "new");
  const leads = await query.select().get();
  const snaps = await Promise.all(
    chunkIds(leads.docs.map((doc) => doc.id)).map((chunk) =>
      collection<CampaignEnrollment>("campaignEnrollments")
        .where("leadId", "in", chunk)
        .select(...RESERVED_SEND_FIELDS)
        .get(),
    ),
  );
  return snaps.flatMap((snap) => snap.docs).filter((doc) => doc.data().workspaceId === workspaceId);
}

// A paused agent's waiting invites must not hold places on their account's line:
// nothing goes out on them, and other agents would wait behind empty days. The
// mark is the one the tick sets when it parks a paused lead. The time stays, so
// a resume knows the order. A waiting follow-up is left alone: its time says
// when its wait step ends.
async function parkWaitingInvites(workspaceId: string, agentId: string) {
  const [campaigns, docs] = await Promise.all([
    listCampaigns(workspaceId),
    listAgentLeadRows(workspaceId, agentId, true),
  ]);
  const campaignsById = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
  const pausedDeferredAt = nowIso();
  const parked = await updateUnchangedRows(
    docs
      .filter((doc) => waitsForItsPlace(doc, campaignsById.get(doc.data().campaignId)))
      .map((doc) => ({ doc, patch: { pausedDeferredAt } })),
  );
  // Resumed while the marks were written: that resume did not see them all.
  const agent = await getAgent(workspaceId, agentId);
  if (agent && agent.status !== "paused") await wakeAgentPausedEnrollments(workspaceId, agentId);
  return parked;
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
  await getDb().runTransaction(async (transaction) => {
    const current = (await transaction.get(ref)).data();
    // Paused and resumed during one search: that search is the activity.
    const searching =
      current?.runStartedAt && !isAgentDueForRun({ ...current, status: "running" });
    transaction.update(ref, searching
      ? { status: "running", updatedAt: nowIso() }
      : {
          status: "active",
          runStartedAt: FieldValue.delete(),
          nextRunAt: nowIso(),
          updatedAt: nowIso(),
        });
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
    await wakeAgentPausedEnrollments(workspaceId, agentId);
  } catch (error) {
    console.error(
      `[data] resumeAgent wake enrollments failed for ${agentId}:`,
      error instanceof Error ? error.message : error,
    );
  }
  await replanQueuedInvites(workspaceId);
}

// The tick parks enrollments of a paused agent's leads a day out (marked with
// pausedDeferredAt, like a paused campaign's), and pauseAgent marks the invites
// that wait further back. Resume must give them all a time again, or the agent's
// outreach sits idle.
async function wakeAgentPausedEnrollments(workspaceId: string, agentId: string) {
  const docs = await listAgentLeadRows(workspaceId, agentId);
  return wakeParkedEnrollments(workspaceId, docs.filter((doc) => doc.data().pausedDeferredAt));
}

// Deleting an agent removes everything it drives, permanently: outreach to
// every lead it sourced stops (in whatever campaign it sits), and its lead
// group plus the campaigns contacting that group are deleted. If another
// agent still feeds the same group, the group and its campaigns belong to
// that agent and are kept. Otherwise removeGroup permanently removes the
// group's leads and related outreach rows. The agent goes last: a delete that
// is cut short leaves it paused in the list, and deleting it again finishes.
export async function deleteAgent(workspaceId: string, agentId: string, keepsGroup = false) {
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
  await stopEnrollmentsForAgentLeads(
    workspaceId, agentId, "The agent that sourced this lead was deleted; outreach stopped.",
  );

  const groupStillFed = (await listAgents(workspaceId)).some(
    (other) => other.id !== agentId && other.targetGroupId === agent.targetGroupId,
  );
  if (!groupStillFed && !keepsGroup) await removeGroup(workspaceId, agent.targetGroupId);

  await collection("discoveryBacklog").doc(agentId).delete();
  await ref.delete();
  await replanQueuedInvites(workspaceId);
}

// A group with the sequences that write to it and its people. What an earlier,
// interrupted try already removed is skipped.
async function removeGroup(workspaceId: string, groupId: string) {
  const ref = collection<Group>("groups").doc(groupId);
  const group = (await ref.get()).data();
  if (group && group.workspaceId !== workspaceId) throw new Error("Lead group not found.");
  // Keep the enrollments until each lead is removed. They tell us whether
  // an invite might already have gone out, even after an interrupted delete.
  const campaigns = (await listCampaigns(workspaceId)).filter((campaign) => campaign.groupId === groupId);
  for (const campaign of campaigns) {
    if (campaign.status === "active") await collection<Campaign>("campaigns").doc(campaign.id).update({ status: "paused" });
  }
  await deleteLeadsBelongingToGroup(workspaceId, groupId);
  for (const campaign of campaigns) await deleteCampaign(workspaceId, campaign.id);
  await ref.delete();
}

// A later message or acceptance from the lead wakes a finished sequence, an
// expired invite and a conversation the AI rests in, so a stop has to end those
// too. Only a row that is blocked for good is over.
function canStillContact(enrollment: CampaignEnrollment) {
  return !enrollmentIsTerminalForSequence(enrollment.status) || !enrollmentBlocksAiReply(enrollment);
}

// A send in flight keeps its claim: only the code that made it knows whether
// the send went out, and gives the claim up. A row that was over already keeps
// its status and its date: totals read there that the lead replied, and when.
// The reason alone keeps the AI from answering them again. After a message of
// the owner's own, totals go by the conversation instead (takeover-counts.ts).
function stopPatch(enrollment: CampaignEnrollment, reason: string, now: string) {
  const keepsStatus =
    reason !== OWNER_MESSAGED_OUTREACH_ERROR && enrollmentIsTerminalForSequence(enrollment.status);
  return {
    pausedDeferredAt: FieldValue.delete(),
    lastError: reason,
    ...(keepsStatus ? {} : { status: "stopped" as const, updatedAt: now }),
  };
}

// An agent that was deleted or made leads only must leave no outreach behind.
// Stops every enrollment of the leads it sourced, in whatever campaign.
async function stopEnrollmentsForAgentLeads(workspaceId: string, agentId: string, reason: string) {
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
    return leadIds.has(enrollment.leadId) && canStillContact(enrollment);
  });

  const now = nowIso();
  for (let index = 0; index < live.length; index += 450) {
    const batch = getDb().batch();
    live.slice(index, index + 450).forEach((doc) => batch.update(doc.ref, stopPatch(doc.data(), reason, now)));
    await batch.commit();
  }
  return live.length;
}

// createAgent makes a new group right before the agent. An older one was there.
const NEW_GROUP_MS = 60_000;

/** Takes back an agent whose launch failed, with the people it was just given.
 *  In a group that stays they would wait for an agent that is gone, while every
 *  new try calls them known. Whoever was there before the launch stays, and so
 *  does everybody another agent's campaign has written to since. */
export async function takeBackAgent(workspaceId: string, agentId: string) {
  const agent = await getAgent(workspaceId, agentId);
  if (!agent) return;
  // So that no tick contacts these people while they are sorted.
  await collection<Agent>("agents").doc(agentId).update({ status: "paused", updatedAt: nowIso() });

  const groupId = agent.targetGroupId;
  const [group, agents, inGroup, enrollments] = await Promise.all([
    collection<Group>("groups").doc(groupId).get().then((snap) => snap.data()),
    listAgents(workspaceId),
    listLeads(workspaceId, groupId),
    listCampaignEnrollments(workspaceId),
  ]);
  const contacted = new Set(
    enrollments.flatMap((row) => row.status !== "queued" || row.pendingAction || row.connectionSentAt ? [row.leadId] : []),
  );
  const given = inGroup.filter((lead) => lead.sourceAgentId === agentId);
  const brought = given.filter((lead) => lead.createdAt >= agent.createdAt);
  const isUntouched = (lead: Lead) => lead.outreachStatus === "new" && !contacted.has(lead.id);
  const other = agents.find((item) => item.id !== agentId && item.targetGroupId === groupId);
  if (other) {
    for (const lead of brought.filter((lead) => !isUntouched(lead))) {
      await updateLead(workspaceId, lead.id, { sourceAgentId: other.id });
    }
  }

  const isNewGroup = !other && group &&
    Date.parse(agent.createdAt) - Date.parse(group.createdAt) < NEW_GROUP_MS;
  // Old leads the import took in go back to having no group.
  const returned = isNewGroup ? given.filter((lead) => !brought.includes(lead)) : [];
  for (const lead of returned) {
    await updateLead(workspaceId, lead.id, { groupIds: lead.groupIds.filter((id) => id !== groupId) });
  }
  await deleteAgent(workspaceId, agentId, !isNewGroup);
  if (isNewGroup) return;

  const deleted = await deleteLeadsBelongingToGroup(workspaceId, groupId, brought.filter(isUntouched));
  if (!deleted) return;
  await collection<Group>("groups").doc(groupId)
    .update({ leadCount: FieldValue.increment(-deleted), updatedAt: nowIso() });
}

export async function listGroups(workspaceId: string) {
  const snap = await collection<Group>("groups").where("workspaceId", "==", workspaceId).get();
  return snap.docs.map((doc) => doc.data());
}

export async function createOrGetGroup(workspaceId: string, name: string, description: string) {
  // cleanId keeps Latin letters only, and a renamed group keeps its id. By that
  // id alone every Chinese or Russian name was one group, a new "Founders" got
  // the list renamed to "CTOs", and two agents shared leads and outreach. So the
  // group with an id is only the one asked for while it still has the name.
  const asWritten = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
  const plainId = `${workspaceId}-${cleanId(name) || "leads"}`;
  const ids = [plainId, `${plainId}-${hashId(asWritten(name)).slice(0, 8)}`];
  return getDb().runTransaction(async (transaction) => {
    const taken = await Promise.all(ids.map(async (id) => (await transaction.get(collection<Group>("groups").doc(id))).data()));
    const existing = taken.find((group) => group?.workspaceId === workspaceId && asWritten(group.name) === asWritten(name));
    if (existing) return existing;
    const id = ids.find((_, index) => !taken[index]) || `${plainId}-${randomBytes(4).toString("hex")}`;
    const ref = collection<Group>("groups").doc(id);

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
    transaction.create(ref, group);
    return group;
  });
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
// With `only`, just these people of the group.
async function deleteLeadsBelongingToGroup(workspaceId: string, groupId: string, only?: Lead[]) {
  const leads = only ?? (await listLeads(workspaceId, groupId));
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
      signalSnap.docs.filter((doc) => !only || leadIdSet.has(doc.data().leadId || "")).map((doc) => doc.ref),
      (batch, ref) => batch.delete(ref),
    );
  } catch (error) {
    // Missing composite index must not block group delete; leads still go.
    console.error(
      "[data] deleteLeadsBelongingToGroup leadSignals cleanup failed:",
      error instanceof Error ? error.message : error,
    );
  }

  const byLead = new Map<string, typeof enrollmentDocs>();
  for (const doc of enrollmentDocs) {
    const id = doc.data().leadId;
    if (!byLead.has(id)) byLead.set(id, []);
    byLead.get(id)!.push(doc);
  }
  // Delete the lead, its evidence of contact and any releasable history in
  // the same batch. A retry must never turn an unconfirmed send into a new lead.
  let batch = getDb().batch();
  let count = 0;
  for (const [index, lead] of leads.entries()) {
    const docs = byLead.get(lead.id) ?? [];
    const untouched = lead.outreachStatus === "new" && !conversationSnaps[index].exists && docs.every((doc) => {
      const row = doc.data();
      return !row.pendingAction && !row.connectionSentAt && row.currentStepIndex === 0 &&
        (row.status === "queued" || row.status === "stopped");
    });
    const refs = [
      collection<Lead>("leads").doc(lead.id),
      conversationRefs[index],
      ...docs.map((doc) => doc.ref),
      ...(untouched ? workspaceLeadHistoryRefs(workspaceId, lead) : []),
    ];
    if (count + refs.length > 450) {
      await batch.commit();
      batch = getDb().batch();
      count = 0;
    }
    for (const ref of refs) batch.delete(ref);
    count += refs.length;
  }
  await batch.commit();

  return leads.length;
}

export async function deleteGroup(workspaceId: string, groupId: string) {
  const ref = collection<Group>("groups").doc(groupId);
  const snap = await ref.get();
  const group = snap.data();

  if (!group || group.workspaceId !== workspaceId) {
    throw new Error("Lead group not found.");
  }

  if ((await listAgents(workspaceId)).some((agent) => agent.targetGroupId === groupId)) {
    throw new Error("Delete or reassign the agent connected to this lead group first.");
  }
  // Sequences only exist beside an agent. One without it is left over from a
  // delete that was cut short, and nothing in the app could remove it.
  await removeGroup(workspaceId, groupId);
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

// For the daily digest. A count() costs next to nothing, so unlike a read of
// the leads it needs no limit that cuts a large workspace short.
export async function countLeadsCreatedSince(workspaceId: string, since: string) {
  const leads = collection<Lead>("leads").where("workspaceId", "==", workspaceId);
  try {
    // Requires composite index (workspaceId ASC, createdAt ASC).
    return (await leads.where("createdAt", ">=", since).count().get()).data().count;
  } catch (error) {
    // Index may still be building after deploy.
    console.warn(
      "[data] countLeadsCreatedSince failed; counting among 2,000 leads:",
      error instanceof Error ? error.message : error,
    );
    const snap = await leads.limit(2000).select("createdAt").get();
    return snap.docs.filter((doc) => doc.data().createdAt >= since).length;
  }
}

// For the daily digest: every way Omentir can learn of an accept notes an event.
export async function countInvitesAcceptedSince(workspaceId: string, since: string) {
  const snap = await getDb()
    .collection(OUTREACH_COLLECTION)
    .where("workspaceId", "==", workspaceId)
    .where("kind", "==", "accepted")
    .where("at", ">=", since)
    .count()
    .get();
  return snap.data().count;
}

export async function listLeadPreviews(
  workspaceId: string,
  groupId?: string,
  // No default cap. A 500-page left Steal Customers groups half-empty on
  // Leads once a workspace grew large; load every preview for the UI.
  limit?: number,
  includeSummary = false,
): Promise<(LeadPreview & { summary?: string })[]> {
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
    // Summaries stay off ordinary lists. Assistant text searches include them.
    ...(includeSummary ? ["summary"] : []),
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
        // Links with a member id were stored in lower case until December 2026.
      ].flatMap((url) => (url ? [url, url.toLowerCase()] : [])),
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
      const leadFields = { ...lead, linkedInUrl: linkedInUrl || existingLead.linkedInUrl };
      delete leadFields.outreachStatus;
      // A later pass that knows less, such as a list of bare links, must not
      // blank what we already know.
      for (const field of ["name", "title", "company", "location", "summary"] as const) {
        if (!leadFields[field]) delete leadFields[field];
      }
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
    // The lead is saved by now. A counter that fails must not tell the caller
    // it was not, or the person is judged and paid for a second time.
    await recordActivityEvent(workspaceId, `lead-${result.id}`, "found", result.createdAt).catch((error) => {
      console.error("[data] could not count a found lead:", error instanceof Error ? error.message : error);
    });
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

export async function updateLead(
  workspaceId: string,
  id: string,
  patch: Partial<Lead>,
  // Checked on the stored lead inside the transaction. When it fails nothing is
  // written.
  onlyIf?: (current: Lead) => boolean,
) {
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
    if (onlyIf && !onlyIf(lead)) return;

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

// What a discovery run leaves for the agent's next one: people it found but did
// not get to judge, and the page each of its searches stopped at. `targeting` is
// what the agent asked for then. People and pages are JSON strings: they carry
// optional fields Firestore rejects as undefined, and a string has a length to
// keep the document under Firestore's 1 MB.
const BACKLOG_PEOPLE_MAX_BYTES = 650_000;
const BACKLOG_SEARCHES_MAX_BYTES = 250_000;

export type DiscoveryBacklog<T> = {
  people: T[];
  searches: Record<string, { next?: string; until: number }>;
  targeting: string;
};

function parsedOr<T>(json: string | undefined, empty: T): T {
  try {
    return json ? (JSON.parse(json) as T) : empty;
  } catch {
    return empty;
  }
}

// The first items that fit, so callers put the most useful ones in front.
function itemsWithin<T>(items: T[], maxBytes: number) {
  const kept: T[] = [];
  let size = 2;
  for (const item of items) {
    size += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (size > maxBytes) break;
    kept.push(item);
  }
  return kept;
}

// Read without clearing: a run that a deploy cuts short leaves it as it was.
export async function readDiscoveryBacklog<T>(agentId: string): Promise<DiscoveryBacklog<T>> {
  const snap = await collection<{ candidatesJson?: string; searchesJson?: string; targeting?: string }>("discoveryBacklog")
    .doc(agentId)
    .get();
  const stored = snap.data();
  return {
    people: parsedOr<T[]>(stored?.candidatesJson, []),
    searches: parsedOr<DiscoveryBacklog<T>["searches"]>(stored?.searchesJson, {}),
    targeting: stored?.targeting || "",
  };
}

/** Replaces what the last run left. Returns how many people were kept. */
export async function saveDiscoveryBacklog(agent: Agent, backlog: DiscoveryBacklog<unknown>) {
  const ref = collection("discoveryBacklog").doc(agent.id);
  const people = itemsWithin(backlog.people, BACKLOG_PEOPLE_MAX_BYTES);
  const searches = itemsWithin(
    Object.entries(backlog.searches)
      .filter(([, { until }]) => until > Date.now())
      .sort(([, a], [, b]) => b.until - a.until),
    BACKLOG_SEARCHES_MAX_BYTES,
  );
  if (!people.length && !searches.length) {
    await ref.delete();
    return 0;
  }
  await ref.set({
    workspaceId: agent.workspaceId,
    agentId: agent.id,
    candidatesJson: JSON.stringify(people),
    searchesJson: JSON.stringify(Object.fromEntries(searches)),
    targeting: backlog.targeting,
    savedAt: nowIso(),
  });
  return people.length;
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

// People an agent must not spend a profile view or a Jev call on again, keyed
// by a hashed person identity. Read workspace-wide with no expiry
// (loadWorkspaceLeadRejections), so editing an agent does not re-judge.
function leadRejectionField(identity: string) {
  return hashId(identity).slice(0, 16);
}

// Honor rejections saved before workspace-wide history was introduced, across
// every agent and targeting fingerprint. Both discovery paths used different
// identity prefixes, so check their two legacy forms.
export async function loadWorkspaceLeadRejections(workspaceId: string) {
  const snapshot = await collection<{ entries?: Record<string, unknown> }>("leadRejections")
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

// rejections maps person identity -> why.
export async function saveLeadRejections(agent: Agent, rejections: Map<string, string>) {
  if (!rejections.size) return;
  const at = nowIso();
  // One document per agent and month. A document may have 40,000 index entries,
  // and a single one per agent would have reached that within months. It then
  // refuses every write, and the agent forgets everyone it turns down.
  await collection("leadRejections").doc(`${agent.id}_${at.slice(0, 7)}`).set(
    {
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      entries: Object.fromEntries(
        [...rejections].map(([identity, why]) => [leadRejectionField(identity), `${at} ${why}`]),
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
  assertNoLeadsOnlyOwner(await listAgents(workspaceId), groupId);
}

function assertNoLeadsOnlyOwner(agents: Agent[], groupId: string) {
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
  transaction: FirebaseFirestore.Transaction,
  workspaceId: string,
  group: Pick<Group, "id" | "name">,
  leadsOnly: boolean,
) {
  const agents = (await transaction.get(collection<Agent>("agents").where("workspaceId", "==", workspaceId)))
    .docs.map((doc) => doc.data());
  if (leadsOnly) {
    const campaigns = await transaction.get(collection<Campaign>("campaigns").where("workspaceId", "==", workspaceId));
    if (campaigns.docs.some((doc) => doc.data().groupId === group.id)) {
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
  assertNoLeadsOnlyOwner(agents, group.id);
  // Two agents that write to one group mix their messages: either sequence can
  // take a lead of the other, and editing one agent's text edits both.
  const other = agents.find((agent) => agent.targetGroupId === group.id);
  if (other) {
    throw new Error(
      `"${other.name}" already uses the lead group "${group.name}". Pick a different group name.`,
    );
  }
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
    (patch.writingRulesEnabled !== undefined && patch.writingRulesEnabled !== writingRulesEnabledFor(campaign)) ||
    (patch.writingInstructions !== undefined &&
      patch.writingInstructions !== (campaign.writingInstructions || "")) ||
    // An unset tone or goal is written, and shown on the form, as the default.
    (patch.messageTone !== undefined &&
      patch.messageTone !== messageToneForAgentForm(campaign.messageTone, true)) ||
    (patch.campaignGoal !== undefined &&
      patch.campaignGoal !== campaignGoalForAgentForm(campaign.campaignGoal, true)) ||
    (patch.steps && !isDeepStrictEqual(patch.steps, campaign.steps));
  const newAccountId =
    patch.linkedInAccountId !== campaign.linkedInAccountId ? patch.linkedInAccountId : undefined;
  const next = omitUndefined({
    ...patch,
    // A form that cannot show the other senders only names the main account.
    // The new one then takes the place of the old one among them.
    ...(newAccountId && !patch.senderAccountIds && campaign.senderAccountIds?.length
      ? {
          senderAccountIds: campaignSenderIds({
            senderAccountIds: campaign.senderAccountIds.map((id) =>
              id === campaign.linkedInAccountId ? newAccountId : id,
            ),
          }),
        }
      : {}),
    ...(draftChanged ? { draftRevision: randomBytes(12).toString("hex") } : {}),
    updatedAt: nowIso(),
  });
  const updated = { ...campaign, ...next } as Campaign;

  if (newAccountId) await keepCurrentSender(workspaceId, campaign, newAccountId);
  await ref.update(next);
  if (patch.steps) {
    await remapCampaignEnrollments(workspaceId, campaignId, campaign.steps, patch.steps);
  }
  if (draftChanged) await clearMessageDrafts(workspaceId, campaignId);
  const handedOver =
    patch.linkedInAccountId || patch.senderAccountIds
      ? await handOverWaitingLeads(workspaceId, updated)
      : 0;
  const newWindow = patch.sendWindow && patch.sendWindow !== (campaign.sendWindow || "always");
  if (handedOver || newWindow) await replanQueuedInvites(workspaceId);
  if (newWindow) await moveMessagesUp(workspaceId);
  return updated;
}

// People already contacted stay with the account that contacted them, because
// nobody else is connected to them. So before a campaign gets another account,
// every lead without a sender of its own is given the one it has now. That also
// covers an invite which is on its way at this moment.
async function keepCurrentSender(workspaceId: string, campaign: Campaign, newAccountId: string) {
  const account = await getLinkedInAccountForWorkspace(workspaceId, campaign.linkedInAccountId, {
    fallbackToDefault: true,
  });
  const sender = account?.id || campaign.linkedInAccountId;
  // Already the account that sends, for example after a reconnect.
  if (!sender || sender === newAccountId) return;

  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("campaignId", "==", campaign.id)
    .get();
  await changeEnrollments(snap.docs.map((doc) => doc.ref), (enrollment) =>
    enrollment.linkedInAccountId ? undefined : { linkedInAccountId: sender },
  );
}

// People nobody contacted yet do not wait for an account the campaign no longer
// sends from. They go to the accounts it has now, in the order they waited in,
// and get free places on their new sender's line.
async function handOverWaitingLeads(workspaceId: string, campaign: Campaign) {
  const senders = campaignSenderIds(campaign);
  const mustMove = (enrollment: CampaignEnrollment) =>
    // An error at the first step: the old account could not reach them either.
    (enrollment.status === "queued" ||
      (enrollment.status === "error" && enrollment.currentStepIndex === 0)) &&
    !enrollment.connectionSentAt &&
    // An invite that may have left is looked up on the account that sent it.
    !enrollment.pendingAction &&
    !enrollment.lastError?.startsWith(UNCONFIRMED_PROVIDER_SEND_PREFIX) &&
    !senders.includes(enrollmentSenderId(campaign, enrollment) || "");

  const snap = await collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("campaignId", "==", campaign.id)
    .get();
  const waiting = snap.docs
    .filter((doc) => mustMove(doc.data()))
    .sort((a, b) => a.data().nextActionAt.localeCompare(b.data().nextActionAt));
  if (!senders.length || !waiting.length) return 0;

  const [workspace, accounts, leads] = await Promise.all([
    getWorkspace(workspaceId),
    listLinkedInAccounts(workspaceId),
    getLeadsByIds(workspaceId, waiting.map((doc) => doc.data().leadId)),
  ]);
  const locations = new Map(leads.map((lead) => [lead.id, lead.location]));
  const connected = senders.filter((id) => accounts.some((account) => account.id === id));
  const counts: Record<string, number> = {};
  for (const doc of snap.docs) {
    const sender = enrollmentSenderId(campaign, doc.data()) || "";
    counts[sender] = (counts[sender] ?? 0) + 1;
  }
  const assigned = assignSenders(waiting.length, connected.length ? connected : senders, counts);

  let moved = 0;
  for (const sender of new Set(assigned)) {
    const moving = waiting.filter((_, index) => assigned[index] === sender);
    const now = Date.now();
    const plan = await planActionSlots({
      workspace,
      campaign,
      linkedInAccountId: sender,
      actions: moving.map((doc, index) => ({
        id: doc.id,
        kind: campaign.steps[doc.data().currentStepIndex]?.type === "connect" ? "invite" : "message",
        // A millisecond apart, so the planner keeps their order.
        earliestAt: now + index,
        timezone: sendWindowTimeZoneForLead(locations.get(doc.data().leadId), workspace.timezone),
      })),
    });
    moved += await changeEnrollments(moving.map((doc) => doc.ref), (enrollment) => {
      if (!mustMove(enrollment)) return undefined;
      return {
        linkedInAccountId: sender,
        updatedAt: nowIso(),
        // Parked rows get their time when the agent or campaign goes on.
        ...(enrollment.pausedDeferredAt
          ? {}
          : {
              nextActionAt: new Date(plan.get(enrollment.id)!).toISOString(),
              // What the old account ran into says nothing about the new one.
              lastError: FieldValue.delete(),
              retryCount: FieldValue.delete(),
              inviteCooldownParkedAt: FieldValue.delete(),
            }),
      };
    });
  }
  return moved;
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
  // One after the other: each plans its waiting messages around the ones before.
  for (const campaign of campaigns) await updateCampaign(workspaceId, campaign.id, { sendWindow });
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

  // One after the other: each can plan its waiting leads around the ones before.
  for (const campaign of campaigns) await updateCampaign(workspaceId, campaign.id, patch);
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

  return changeEnrollments(snap.docs.map((doc) => doc.ref), (enrollment) => {
    if (enrollmentIsTerminalForSequence(enrollment.status)) return undefined;
    const currentStepIndex = remapStepIndex(oldSteps, newSteps, enrollment.currentStepIndex);
    return currentStepIndex === enrollment.currentStepIndex
      ? undefined
      : { currentStepIndex, updatedAt: nowIso() };
  });
}

// Changes many rows, each from what is stored at that moment: the tick keeps
// sending while an edit is saved, and a row written from an older read would go
// back to a message that has just gone out. Returns how many rows changed.
async function changeEnrollments(
  refs: FirebaseFirestore.DocumentReference<CampaignEnrollment>[],
  change: (
    enrollment: CampaignEnrollment,
  ) => FirebaseFirestore.UpdateData<CampaignEnrollment> | undefined,
) {
  let changed = 0;
  for (let index = 0; index < refs.length; index += 450) {
    const chunk = refs.slice(index, index + 450);
    changed += await getDb().runTransaction(async (transaction) => {
      const snaps = await transaction.getAll(...chunk);
      let written = 0;
      for (const [position, snap] of snaps.entries()) {
        const enrollment = snap.data();
        const patch = enrollment && change(enrollment);
        if (!patch) continue;
        transaction.update(chunk[position], patch);
        written += 1;
      }
      return written;
    });
  }
  return changed;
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
  await replanQueuedInvites(workspaceId);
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
  await replanQueuedInvites(workspaceId);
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
  return wakeParkedEnrollments(workspaceId, snap.docs.filter((doc) => doc.data().pausedDeferredAt));
}

// Puts rows that a pause held back into their account's line again, where they
// stood, and the invites behind them make room. Due all at once, hundreds of
// them crowded the tick, which takes 50 at a time and turned most away. In the
// first free places they would wait behind everything the other agents have
// queued, which moved up as soon as the pause began. Messages were due when they
// were parked, so they go first, and queued ones a full day has no room for move
// on. Whatever needs no place in the line (a reply, a wait step, the last look
// at an old invite) is due now.
async function wakeParkedEnrollments(workspaceId: string, docs: EnrollmentDoc[]) {
  if (!docs.length) return 0;
  let waking = docs;
  let writes: EnrollmentWrite[] = [];
  try {
    const workspace = await getWorkspace(workspaceId);
    const senders = await loadSenders(workspace);
    const [campaigns, queue] = await Promise.all([
      listCampaigns(workspaceId),
      listReservedSends(workspaceId, senders),
    ]);
    const campaignsById = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
    // Rows of a paused campaign stay parked until that one is resumed too.
    waking = docs.filter((doc) => campaignsById.get(doc.data().campaignId)?.status === "active");
    const parked = waking.flatMap((doc): QueuedSend[] => {
      const enrollment = doc.data() as CampaignEnrollment;
      const campaign = campaignsById.get(enrollment.campaignId)!;
      if (!["queued", "connected", "message_sent"].includes(enrollment.status)) return [];
      const kind = queuedSendKind({ ...enrollment, pausedDeferredAt: undefined }, campaign);
      const sender = senders.senderOf(enrollmentSenderId(campaign, enrollment));
      return kind ? [{ id: doc.id, at: Date.parse(enrollment.nextActionAt), kind, sender, campaign, doc }] : [];
    });
    for (const sender of new Set(parked.map((send) => send.sender))) {
      const back = parked.filter((send) => send.sender === sender);
      const line = queue.filter((send) => send.sender === sender);
      const from = Math.min(...back.filter(({ kind }) => kind === "invite").map(({ at }) => at));
      const hasMessages = back.some(({ kind }) => kind === "message");
      const behind = line.filter((send) =>
        send.kind === "message"
          ? hasMessages && send.at > Date.now() && send.doc.data().workspaceId === workspaceId &&
            !send.doc.data().lastError && !send.doc.data().pendingAction
          : send.at >= from && waitsOnLine(send, workspaceId),
      );
      writes.push(...(await planLine(workspace, sender, line, [...back, ...behind])));
    }
  } catch (error) {
    writes = [];
    console.error(
      `[data] planning the parked outreach of ${workspaceId} failed; it is due now:`,
      error instanceof Error ? error.message : error,
    );
  }
  const planned = new Set(writes.map(({ doc }) => doc.id));
  const now = { nextActionAt: nowIso(), pausedDeferredAt: undefined };
  const due = waking.filter((doc) => !planned.has(doc.id)).map((doc) => ({ doc, patch: now }));
  return (await updateUnchangedRows([...writes, ...due])).size;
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
  await replanQueuedInvites(workspaceId);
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
  let enrolled = 0;
  for (let index = 0; index < pending.length; index += 450) {
    const chunk = pending.slice(index, index + 450);
    // The tick and a campaign being created can both be enrolling this group.
    // A lead the other one enrolled since the check above may be invited by now,
    // and writing over that row would start them again.
    const events = await getDb().runTransaction(async (transaction) => {
      const existing = await transaction.getAll(...chunk.map(({ ref }) => ref));
      const created: OutreachInput[] = [];
      for (const [position, { ref, lead }] of chunk.entries()) {
        if (existing[position].exists) continue;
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
        transaction.create(ref, enrollment);
        created.push({
          kind: "enrolled", workspaceId, leadId: lead.id, lead, campaign, enrollment,
          agent: agentsById.get(lead.sourceAgentId || ""), at: timestamp, scheduledFor: enrollment.nextActionAt,
        });
      }
      return created;
    });
    if (events.length) await recordOutreach(events);
    enrolled += events.length;
  }

  return enrolled;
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
  "workspaceId",
  "campaignId",
  "leadId",
  "nextActionAt",
  "status",
  "currentStepIndex",
  "pausedDeferredAt",
  "linkedInAccountId",
  "inviteCooldownParkedAt",
  "pendingAction",
  "lastError",
  "backfeed",
] as const;

// Which account a stored id sends from today. A campaign or a lead can still
// name the row of an account that was connected again since. The send path
// resolves that (getLinkedInAccountForWorkspace), so planning has to as well:
// by the stored id, that campaign's queue was on a line nobody looked at.
async function loadSenders(workspace: Workspace) {
  const workspaceIds = await listWorkspaceIdsSharingLinkedIn(workspace);
  const accounts = await listLinkedInAccountDocs(workspaceIds, false);
  const connected = canonicalLinkedInAccountsByProvider(
    accounts.filter((account) => account.status === "connected"),
  );
  const senderOf = (storedId?: string) =>
    resolveUsableLinkedInAccount(accounts.find(({ id }) => id === storedId), connected)?.id ||
    storedId ||
    "";
  const isConnected = (id: string) =>
    accounts.some((account) => account.id === id && account.status === "connected");
  return { workspaceIds, senderOf, isConnected };
}

type EnrollmentDoc = FirebaseFirestore.QueryDocumentSnapshot;
type QueuedSend = ReservedSend & { sender: string; campaign: Campaign; doc: EnrollmentDoc };

// The sends queued on one account's line, or on every line this workspace
// sends from. One that has been due for over a day holds no place there, unless
// the invites waiting that long are asked for too.
async function listReservedSends(
  workspaceId: string,
  { workspaceIds, senderOf }: Awaited<ReturnType<typeof loadSenders>>,
  line?: string,
  withLongDueInvites = false,
): Promise<QueuedSend[]> {
  // Another workspace of the same owner can send from the same account. With
  // its outreach switched off its queue does not move and holds no places.
  const switchedOff =
    workspaceIds.length > 1 ? await listOutreachPausedWorkspaceIds() : new Set<string>();
  const active = (await listCampaignsForWorkspaces(workspaceIds)).filter(
    (campaign) =>
      campaign.status === "active" &&
      (campaign.workspaceId === workspaceId || !switchedOff.has(campaign.workspaceId)),
  );
  // With rotation a campaign's enrollments are spread over several accounts,
  // so the campaign filter only narrows the query; each enrollment's own
  // sender decides whose line it is on.
  const sendersOf = (campaign: Campaign) =>
    [campaign.linkedInAccountId, ...campaignSenderIds(campaign)].map(senderOf);
  const lines = new Set(
    line === undefined
      ? active.filter((campaign) => campaign.workspaceId === workspaceId).flatMap(sendersOf)
      : [line],
  );
  const campaigns = active.filter((campaign) => sendersOf(campaign).some((id) => lines.has(id)));
  if (!campaigns.length) return [];
  const campaignsById = new Map(campaigns.map((campaign) => [campaign.id, campaign]));

  const nowMs = Date.now();
  const since = nowMs - 24 * 60 * 60 * 1000;
  const toQueuedSend = (doc: EnrollmentDoc): QueuedSend[] => {
    const enrollment = doc.data() as CampaignEnrollment;
    const campaign = campaignsById.get(enrollment.campaignId);
    if (!campaign || ["stopped", "replied", "connection_sent"].includes(enrollment.status)) return [];
    const sender = senderOf(enrollmentSenderId(campaign, enrollment));
    if (line !== undefined && sender !== line) return [];
    const kind = queuedSendKind(enrollment, campaign);
    const at = Date.parse(enrollment.nextActionAt);
    if (!kind || !(at >= since || (withLongDueInvites && enrollment.status === "queued"))) return [];
    // A send that is due and has not gone out yet is next. Left out, it lost
    // its place today to a lead that was found a minute ago.
    return [{ id: doc.id, at: Math.max(at, nowMs), kind, sender, campaign, doc }];
  };

  try {
    // The campaign filter runs IN the query, not after it. Filtering a
    // workspace-wide limit in memory meant a workspace with more future
    // enrollments than that spread across campaigns silently lost this
    // account's reservations - the planner then happily double-booked slots it
    // simply could not see. Chunked because Firestore caps `in` at 30 values.
    // The `in` field must lead the composite index:
    // (campaignId ASC, workspaceId ASC, nextActionAt ASC).
    const results = await Promise.all(
      workspaceIds.flatMap((id) =>
        chunkIds(
          campaigns.filter((campaign) => campaign.workspaceId === id).map((campaign) => campaign.id),
        ).flatMap((chunk) => {
          const rows = collection<CampaignEnrollment>("campaignEnrollments")
            .where("workspaceId", "==", id)
            .where("campaignId", "in", chunk);
          const from = new Date(since).toISOString();
          return [
            rows.where("nextActionAt", ">=", from),
            // By status, or everybody who is long finished would be read as well.
            ...(withLongDueInvites
              ? [rows.where("status", "==", "queued").where("nextActionAt", "<", from)]
              : []),
          ].map((query) =>
            query
              .orderBy("nextActionAt", "asc")
              .select(...RESERVED_SEND_FIELDS)
              .limit(RESERVED_SLOT_SCAN_LIMIT)
              .get(),
          );
        }),
      ),
    );

    if (results.some((snap) => snap.docs.length === RESERVED_SLOT_SCAN_LIMIT)) {
      console.warn(
        `[data] workspace ${workspaceId} has more than ${RESERVED_SLOT_SCAN_LIMIT} queued rows; ` +
          "days past the last one read may be booked over their cap",
      );
    }
    return results.flatMap((snap) => snap.docs.flatMap(toQueuedSend));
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
    const results = await Promise.all(
      workspaceIds.map((id) =>
        collection<CampaignEnrollment>("campaignEnrollments")
          .where("workspaceId", "==", id)
          .select(...RESERVED_SEND_FIELDS)
          .get(),
      ),
    );
    return results
      .flatMap((snap) => snap.docs.flatMap(toQueuedSend))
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
  const senders = await loadSenders(workspace);
  const accountId = senders.senderOf(linkedInAccountId || campaign.linkedInAccountId);
  const [reservedSends, usedByDay] = await Promise.all([
    listReservedSends(workspace.id, senders, accountId),
    getDailyQuotaUsage(workspace.id, workspace.timezone, accountId || undefined),
  ]);
  return { reservedSends: reservedSends.map(({ id, at, kind }) => ({ id, at, kind })), usedByDay };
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
    // Skipped if a reply, a stop or a manual send changed it meanwhile.
    const written = await updateUnchangedRows(
      moving.map(({ doc }) => ({
        doc, patch: { nextActionAt: new Date(plan.get(doc.id)!).toISOString() },
      })),
    );
    moved += written.size;
  }
  return moved;
}

type EnrollmentWrite = { doc: EnrollmentDoc; patch: Partial<CampaignEnrollment> };

// Writes rows that were planned together and returns the ids it wrote. A row
// that a Stop, a reply or a send changed after it was read is left out. It
// makes Firestore refuse the whole batch, so that batch goes row by row.
async function updateUnchangedRows(rows: EnrollmentWrite[]) {
  const written = new Set<string>();
  const updatedAt = nowIso();
  const changedMeanwhile = (error: unknown) =>
    isNotFoundError(error) || (error as { code?: number } | null)?.code === 9;
  for (let index = 0; index < rows.length; index += 450) {
    const chunk = rows
      .slice(index, index + 450)
      .map(({ doc, patch }) => ({ doc, patch: updatePatch({ ...patch, updatedAt }) }));
    const batch = getDb().batch();
    for (const { doc, patch } of chunk) {
      batch.update(doc.ref, patch, { lastUpdateTime: doc.updateTime });
    }
    try {
      await batch.commit();
      for (const { doc } of chunk) written.add(doc.id);
    } catch (error) {
      if (!changedMeanwhile(error)) throw error;
      await Promise.all(
        chunk.map(async ({ doc, patch }) => {
          try {
            await doc.ref.update(patch, { lastUpdateTime: doc.updateTime });
            written.add(doc.id);
          } catch (rowError) {
            if (!changedMeanwhile(rowError)) throw rowError;
          }
        }),
      );
    }
  }
  return written;
}

// The longest a refused or failed invite waits for a reason of its own:
// LinkedIn blocks a repeated invite for three weeks.
const LONGEST_INVITE_RETRY_MS = 21 * 24 * 60 * 60 * 1000;

// An invite with nothing to wait for but its place in the queue. An error text
// on a row further away than any retry is from something long over, and a missing
// account is none once the account is back.
function waitsForItsPlace(doc: EnrollmentDoc, campaign: Campaign | undefined) {
  const enrollment = doc.data() as CampaignEnrollment;
  return Boolean(
    campaign &&
      enrollment.status === "queued" &&
      queuedSendKind(enrollment, campaign) === "invite" &&
      !enrollment.pendingAction &&
      !enrollment.inviteCooldownParkedAt &&
      !(
        enrollment.lastError &&
        enrollment.lastError !== MISSING_ACCOUNT_ERROR &&
        Date.parse(enrollment.nextActionAt) <= Date.now() + LONGEST_INVITE_RETRY_MS
      ),
  );
}

// The same for a place further down an account's line. Another workspace on that
// account moves its own.
function waitsOnLine({ doc, campaign, at }: QueuedSend, workspaceId: string) {
  return at > Date.now() && doc.data().workspaceId === workspaceId && waitsForItsPlace(doc, campaign);
}

// The zones send windows are read in, by lead. Only leads of campaigns that have
// a window are read, and only their location: a long queue of whole leads is
// tens of megabytes.
async function loadLeadTimeZones(workspace: Workspace, sends: QueuedSend[]) {
  const zones = new Map<string, string | undefined>();
  const leadIds = sends
    .filter(({ campaign }) => (campaign.sendWindow || "always") !== "always")
    .map(({ doc }) => String(doc.data().leadId));
  for (let index = 0; index < leadIds.length; index += 300) {
    const refs = leadIds.slice(index, index + 300).map((id) => collection<Lead>("leads").doc(id));
    for (const snap of await getDb().getAll(...refs, { fieldMask: ["location"] })) {
      zones.set(snap.id, sendWindowTimeZoneForLead(snap.data()?.location, workspace.timezone));
    }
  }
  return zones;
}

// New times for some of the sends on one account's line, around all the others
// on it. Parked sends go back in by the time they had, and the ones planned with
// them follow in their order. Without a parked send, an invite keeps its time
// unless an earlier day has a free place or its own day has too many.
async function planLine(
  workspace: Workspace,
  sender: string,
  line: QueuedSend[],
  sends: QueuedSend[],
): Promise<EnrollmentWrite[]> {
  if (!sends.length) return [];
  const [zones, usedByDay, pausedUntil] = await Promise.all([
    loadLeadTimeZones(workspace, sends),
    getDailyQuotaUsage(workspace.id, workspace.timezone, sender || undefined),
    getInviteCooldown(workspace.id, sender),
  ]);
  const parked = sends.some(({ doc }) => doc.data().pausedDeferredAt);
  const nowMs = Date.now();
  const plan = await planActionSlots({
    workspace,
    campaign: sends[0].campaign,
    context: {
      reservedSends: line.map(({ id, at, kind, doc }) => ({
        id, at, kind, elsewhere: doc.data().workspaceId !== workspace.id,
      })),
      usedByDay,
    },
    actions: [...sends]
      .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
      .map(({ id, at, kind, campaign, doc }, index) => {
        const from = kind === "invite" && pausedUntil ? Date.parse(pausedUntil) : nowMs;
        return {
          id,
          kind,
          window: campaign.sendWindow || "always",
          timezone: zones.get(doc.data().leadId),
          // A millisecond apart, so that the planner takes them in this order. A
          // message that only makes room never goes ahead of its wait step.
          ...(parked
            ? { earliestAt: kind === "message" && !doc.data().pausedDeferredAt ? at : from + index }
            : { earliestAt: from, heldAt: Date.parse(doc.data().nextActionAt) }),
        };
      }),
  });
  return sends.flatMap(({ id, doc }) => {
    const { nextActionAt: held, pausedDeferredAt, backfeed } = doc.data() as CampaignEnrollment;
    const slot = plan.get(id)!;
    if (slot === Date.parse(held) && !pausedDeferredAt) return [];
    const nextActionAt = new Date(slot).toISOString();
    return [{
      doc,
      patch: {
        nextActionAt,
        pausedDeferredAt: undefined,
        // The undo of a Backfeed trade only knows a row that still stands where
        // Backfeed put it.
        ...(backfeed?.to === held ? { backfeed: { ...backfeed, to: nextActionAt } } : {}),
      },
    }];
  });
}

// A new invite is booked at the end of its account's line, which can be months
// long. Places in front of it come free all the time: a paused agent, a stopped
// lead, a higher daily limit. This moves waiting invites up into them, in the
// order they stand. A day can also have too many: the ones that were due while
// nothing could go out, or a lower limit. Its last ones then go to the next day.
// So one place moves about one invite per day of the queue, and the rest of the
// queue is not written.
export async function bringQueuedInvitesForward(workspaceId: string) {
  const workspace = await findWorkspace(workspaceId);
  if (!workspace) return 0;
  const [agents, senders] = await Promise.all([listAgents(workspaceId), loadSenders(workspace)]);
  let queue = await listReservedSends(workspaceId, senders, undefined, true);

  // pauseAgent parks an agent's waiting invites. This catches the ones it could
  // not reach, and agents that were paused before it did that.
  for (const agent of agents) {
    if (agent.status !== "paused") continue;
    if (!queue.some((send) => send.campaign.groupId === agent.targetGroupId && waitsOnLine(send, workspaceId))) continue;
    const parked = await parkWaitingInvites(workspaceId, agent.id);
    queue = queue.filter(({ id }) => !parked.has(id));
  }

  let moved = 0;
  for (const sender of new Set(queue.map((send) => send.sender))) {
    // Nothing goes out from an account that is not connected.
    if (!senders.isConnected(sender)) continue;
    const line = queue.filter((send) => send.sender === sender);
    const waiting = line.filter(
      ({ doc, campaign }) => doc.data().workspaceId === workspaceId && waitsForItsPlace(doc, campaign),
    );
    moved += (await updateUnchangedRows(await planLine(workspace, sender, line, waiting))).size;
  }
  return moved;
}

export const queuedInvitePassTask = (workspaceId: string) => `bring-queued-invites-forward-${workspaceId}`;

// For when the owner frees places in the queue, adds some or reconnects LinkedIn:
// the next tick plans the waiting invites again, not the one in up to six hours.
// Never fails the change itself.
export async function replanQueuedInvites(workspaceId: string) {
  await releaseSystemTask(queuedInvitePassTask(workspaceId)).catch((error) => {
    console.error(
      `[data] waiting invites of ${workspaceId} move up later:`,
      error instanceof Error ? error.message : error,
    );
  });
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

// Reply, then follow-up, then invite, as the planner ranks them
// (ACTION_PRIORITY). An account sends one thing every few minutes and the first
// due row takes that slot. By time alone, invites that had waited longer took
// it from a follow-up whose wait had just ended.
function dueRank({ status }: CampaignEnrollment) {
  if (status === "reply_received") return 0;
  return status === "connected" || status === "message_sent" ? 1 : 2;
}

// Everybody a full day turned away is due the moment the next one opens. By
// name, the same person could lose that tie every day.
function compareDueEnrollments(a: CampaignEnrollment, b: CampaignEnrollment) {
  return dueRank(a) - dueRank(b) ||
    a.nextActionAt.localeCompare(b.nextActionAt) ||
    (a.createdAt || "").localeCompare(b.createdAt || "");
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
// With a sender, only the rows that name it.
export async function listConnectionSentEnrollments(workspaceId: string, linkedInAccountId?: string) {
  let query: FirebaseFirestore.Query<CampaignEnrollment> = collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("status", "==", "connection_sent");
  if (linkedInAccountId) query = query.where("linkedInAccountId", "==", linkedInAccountId);
  const snap = await query.get();
  return snap.docs.map((doc) => doc.data());
}

// Invites the sequence gave up on that the lead may still accept. Equality
// filters only, so no composite index is needed.
export async function listExpiredInviteEnrollments(workspaceId: string, linkedInAccountId?: string) {
  let query: FirebaseFirestore.Query<CampaignEnrollment> = collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("inviteExpired", "==", true)
    .where("status", "==", "stopped");
  if (linkedInAccountId) query = query.where("linkedInAccountId", "==", linkedInAccountId);
  const snap = await query.get();
  return snap.docs.map((doc) => doc.data());
}

// AI replies must not wait behind a page of older due invites, so they have a
// query of their own. Oldest first: an unordered page could leave out the one
// that is due.
async function dueReplyEnrollmentsForWorkspace(workspaceId: string, limit: number) {
  const nowMs = Date.now();
  const base = collection<CampaignEnrollment>("campaignEnrollments")
    .where("workspaceId", "==", workspaceId)
    .where("status", "==", "reply_received");

  try {
    const snap = await base
      .where("nextActionAt", "<=", new Date(nowMs).toISOString())
      .orderBy("nextActionAt")
      .limit(limit)
      .get();
    return snap.docs.map((doc) => doc.data());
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
  // Checked on the stored row inside the transaction. When it fails nothing is
  // written and this returns false.
  onlyIf?: (current: CampaignEnrollment) => boolean,
) {
  const ref = collection<CampaignEnrollment>("campaignEnrollments").doc(id);
  const safePatch = { ...patch };
  delete safePatch.id;
  delete safePatch.workspaceId;
  delete safePatch.campaignId;
  delete safePatch.leadId;
  delete safePatch.createdAt;

  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const enrollment = snap.data();

    if (!enrollment || enrollment.workspaceId !== workspaceId) {
      throw new Error("Enrollment not found.");
    }
    if (onlyIf && !onlyIf(enrollment)) return false;

    transaction.update(ref, updatePatch({
      ...safePatch,
      workspaceId: enrollment.workspaceId,
      updatedAt: nowIso(),
    }));
    return true;
  });
}

// What a send leaves on the row. Worked out from the row and its campaign as
// they are stored at that moment: a Stop, a reply or an edited sequence can have
// come in while LinkedIn was answering.
export async function updateEnrollmentAfterSend(
  workspaceId: string,
  id: string,
  patchFor: (enrollment: CampaignEnrollment, campaign?: Campaign) => Partial<CampaignEnrollment>,
) {
  const ref = collection<CampaignEnrollment>("campaignEnrollments").doc(id);
  await getDb().runTransaction(async (transaction) => {
    const enrollment = (await transaction.get(ref)).data();
    if (!enrollment || enrollment.workspaceId !== workspaceId) throw new Error("Enrollment not found.");
    const campaign = (await transaction.get(collection<Campaign>("campaigns").doc(enrollment.campaignId))).data();
    transaction.update(ref, updatePatch({ ...patchFor(enrollment, campaign), updatedAt: nowIso() }));
  });
}

export async function claimEnrollmentAction(input: {
  expectedCampaignUpdatedAt: string;
  workspaceId: string;
  id: string;
  expectedStatus: CampaignEnrollment["status"];
  expectedStepIndex: number;
  kind: NonNullable<CampaignEnrollment["pendingAction"]>["kind"];
  // The owner's own text for this message as the send read it. An AI message
  // takes a while to write, and a text saved in that time must win.
  expectedEdit?: { stepId: string; text?: string };
}) {
  const ref = collection<CampaignEnrollment>("campaignEnrollments").doc(input.id);
  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const enrollment = snap.data();

    if (!enrollment || enrollment.workspaceId !== input.workspaceId) return false;
    if (enrollment.status !== input.expectedStatus) return false;
    if (enrollment.currentStepIndex !== input.expectedStepIndex) return false;
    if (enrollment.pendingAction) return false;
    const { expectedEdit } = input;
    if (expectedEdit && enrollment.messageEdits?.[expectedEdit.stepId] !== expectedEdit.text) return false;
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

// Backfeed: waiting invites of one LinkedIn account trade their slots. Each
// takes the slot of the next one, and the last takes the slot of the first.
// Every row is read again here and nothing is written unless each still waits
// at the slot and step the plan saw, so the tick always wins a race. The times
// only change hands, so the account's daily cap and spacing are as they were.
// Returns false when the trade was dropped.
export async function swapBackfeedSlots(input: {
  workspaceId: string;
  runId: string;
  sender: string;
  rows: { id: string; campaignId: string; slot: string; stepIndex: number }[];
}) {
  const refs = input.rows.map(({ id }) => collection<CampaignEnrollment>("campaignEnrollments").doc(id));
  const campaignRefs = [...new Set(input.rows.map((row) => row.campaignId))]
    .map((id) => collection<Campaign>("campaigns").doc(id));
  return getDb().runTransaction(async (transaction) => {
    // The plan can outlive a switch-off, a pause or a newer daily claim.
    const state = (await transaction.get(collection<BackfeedState>(BACKFEED_STATE_COLLECTION).doc(input.workspaceId))).data();
    if (!state || state.runId !== input.runId || (state.mode !== "watching" && state.mode !== "acting")) return false;
    const workspace = (await transaction.get(collection<Workspace>("workspaces").doc(input.workspaceId))).data();
    if (workspace?.settings?.backfeedEnabled !== true || workspace.settings.outreachPaused || !entitlementsFor(workspace).subscriptionActive) return false;
    const rows = (await Promise.all(refs.map((ref) => transaction.get(ref)))).map((snap) => snap.data());
    const campaigns = new Map(
      (await Promise.all(campaignRefs.map((ref) => transaction.get(ref)))).map((snap) => [snap.id, snap.data()]),
    );
    for (const [index, row] of rows.entries()) {
      const planned = input.rows[index];
      if (!row || !waitsAtSlot(row, input.workspaceId, planned.slot)) return false;
      if (row.currentStepIndex !== planned.stepIndex || row.campaignId !== planned.campaignId) return false;
      const campaign = campaigns.get(row.campaignId);
      if (!campaign || campaign.workspaceId !== input.workspaceId || queuedSendKind(row, campaign) !== "invite") return false;
    }
    const at = nowIso();
    for (const [index, row] of rows.entries()) {
      const slot = input.rows[(index + 1) % rows.length].slot;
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
      "inviteCooldownParkedAt", "campaignId", "leadId", "createdAt",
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
        createdAt: row.createdAt,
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

// Stops all outreach to this lead, for good: the rows get a lastError that
// enrollmentBlocksAiReply recognizes, so AI does not keep talking.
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
      (reason === OWNER_MESSAGED_OUTREACH_ERROR || canStillContact(enrollment))
    );
  });

  const now = nowIso();
  for (let index = 0; index < live.length; index += 450) {
    const batch = getDb().batch();
    live.slice(index, index + 450).forEach((doc) => batch.update(doc.ref, stopPatch(doc.data(), reason, now)));
    await batch.commit();
    const stopped = live.slice(index, index + 450).map((doc) => doc.data())
      .filter((item) => canStillContact(item) || item.lastError !== reason);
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

  if (live.some((doc) => doc.data().status === "queued")) await replanQueuedInvites(workspaceId);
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
// confirmed-booking notification. Both remain individually idempotent. Reply sync
// reads a reply more than once, so the lock says which one it was for.
export async function claimLeadOutcomeNotification(
  workspaceId: string,
  leadId: string,
  kind: LeadOutcomeNotificationKind,
  messageId: string,
): Promise<boolean | "this-reply"> {
  const ref = getDb()
    .collection("notificationLocks")
    .doc(leadOutcomeNotificationLockId(workspaceId, leadId, kind));

  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    if (snap.exists) return snap.data()?.messageId === messageId && "this-reply";
    transaction.set(ref, {
      workspaceId,
      leadId,
      kind,
      messageId,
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
  // When LinkedIn says it went out. For a send whose answer was lost and that is
  // stored late: it belongs before a reply that arrived in the meantime.
  sentAt?: string;
  // Optional intent classification for the latest inbound reply.
  replyIntent?: Conversation["replyIntent"];
  replyIntentReason?: string;
  replyIntentConfidence?: number;
  replyIntentNextStepHint?: string;
}) {
  const id = `${input.workspaceId}-${input.leadId}`;
  const timestamp = nowIso();
  const createdAt = input.sentAt || timestamp;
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
      createdAt,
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
        messages: input.sentAt
          ? [...(existingConversation?.messages || []), message]
              .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
          : FieldValue.arrayUnion(message),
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
        createdAt,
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
      kind: inserted.message.direction, at: createdAt, messageId: inserted.message.id,
      body: input.body, previous: inserted.previous,
    });
  }
  return Boolean(inserted);
}

export async function setConversationReplyIntent(
  workspaceId: string,
  leadId: string,
  intent: {
    messageId: string;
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
      replyIntentMessageId: intent.messageId,
      ...(intent.intent === "meeting_booked" &&
      intent.confidence >= MEETING_BOOKED_CONFIDENCE
        ? { meetingBookedAt: timestamp }
        : {}),
      ...(isHotReply(intent.intent, intent.confidence) ? { interestedAt: timestamp } : {}),
      ...(intent.intent === "negative" ? { refusedAt: timestamp } : {}),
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

const EVERY_REPLY_INTENT = Object.keys({
  hot: true, meeting_booked: true, warm: true, question: true,
  neutral: true, not_now: true, negative: true, ooo: true,
} satisfies Record<NonNullable<Conversation["replyIntent"]>, true>);

// Every conversation the lead answered, however long ago. Each automated
// message counts as an update, so on a busy account the list above holds
// hardly anything else after a day or two and the replies fall off its end.
// Two equality filters need no composite index; sorting in the query would.
export async function listAnsweredConversations(workspaceId: string) {
  const snap = await collection<Conversation>("conversations")
    .where("workspaceId", "==", workspaceId)
    .where("replyIntent", "in", EVERY_REPLY_INTENT)
    .get();
  return snap.docs.map((doc) => doc.data()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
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
// it, so adding it can only under-send.
//
// senderRefs holds the account's own doc first, then those of the same LinkedIn
// under another Omentir login. LinkedIn sees one person sending both.
function usageRefs(workspaceId: string, day: string, linkedInAccountIds: string[] = []) {
  const usageDays = getDb().collection("usageDays");
  return {
    workspaceRef: usageDays.doc(`${workspaceId}-${day}`),
    senderRefs: linkedInAccountIds.map((id) => usageDays.doc(`sender-${cleanId(id)}-${day}`)),
  };
}

// The rows of one LinkedIn account, this one first. Every login that connects it
// has a row of its own.
async function rowsOfSameLinkedIn(linkedInAccountId: string | undefined) {
  if (!linkedInAccountId) return { ids: [] as string[] };
  const accounts = collection<LinkedInAccount>("linkedinAccounts");
  const accountId = (await accounts.doc(linkedInAccountId).get()).data()?.accountId;
  if (!accountId) return { ids: [linkedInAccountId] };
  const same = await accounts.where("accountId", "==", accountId).select("workspaceId", "createdAt").get();
  const ids = [...new Set([linkedInAccountId, ...same.docs.map((doc) => doc.id)])];
  // Everyone uses the day of the first connection. Crossing another login's
  // midnight must not create a second allowance for the same sender.
  const first = same.docs.sort((a, b) =>
    String(a.data().createdAt).localeCompare(String(b.data().createdAt)) || a.id.localeCompare(b.id),
  )[0];
  return { ids, firstWorkspace: ids.length > 1 ? first?.data().workspaceId as string | undefined : undefined };
}

async function senderUsage(workspaceId: string, timezone?: string, linkedInAccountId?: string) {
  const { ids, firstWorkspace } = await rowsOfSameLinkedIn(linkedInAccountId);
  const zone = firstWorkspace ? (await findWorkspace(firstWorkspace))?.timezone ?? "UTC" : timezone;
  const today = quotaDayKey(zone);
  return { today, ...usageRefs(workspaceId, today, ids) };
}

const sumOf = (snaps: FirebaseFirestore.DocumentSnapshot[], kind: "invites" | "messages") =>
  snaps.reduce((sum, snap) => sum + Number(snap.data()?.[kind] || 0), 0);

export async function hasDailyQuotaRemaining(
  workspaceId: string,
  kind: "invites" | "messages",
  limit: number,
  timezone: string | undefined,
  linkedInAccountId?: string,
) {
  const { workspaceRef, senderRefs } = await senderUsage(workspaceId, timezone, linkedInAccountId);
  return sumOf(await getDb().getAll(workspaceRef, ...senderRefs), kind) < limit;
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
  const { workspaceRef, senderRefs } = await senderUsage(workspaceId, timezone, linkedInAccountId);
  const used = await getDb().getAll(workspaceRef, ...senderRefs);
  return { [quotaDayKey(timezone)]: { invites: sumOf(used, "invites"), messages: sumOf(used, "messages") } };
}

// The daily discovered-lead target is per agent, not per workspace: a
// workspace running three agents should get three agents' worth of leads, and
// one agent's early-morning run must not starve the others. Keyed like the
// per-account profile-view budget (`account-...` docs) in the same collection.
export async function getDailyLeadDiscoveryUsage(
  agent: Agent,
  timezone: string | undefined,
) {
  const day = leadDiscoveryDay(agent, timezone).dayKey;
  const snap = await getDb().collection("usageDays").doc(`agent-${agent.id}-${day}`).get();
  const data = snap.data() || {};
  return {
    day,
    discoveredLeads: Math.max(0, Number(data.discoveredLeads || 0)),
    attempts: Math.max(0, Number(data.leadDiscoveryAttempts || 0)),
  };
}

// `day` is the run's leadDiscoveryDay, whose allowance it used.
export async function recordDailyLeadDiscoveryRun(
  workspaceId: string,
  agentId: string,
  day: string,
  leadsAdded: number,
) {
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

// A timeout can mean the last available send succeeded. Count it while
// LinkedIn is checked, and keep the receipt on the claim so recovery cannot
// charge it twice or refund a different day.
export async function countUnconfirmedSend(enrollment: CampaignEnrollment, timezone: string | undefined, linkedInAccountId: string) {
  const { workspaceId } = enrollment;
  const { today, senderRefs: [usage] } = await senderUsage(workspaceId, timezone, linkedInAccountId);
  const ref = collection<CampaignEnrollment>("campaignEnrollments").doc(enrollment.id);
  await getDb().runTransaction(async (transaction) => {
    const row = (await transaction.get(ref)).data();
    const pending = row?.pendingAction;
    if (row?.workspaceId !== workspaceId || !pending || pending.quotaId) return;
    const kind = pending.kind === "connection" ? "invites" : "messages";
    transaction.set(usage, {
      workspaceId, day: today, linkedInAccountId, [kind]: FieldValue.increment(1), updatedAt: nowIso(),
    }, { merge: true });
    transaction.update(ref, { pendingAction: { ...pending, quotaId: usage.id } });
  });
}

// Only the tick that clears the matching claim may give its place back.
export async function clearUndeliveredSend(enrollment: CampaignEnrollment) {
  const ref = collection<CampaignEnrollment>("campaignEnrollments").doc(enrollment.id);
  return getDb().runTransaction(async (transaction) => {
    const row = (await transaction.get(ref)).data();
    const pending = row?.pendingAction;
    if (row?.workspaceId !== enrollment.workspaceId || !pending ||
        pending.startedAt !== enrollment.pendingAction?.startedAt) return false;
    const unchanged = row.status === enrollment.status && row.currentStepIndex === enrollment.currentStepIndex;
    if (pending.quotaId) {
      const kind = pending.kind === "connection" ? "invites" : "messages";
      transaction.update(getDb().collection("usageDays").doc(pending.quotaId), { [kind]: FieldValue.increment(-1) });
    }
    transaction.update(ref, {
      pendingAction: FieldValue.delete(),
      ...(unchanged ? { lastError: FieldValue.delete() } : {}),
      updatedAt: nowIso(),
    });
    return unchanged;
  });
}

// Count confirmed sends only. A definitive LinkedIn refusal costs nothing.
export async function consumeDailyQuota(
  workspaceId: string,
  kind: "invites" | "messages",
  limit: number,
  timezone: string | undefined,
  linkedInAccountId?: string,
) {
  const { today, workspaceRef, senderRefs } = await senderUsage(workspaceId, timezone, linkedInAccountId);
  const refs = [...senderRefs, workspaceRef];
  const [ref] = refs;

  return getDb().runTransaction(async (transaction) => {
    const used = await transaction.getAll(...refs);
    const current = Number(used[0].data()?.[kind] || 0);

    if (sumOf(used, kind) >= limit) return false;

    transaction.set(
      ref,
      {
        workspaceId,
        day: today,
        ...(linkedInAccountId ? { linkedInAccountId } : {}),
        [kind]: current + 1,
        updatedAt: nowIso(),
      },
      { merge: true },
    );
    return true;
  });
}

/** How many of the workspace's lead checks this agent may use today, see shareLeadChecks. */
export async function getLeadCheckShare(agent: Agent, limit: number, timezone: string | undefined) {
  const now = Date.now();
  const { year, month, day, dayKey } = zonedParts(timezone, now);
  const dayStarts = zonedTimeToUtc(timezone, { year, month, day });
  const dayEnds = zonedTimeToUtc(timezone, { year, month, day: day + 1 });
  const [today, yesterday, agents] = await Promise.all([
    usageRefs(agent.workspaceId, dayKey).workspaceRef.get(),
    usageRefs(agent.workspaceId, zonedParts(timezone, dayStarts - 1).dayKey).workspaceRef.get(),
    listAgents(agent.workspaceId),
  ]);
  const usedToday: Record<string, LeadCheckUse> = today.data()?.leadFiltersByAgent || {};
  const usedYesterday: Record<string, LeadCheckUse> | undefined = yesterday.data()?.leadFiltersByAgent;

  // Its daily search is still to come. A search right after midnight does not
  // count: that was the last try of an agent that searches late in the evening.
  const awaitsTurn = ({ lastRunAt, nextRunAt, runAnchorAt, runAtHour }: Agent) => {
    if (!lastRunAt || Date.parse(lastRunAt) < dayStarts) return true;
    const due = Date.parse(nextRunAt);
    const slot = runAnchorAt
      ? nextAnchoredAgentRunAt(runAnchorAt, timezone, due - 1)
      : nextLocalAgentRunAt(normalizeRunAtHour(runAtHour), timezone, due - 1);
    return Date.parse(slot) === due;
  };

  // One that cannot search right now holds nothing back from the others.
  const searching = agents.filter(({ id, mode, status }) =>
    id !== agent.id && mode !== "outreach" && (status === "active" || status === "running"));
  const others: AgentToCome[] = searching
    .filter(({ status, nextRunAt }) => status === "running" || Date.parse(nextRunAt) < dayEnds)
    .map((other) => {
      const use = usedToday[other.id] || {};
      // No entry for yesterday: it needed none, unless it is new or nobody has one.
      const before = usedYesterday && other.lastRunAt ? usedYesterday[other.id] || {} : undefined;
      const toCome = awaitsTurn(other);
      return {
        used: use.used || 0,
        // One that had its turn and got enough holds nothing back.
        wants: use.short ? Infinity : toCome ? checksWanted(before) : 0,
        firstSearchAt: toCome ? Date.parse(other.nextRunAt) : undefined,
      };
    });

  const total = Number(today.data()?.leadFilters || 0);
  const { used, short } = usedToday[agent.id] || {};
  const share = shareLeadChecks({ limit, total, own: { used, short: short && !awaitsTurn(agent) }, others, now });
  const ifToday = (at: number | null) => (at && at < dayEnds ? new Date(at).toISOString() : null);
  return {
    ...share,
    day: dayKey,
    // Agents that need more checks than they get, where the limit is what stops them.
    othersAreShort:
      Math.max(total, Number(yesterday.data()?.leadFilters || 0)) >= 0.9 * limit &&
      searching.some(({ id }) => usedToday[id]?.short || usedYesterday?.[id]?.short),
    lookAgainAt: ifToday(share.lookAgainAt),
    searchMoreAt: ifToday(share.searchMoreAt),
  };
}

/**
 * Reserves one lead check, before the model is asked, so that agents searching
 * at the same time cannot pass the workspace's limit. `part` is what this agent
 * may use of it.
 */
export async function consumeLeadCheck(
  agent: Agent,
  limit: number,
  part: number,
  timezone: string | undefined,
) {
  const day = quotaDayKey(timezone);
  const ref = usageRefs(agent.workspaceId, day).workspaceRef;
  return getDb().runTransaction(async (transaction) => {
    const data = (await transaction.get(ref)).data() || {};
    const total = Number(data.leadFilters || 0);
    const used = Number(data.leadFiltersByAgent?.[agent.id]?.used || 0);
    const allowed = total < limit && used < part;
    transaction.set(
      ref,
      {
        workspaceId: agent.workspaceId,
        day,
        ...(allowed ? { leadFilters: total + 1 } : {}),
        leadFiltersByAgent: { [agent.id]: allowed ? { used: used + 1 } : { short: true } },
        updatedAt: nowIso(),
      },
      { merge: true },
    );
    return allowed;
  });
}

// Live LinkedIn profile views (/users/{id} reads) are the access pattern
// LinkedIn's "high volume of profile data" enforcement flags, so they share a
// persistent per-account daily budget. Firestore-backed (unlike the old
// in-process counter) so restarts and multiple server processes cannot reset
// or multiply the one limit protecting the customer's account. Any failure
// reads as "budget spent" - under-viewing is the safe direction.
// Looks at people a send cannot do without have counters of their own.
export async function consumeProfileViewBudget(
  accountId: string,
  limit: number,
  counter: "profileViews" | "inviteProfileViews" | "messageProfileViews" = "profileViews",
) {
  const today = new Date().toISOString().slice(0, 10);
  const ref = getDb()
    .collection("usageDays")
    .doc(`account-${cleanId(accountId)}-${today}`);

  try {
    return await getDb().runTransaction(async (transaction) => {
      const snap = await transaction.get(ref);
      const current = Number(snap.data()?.[counter] || 0);
      if (current >= limit) return false;

      transaction.set(
        ref,
        {
          accountId,
          day: today,
          [counter]: current + 1,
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

export async function getSendProfileViews(accountId: string) {
  const today = new Date().toISOString().slice(0, 10);
  const snap = await getDb().collection("usageDays").doc(`account-${cleanId(accountId)}-${today}`).get();
  const day = snap.data();
  return { invite: Number(day?.inviteProfileViews || 0), message: Number(day?.messageProfileViews || 0) };
}

/** How many of the account's daily profile views are used up. */
export async function profileViewsToday(accountId: string) {
  const today = new Date().toISOString().slice(0, 10);
  const snap = await getDb().collection("usageDays").doc(`account-${cleanId(accountId)}-${today}`).get();
  return Number(snap.data()?.profileViews || 0);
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

// Messages a reply check did not get to because newer ones filled its read.
// They go back to sinceMs and are read page by page from cursor on.
export type UnreadMessages = {
  sinceMs: number;
  cursor: string;
  // When the read was cut off. Everything it did get to was stored after this.
  cutOffAt: number;
  // Of the page at cursor, so that one that never works comes to an end.
  tries: number;
};

// Interval claim for recurring background tasks (webhook registration, the
// per-account acceptance sweep, reply sync). Returns null while the interval
// since the last run has not elapsed; on a successful claim returns the
// previous run's epoch ms (0 for the first run) and how far a poller has read.
// The claim is written before anything is read, so it leaves that alone: a run
// that a deploy kills must not take its stretch with it.
export async function claimSystemTask(taskId: string, intervalMs: number) {
  const ref = getDb().collection("automationLocks").doc(`task-${cleanId(taskId)}`);

  return getDb().runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const lastRunAt = snap.exists ? Number(snap.data()?.lastRunAt || 0) : 0;
    const now = Date.now();

    if (lastRunAt && now - lastRunAt < intervalMs) return null;

    const readUpTo = Number(snap.data()?.readUpTo ?? lastRunAt);
    transaction.set(ref, { taskId, lastRunAt: now, readUpTo, updatedAt: nowIso() }, { merge: true });
    return {
      previousRunAt: lastRunAt,
      claimedAt: now,
      readUpTo,
      unread: snap.data()?.unread as UnreadMessages | undefined,
    };
  });
}

export const replySyncTaskId = (accountId: string) => `reply-sync-${accountId}`;

// Every reply from before this was read by the account's reply check.
export async function getReplyReadPosition(accountId: string): Promise<number | undefined> {
  const snap = await getDb()
    .collection("automationLocks")
    .doc(`task-${cleanId(replySyncTaskId(accountId))}`)
    .get();
  return snap.data()?.unread?.sinceMs ?? snap.data()?.readUpTo;
}

// Only after everything before readUpTo was read and stored, but for unread.
export async function saveReadPosition(taskId: string, readUpTo: number, unread?: UnreadMessages) {
  await getDb()
    .collection("automationLocks")
    .doc(`task-${cleanId(taskId)}`)
    .set({ readUpTo, unread: unread ?? FieldValue.delete(), updatedAt: nowIso() }, { merge: true });
}

export async function releaseSystemTask(taskId: string, restore?: { previousRunAt: number; claimedAt: number }) {
  const ref = getDb().collection("automationLocks").doc(`task-${cleanId(taskId)}`);
  if (!restore) return ref.delete();
  await getDb().runTransaction(async (transaction) => {
    const current = await transaction.get(ref);
    if (current.data()?.lastRunAt !== restore.claimedAt) return;
    transaction.set(
      ref,
      { taskId, lastRunAt: restore.previousRunAt, updatedAt: nowIso() },
      { merge: true },
    );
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
// human to LinkedIn, which rate-checks per account. So a send for the same
// LinkedIn under another login counts too.
export async function claimActionSlot(workspaceId: string, linkedInAccountId: string) {
  // Distinct from the old `inviteSpacing` collection: the semantics changed
  // (all actions, not just invites), so starting a fresh doc avoids inheriting
  // an invite-only cursor. Worst case one extra action in the first window
  // after rollout.
  const spacing = getDb().collection("actionSpacing");
  const ref = spacing.doc(linkedInAccountId);
  const refs = (await rowsOfSameLinkedIn(linkedInAccountId)).ids.map((id) => spacing.doc(id));
  const intervalMs = SPACING_MINUTES * 60 * 1000;

  return getDb().runTransaction(async (transaction) => {
    const snaps = await transaction.getAll(...refs);
    const lastSentAt = Math.max(...snaps.map((snap) => Number(snap.data()?.lastSentAt || 0)));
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
  // The one try this pause allows has been made (claimInviteCooldownProbe).
  probed: boolean;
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
    probed: typeof snap.data()?.probedAt === "string",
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
