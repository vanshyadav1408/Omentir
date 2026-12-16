// The automation tick used to find the leads that still needed enrolling by
// reading every lead of every active campaign, plus one enrollment lookup per
// lead, on every run: about 95,000 document reads every two minutes to enroll
// a handful of people. It now re-checks only the leads that changed since the
// last run.
//
// A lead's own record is not the only thing that decides whether it may be
// enrolled: the workspace's campaigns, its agents and its restrictions decide
// too. So a workspace whose campaigns or agents changed, or that had a
// restriction removed, has its groups read in full once. Every group is still
// read in full a few times a day, as a net for anything none of these show.
import { createHash } from "crypto";
import type { Agent, Campaign, Lead } from "./types";

// Records in the automationLocks collection. The second is written when a
// restriction is removed (blacklist.ts) and only ever read by the tick, so a
// removal can never be overwritten by a run that was already under way.
export const ENROLLMENT_SYNC_STATE_ID = "enrollment-sync";
export const ENROLLMENT_RESYNC_REQUESTS_ID = "enrollment-resync";

export const ENROLLMENT_FULL_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
// A campaign whose sync failed is read in full on the very next run. If that
// fails as well it is retried this often, not on every run: a campaign that
// keeps failing would otherwise re-read its whole group every two minutes,
// which is the database bill this file exists to prevent.
export const ENROLLMENT_FAILED_RETRY_MS = 30 * 60 * 1000;
// How far behind the last run the changed-lead read reaches. Covers clock
// drift between the servers that stamp leads, and a lead saved while the last
// run was already reading.
export const ENROLLMENT_SYNC_OVERLAP_MS = 10 * 60 * 1000;

export type EnrollmentSyncState = {
  // When the last sync started. Leads changed after it are checked again.
  cursorAt?: string;
  // Epoch ms of the last sync that read every group in full.
  fullSyncAt?: number;
  // What each synced workspace's campaigns and agents looked like last time.
  workspaceKeys?: Record<string, string>;
  // Campaigns whose last sync failed: epoch ms from which each is read in full.
  retryAt?: Record<string, number>;
  // When each workspace last had a restriction removed.
  resyncRequestedAt?: Record<string, string>;
};

export function isFullEnrollmentSyncDue(state: EnrollmentSyncState, now = Date.now()) {
  if (!state.cursorAt || !state.fullSyncAt) return true;
  return now - state.fullSyncAt >= ENROLLMENT_FULL_SYNC_INTERVAL_MS;
}

/** The `updatedAt` from which changed leads are read for this run. */
export function changedLeadsSince(cursorAt: string) {
  return new Date(Date.parse(cursorAt) - ENROLLMENT_SYNC_OVERLAP_MS).toISOString();
}

/**
 * Changes whenever something other than a lead could make one of the
 * workspace's leads newly enrollable: a campaign created, resumed, deleted or
 * moved to another group, an agent resumed or deleted, an agent's leads-only
 * switch flipped, or a restriction removed (`resyncRequestedAt`). An agent
 * merely running (active, running, error) does not change it, or every
 * discovery run would force a full read.
 */
export function enrollmentWorkspaceKey(
  campaigns: Array<Pick<Campaign, "id" | "groupId" | "status">>,
  agents: Array<Pick<Agent, "id" | "status" | "leadsOnly">>,
  resyncRequestedAt = "",
) {
  const parts = [
    `resync:${resyncRequestedAt}`,
    ...campaigns.map((campaign) => `campaign:${campaign.id}:${campaign.groupId}:${campaign.status}`),
    ...agents.map(
      (agent) =>
        `agent:${agent.id}:${agent.status === "paused" ? "paused" : "on"}:${agent.leadsOnly ? "leads-only" : "outreach"}`,
    ),
  ].sort();
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

/**
 * Which leads one campaign has to check this run: "all" for a full read of its
 * group, otherwise only the changed leads that sit in its group (often none).
 */
export function leadsToCheckForCampaign(input: {
  campaign: Pick<Campaign, "workspaceId" | "groupId">;
  fullSyncDue: boolean;
  previousKey: string | undefined;
  currentKey: string;
  changedLeads: Lead[];
  // Set while the campaign is waiting to be read in full after a failure.
  retryAt?: number;
  now?: number;
}): "all" | Lead[] {
  if (input.fullSyncDue || input.previousKey !== input.currentKey) return "all";
  if (input.retryAt !== undefined && (input.now ?? Date.now()) >= input.retryAt) return "all";
  return input.changedLeads.filter(
    (lead) =>
      lead.workspaceId === input.campaign.workspaceId &&
      (lead.groupIds || []).includes(input.campaign.groupId),
  );
}

/**
 * From when a campaign is next read in full because its sync failed, or
 * undefined when it is not waiting for one. The first failure is retried on
 * the next run, so a passing error costs two minutes as it always did. Only a
 * full read that fails again backs off.
 */
export function enrollmentRetryAt(input: {
  previous: number | undefined;
  readAll: boolean;
  failed: boolean;
  now: number;
}) {
  if (!input.failed) return input.readAll ? undefined : input.previous;
  if (input.previous === undefined) return input.now;
  return input.readAll ? input.now + ENROLLMENT_FAILED_RETRY_MS : input.previous;
}
