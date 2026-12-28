import "server-only";

import { enrollmentSenderId } from "@/lib/sender-rotation";
import { FieldValue } from "firebase-admin/firestore";
import {
  MAX_DAILY_INVITE_WITHDRAWALS,
  acceptanceSample,
  normalizeInviteWithdrawAfterDays,
  staleInvitationIds,
  type LinkedInAccountHealth,
} from "@/lib/linkedin-health";
import { resolveUsableLinkedInAccount } from "@/lib/linkedin-account-fallback";
import { type AutomationSafetyMode, isWorkspaceAutomationPaused } from "./automation-safety";
import {
  claimSystemTask,
  listCampaignEnrollmentPreviews,
  listCampaigns,
  listLeadAgentRefs,
  listLinkedInAccounts,
  listOwnerLinkedInAccountRows,
  listWorkspaceIdsSharingLinkedIn,
  logAutomationRun,
} from "./data";
import { cleanId, getDb, nowIso } from "./firebase";
import { hasActiveSubscription } from "./subscription";
import { STAGE_ACCEPTED, enrollmentProgressStage, leadStage } from "@/lib/outreach-stage";
import { isOwnLinkedInId } from "./linkedin-own/ids";
import { enrollmentsBeforeTakeover } from "./takeover-counts";
import type { LinkedInAccount, Workspace } from "./types";
import { listSentInvitations, withdrawSentInvitation } from "./linkedin";

// Must match PROFILE_VIEW_DAILY_LIMIT in linkedin.ts, which enforces it.
const PROFILE_VIEW_DAILY_LIMIT = 75;

// Same doc the profile-view budget writes (consumeProfileViewBudget): keyed by
// the LinkedIn account id and the UTC day.
function accountUsageRef(linkedInAccountId: string, day = new Date().toISOString().slice(0, 10)) {
  return getDb().collection("usageDays").doc(`account-${cleanId(linkedInAccountId)}-${day}`);
}

// The account a campaign sends from, as getLinkedInAccountForWorkspace resolves
// it: never a teammate's in place of one that was disconnected.
function sendingAccountId(connected: LinkedInAccount[], rows: LinkedInAccount[], linkedInAccountId?: string) {
  const sender = resolveUsableLinkedInAccount(rows.find((row) => row.id === linkedInAccountId), connected);
  return connected.find((account) => account.accountId === sender?.accountId)?.id;
}

export async function loadLinkedInHealth(workspace: Workspace, viewerId?: string): Promise<LinkedInAccountHealth[]> {
  // The enrollment and lead reads are the same full-workspace projections the
  // Overview page loads; this only runs when Settings shows the accounts tab.
  const [accounts, accountRows, campaigns, enrollments, leads] = await Promise.all([
    listLinkedInAccounts(workspace, viewerId),
    listOwnerLinkedInAccountRows(workspace, viewerId),
    listCampaigns(workspace.id),
    listCampaignEnrollmentPreviews(workspace.id).then((list) =>
      enrollmentsBeforeTakeover(workspace.id, list),
    ),
    listLeadAgentRefs(workspace.id),
  ]);
  const withdrawAfterDays = normalizeInviteWithdrawAfterDays(
    workspace.settings.inviteWithdrawAfterDays,
  );
  const nowMs = Date.now();
  const leadStatus = new Map(leads.map((lead) => [lead.id, lead.outreachStatus]));
  const campaignsById = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
  const invitesByAccount = new Map<string, Array<{ sentAt?: string; accepted: boolean }>>();
  for (const enrollment of enrollments) {
    if (!enrollment.connectionSentAt) continue;
    const campaign = campaignsById.get(enrollment.campaignId);
    // Under sender rotation the invite came from the enrollment's own sender.
    const accountId = campaign
      ? sendingAccountId(accounts, accountRows, enrollmentSenderId(campaign, enrollment))
      : undefined;
    if (!accountId) continue;
    // Either record can be the one that remembers the accept: the enrollment
    // collapses to "stopped" and the lead's status gets written back down.
    const stage = Math.max(
      enrollmentProgressStage(enrollment.status, enrollment.connectionSentAt),
      leadStage(leadStatus.get(enrollment.leadId)),
    );
    const list = invitesByAccount.get(accountId) ?? [];
    list.push({ sentAt: enrollment.connectionSentAt, accepted: stage >= STAGE_ACCEPTED });
    invitesByAccount.set(accountId, list);
  }

  return Promise.all(
    accounts.map(async (account) => {
      // 400 pending invites already clears PENDING_INVITES_DANGER (300) and
      // renders "400+"; capping own accounts at 4 pages avoids tying up the
      // paced Voyager queue for 25s whenever Settings opens.
      const maxPages = isOwnLinkedInId(account.accountId) ? 4 : 10;
      const [{ invitations, complete }, usage] = await Promise.all([
        listSentInvitations(account.accountId, maxPages),
        accountUsageRef(account.accountId).get(),
      ]);
      const sample = acceptanceSample(invitesByAccount.get(account.id) ?? [], nowMs);
      return {
        linkedInAccountId: account.id,
        pendingInvites: invitations.length,
        pendingComplete: complete,
        invitesSentInWindow: sample.sent,
        acceptedInWindow: sample.accepted,
        profileViewsToday: Number(usage.data()?.profileViews || 0),
        profileViewLimit: PROFILE_VIEW_DAILY_LIMIT,
        withdrawAfterDays,
      } satisfies LinkedInAccountHealth;
    }),
  );
}

// A run withdraws at most this many, every WITHDRAW_INTERVAL_MS, so the daily
// cap is spread across the day instead of landing in one burst, and a run never
// holds the tick for more than about half a minute.
const WITHDRAWALS_PER_RUN = 10;
const WITHDRAW_INTERVAL_MS = 2 * 60 * 60 * 1000;
// One refusal is about that invite. This many in a row are about the account or
// LinkedIn itself, and the rest would fail the same way.
const MAX_FAILED_WITHDRAWALS_IN_A_ROW = 3;

function humanPause() {
  return new Promise((resolve) => setTimeout(resolve, 2000 + Math.random() * 1500));
}

// The invites belong to the LinkedIn account, and every workspace that can reach
// it has a setting for them. The most careful one counts: never (0) wherever it
// is set, otherwise the longest wait.
async function sharedWithdrawAfterDays(workspace: Workspace, homeWorkspaceIds: string[]) {
  const ids = new Set<string>();
  for (const homeId of new Set(homeWorkspaceIds)) {
    const sharing = await listWorkspaceIdsSharingLinkedIn(homeId === workspace.id ? workspace : homeId);
    for (const id of sharing) ids.add(id);
  }
  const settings = await Promise.all(
    [...ids].map(async (id) => {
      const shared = id === workspace.id
        ? workspace
        : ((await getDb().collection("workspaces").doc(id).get()).data() as Workspace | undefined);
      return normalizeInviteWithdrawAfterDays(shared?.settings?.inviteWithdrawAfterDays);
    }),
  );
  return settings.includes(0) ? 0 : Math.max(...settings);
}

async function withdrawForAccount(workspace: Workspace, account: LinkedInAccount, homeWorkspaceIds: string[]) {
  if (!(await claimSystemTask(`invite-withdraw-${account.accountId}`, WITHDRAW_INTERVAL_MS))) {
    return 0;
  }
  const afterDays = await sharedWithdrawAfterDays(workspace, homeWorkspaceIds);
  if (!afterDays) return 0;
  const usageRef = accountUsageRef(account.accountId);
  const usage = (await usageRef.get()).data();
  const usedToday = Number(usage?.invitesWithdrawn || 0);
  const budget = Math.min(WITHDRAWALS_PER_RUN, MAX_DAILY_INVITE_WITHDRAWALS - usedToday);
  if (budget <= 0) return 0;

  // A partial list is fine here: anything it did return with an old enough
  // date is still safe to withdraw.
  const { invitations } = await listSentInvitations(account.accountId);
  // Some LinkedIn never takes back. They are the oldest, so without this they
  // came first in every run and nobody behind them got a turn.
  const refusedToday: string[] = usage?.withdrawalsRefused ?? [];
  const ids = staleInvitationIds(
    invitations.filter((invite) => !refusedToday.includes(invite.id)),
    { nowMs: Date.now(), afterDays, max: budget },
  );

  let withdrawn = 0;
  let failed = 0;
  let failedInARow = 0;
  let failure: string | undefined;
  for (const id of ids) {
    try {
      await withdrawSentInvitation(account.accountId, id);
      withdrawn += 1;
      await usageRef.set(
        { accountId: account.accountId, invitesWithdrawn: FieldValue.increment(1), updatedAt: nowIso() },
        { merge: true },
      );
      failedInARow = 0;
    } catch (error) {
      failure = error instanceof Error ? error.message : "unknown error";
      failed += 1;
      failedInARow += 1;
      await usageRef.set(
        { accountId: account.accountId, withdrawalsRefused: FieldValue.arrayUnion(id), updatedAt: nowIso() },
        { merge: true },
      );
      if (failedInARow === MAX_FAILED_WITHDRAWALS_IN_A_ROW) break;
    }
    await humanPause();
  }

  if (withdrawn || failure) {
    const weeks = Math.round(afterDays / 7);
    const done = `Withdrew ${withdrawn} invitation${withdrawn === 1 ? "" : "s"} pending over ${weeks} weeks on ${account.displayName}`;
    await logAutomationRun({
      workspaceId: workspace.id,
      kind: "campaign",
      status: failure ? "error" : "completed",
      message: !failure
        ? `${done}.`
        : failedInARow === MAX_FAILED_WITHDRAWALS_IN_A_ROW
          ? `${done}, then stopped: ${failure}`
          : `${done}. ${failed} could not be withdrawn: ${failure}`,
    }).catch((error) => console.error("[invite-withdraw] failed to log run:", error));
  }
  return withdrawn;
}

// On for every workspace at 28 days unless its owner set 0 in Settings, so the
// job walks connected accounts rather than querying for the setting: most
// workspaces never store it.
export async function runInviteWithdrawals(mode: AutomationSafetyMode) {
  if (mode.dryRun) return 0;
  const accounts = await getDb()
    .collection("linkedinAccounts")
    .where("status", "==", "connected")
    .get();
  const byWorkspace = new Map<string, LinkedInAccount[]>();
  for (const doc of accounts.docs) {
    const account = doc.data() as LinkedInAccount;
    byWorkspace.set(account.workspaceId, [...(byWorkspace.get(account.workspaceId) ?? []), account]);
  }

  // One LinkedIn account can be connected under several logins, each with a row.
  const homesOf = (accountId: string) =>
    [...byWorkspace.values()].flat().filter((row) => row.accountId === accountId).map((row) => row.workspaceId);

  let total = 0;
  for (const [workspaceId, workspaceAccounts] of byWorkspace) {
    if (isWorkspaceAutomationPaused(mode, workspaceId)) continue;
    const snap = await getDb().collection("workspaces").doc(workspaceId).get();
    if (!snap.exists) continue;
    const workspace = { ...(snap.data() as Workspace), id: snap.id };
    const afterDays = normalizeInviteWithdrawAfterDays(workspace.settings?.inviteWithdrawAfterDays);
    // Lapsed workspaces are skipped like every other automation: their
    // LinkedIn seats get purged, and nothing else acts on those accounts.
    if (!afterDays || !hasActiveSubscription(workspace)) continue;
    for (const account of workspaceAccounts) {
      try {
        total += await withdrawForAccount(workspace, account, homesOf(account.accountId));
      } catch (error) {
        console.error(`[invite-withdraw] ${workspaceId}/${account.id} failed:`, error);
      }
    }
  }
  return total;
}
