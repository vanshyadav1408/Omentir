import "server-only";

// Backfeed's daily run: loads one workspace's invites, learns which leads talk,
// trades the slots of waiting invites and keeps the record Backfeed Data shows.
// The arithmetic is in ./backfeed.ts.

import { randomUUID } from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import { resolveUsableLinkedInAccount } from "@/lib/linkedin-account-fallback";
import { enrollmentSenderId } from "@/lib/sender-rotation";
import { isWorkspaceAutomationPaused, type AutomationSafetyMode } from "./automation-safety";
import {
  BACKFEED_HISTORY_DAYS,
  BACKFEED_STATE_COLLECTION,
  backfeedHeldReason,
  backfeedInvites,
  backfeedKind,
  backfeedKindResults,
  backfeedPath,
  buildBackfeedModel,
  compareBackfeedArms,
  crowdedInvites,
  inviteAccepted,
  latestSlot,
  planBackfeedMoves,
  type BackfeedArms,
  type BackfeedHistoryRow,
  type BackfeedInvite,
  type BackfeedLeftOut,
  type BackfeedMode,
  type BackfeedModel,
  type BackfeedMove,
  type BackfeedReason,
  type BackfeedResult,
  type BackfeedState,
  type BackfeedWaiting,
} from "./backfeed";
import { reserveBackfeedReads } from "./backfeed-budget";
import { loadMessageResults } from "./backfeed-messages";
import {
  loadResults,
  rowsOfDeleted,
  saveResults,
  savedInvite,
  type OfCampaign,
  type SavedInvite,
  type SavedRows,
  type SavedSend,
} from "./backfeed-results";
import { getExclusionKeys } from "./blacklist";
import {
  claimSystemTask,
  getDailyQuotaUsage,
  getInviteCooldown,
  listAgents,
  listBackfeedWorkspaces,
  listLinkedInAccounts,
  listOwnerLinkedInAccountRows,
  logAutomationRun,
  restoreBackfeedSlots,
  swapBackfeedSlots,
} from "./data";
import { getDb, nowIso } from "./firebase";
import { sendWindowTimeZoneForLead } from "./lead-time-zone";
import { outreachCampaignKey } from "./outreach-events";
import { localDayAndHour } from "./scheduling";
import { isWithinSendWindow, queuedSendKind } from "./send-schedule";
import { hasActiveSubscription } from "./subscription";
import type { Campaign, CampaignEnrollment, Conversation, Lead, SendWindow, Workspace } from "./types";

const DAY_MS = 86_400_000;
// How often the tick looks for a workspace whose day has turned.
const BACKFEED_CHECK_INTERVAL_MS = 10 * 60_000;
// One prompt retry, then avoid scanning the whole queue every ten minutes
// during a sustained write failure.
const RESTORE_RETRY_MS = 6 * 60 * 60_000;
const MAX_ENROLLMENTS = 50_000;

const CAMPAIGN_FIELDS = ["workspaceId", "name", "status", "steps", "groupId", "sendWindow", "linkedInAccountId"];
const ENROLLMENT_FIELDS = [
  "leadId", "campaignId", "linkedInAccountId", "status", "currentStepIndex", "nextActionAt",
  "pausedDeferredAt", "inviteCooldownParkedAt", "lastError", "pendingAction", "connectionSentAt",
  "createdAt", "updatedAt", "backfeed", "backfeedFirstSlot",
] as const;
const LEAD_FIELDS = [
  "workspaceId", "outreachStatus", "signalType", "signalSource", "signalObservedAt", "leadReason", "location",
  "groupIds", "sourceAgentId", "name", "linkedInUrl", "company",
];
const CONVERSATION_FIELDS = [
  "workspaceId", "leadId", "messages", "replyIntent", "replyIntentConfidence", "replyIntentAt", "meetingBookedAt",
  "interestedAt", "refusedAt",
];

type EnrollmentRow = Pick<CampaignEnrollment, (typeof ENROLLMENT_FIELDS)[number]> & { id: string };
type CampaignRow = Pick<Campaign, "name" | "status" | "steps" | "groupId" | "sendWindow" | "linkedInAccountId">;
type LeadRow = Pick<
  Lead,
  | "outreachStatus" | "signalType" | "signalSource" | "signalObservedAt" | "leadReason" | "location"
  | "groupIds" | "sourceAgentId" | "name" | "linkedInUrl" | "company"
>;

export type BackfeedRun = {
  // The invites again, as they are saved for the day their agent is deleted.
  own: OfCampaign<SavedInvite>[];
  // What is left of invites whose agent was deleted.
  deleted: BackfeedResult[];
  mode: BackfeedMode;
  reason: BackfeedReason;
  skipped?: string;
  invites: BackfeedInvite[];
  leftOut: BackfeedLeftOut;
  model: BackfeedModel;
  arms: BackfeedArms | null;
  waiting: BackfeedWaiting[];
  // Why rows must keep their slot, with a count each.
  held: Map<string, number>;
  nearPerSender: number;
  // The trades planned, and how many of them were written.
  moves: BackfeedMove[];
  moved: number;
  reads: number;
};

// Documents by id, a few fields each. One of another workspace is never
// returned, whatever a row points at.
async function loadWorkspaceDocs<T>(workspaceId: string, collection: string, ids: string[], fields: string[]) {
  const db = getDb();
  const docs = new Map<string, T>();
  const unique = [...new Set(ids)];
  for (let index = 0; index < unique.length; index += 300) {
    const refs = unique.slice(index, index + 300).map((id) => db.collection(collection).doc(id));
    const snaps = await db.getAll(...refs, { fieldMask: fields });
    for (const snap of snaps) {
      const data = snap.data() as (T & { workspaceId?: string }) | undefined;
      if (data && data.workspaceId === workspaceId) docs.set(snap.id, data);
    }
  }
  return { docs, reads: unique.length };
}

function skipReason(workspace: Workspace, state: Partial<BackfeedState>, day: string) {
  if (workspace.settings?.backfeedEnabled !== true) return "Backfeed is off.";
  if (workspace.settings.outreachPaused) return "Outreach is paused.";
  if (!hasActiveSubscription(workspace)) return "The subscription is inactive.";
  if (state.mode === "off" && state.restoreLeft) return "Some invites still need to be put back.";
  if (state.lastRunDay === day) return "Today's run was already claimed.";
}

// One workspace, one day. state is what the record held before this run. With
// write false nothing is changed: that is the preview
// (scripts/backfeed-preview.ts).
export async function runBackfeedForWorkspace(
  workspace: Workspace,
  options: {
    nowMs: number;
    state?: Partial<BackfeedState>;
    saved?: SavedRows<SavedInvite>;
  } & ({ write: false } | { write: true; runId: string }),
): Promise<BackfeedRun> {
  const db = getDb();
  const workspaceId = workspace.id;
  const { nowMs } = options;
  const state = options.state ?? {};
  const { day } = localDayAndHour(workspace.timezone, nowMs);
  const skipped =
    skipReason(workspace, state, day) ?? (state.mode === "paused" ? "Backfeed stopped moving invites here." : undefined);
  let reads = 0;

  const getDocs = async <T>(collection: string, ids: string[], fields: string[]) => {
    const loaded = await loadWorkspaceDocs<T>(workspaceId, collection, ids, fields);
    reads += loaded.reads;
    return loaded.docs;
  };

  // At most one enrollment, one lead and one thread per row. Allow a little
  // growth between the count and the read, never rank a truncated queue.
  const enrollmentQuery = db.collection("campaignEnrollments").where("workspaceId", "==", workspaceId);
  const count = (await enrollmentQuery.limit(MAX_ENROLLMENTS + 1).count().get()).data().count;
  const tooLarge = "Backfeed skipped ranking because this workspace has over 50,000 enrollments.";
  if (count > MAX_ENROLLMENTS) throw new Error(tooLarge);
  const limit = Math.min(MAX_ENROLLMENTS, count + 100);
  if (!(await reserveBackfeedReads("ranking", 3 * (limit + 1), !options.write))) {
    throw new Error("Backfeed reached its daily ranking read limit. It will try again tomorrow.");
  }

  // A failed read of the block list throws, so a run that cannot tell who is
  // blocked moves nobody.
  const [campaignSnap, enrollmentSnap, accountRows, connected, agentList, exclusions] = await Promise.all([
    db.collection("campaigns").where("workspaceId", "==", workspaceId).select(...CAMPAIGN_FIELDS).get(),
    enrollmentQuery.select(...ENROLLMENT_FIELDS).limit(limit + 1).get(),
    listOwnerLinkedInAccountRows(workspace),
    listLinkedInAccounts(workspace),
    listAgents(workspaceId),
    getExclusionKeys(workspaceId),
  ]);
  if (enrollmentSnap.size > limit) {
    throw new Error(limit === MAX_ENROLLMENTS ? tooLarge : "The queue grew during the run. Backfeed skipped ranking today.");
  }
  reads += campaignSnap.size + enrollmentSnap.size + accountRows.length + agentList.length;
  const campaigns = new Map(campaignSnap.docs.map((doc) => [doc.id, doc.data() as CampaignRow]));
  const enrollments = enrollmentSnap.docs.map((doc) => ({ ...(doc.data() as EnrollmentRow), id: doc.id }));
  const agents = new Map(agentList.map((agent) => [agent.id, agent]));

  // The account the tick would send from (getLinkedInAccountForWorkspace with
  // its fallback): a stored id that is no longer connected falls back to the
  // same person's connected row, so one LinkedIn line is one sender here too.
  const accountsById = new Map(accountRows.map((account) => [account.id, account]));
  const resolved = new Map<string, { id: string; usable: boolean }>();
  const storedSender = (row: EnrollmentRow) => {
    const campaign = campaigns.get(row.campaignId);
    return (campaign && enrollmentSenderId(campaign, row)) || "";
  };
  const resolveSender = (stored: string) => {
    let sender = resolved.get(stored);
    if (!sender) {
      const requested = stored ? accountsById.get(stored) ?? null : null;
      const account =
        requested?.status === "connected" ? requested : resolveUsableLinkedInAccount(requested, connected);
      sender = account ? { id: account.id, usable: true } : { id: `none:${stored || "default"}`, usable: false };
      resolved.set(stored, sender);
    }
    return sender;
  };
  const senderOf = (row: EnrollmentRow) => resolveSender(storedSender(row));
  // An invite sent from an account whose record is gone was not sent by the
  // account the tick falls back to today, so it is not that account's history.
  const historySender = (stored: string) =>
    stored && !accountsById.has(stored) ? { id: `none:${stored}`, usable: false } : resolveSender(stored);

  // Only the invites backfeedInvites will count, so no lead or thread is read
  // for an older one.
  const sent = enrollments.filter(
    (row) => Date.parse(row.connectionSentAt || "") >= nowMs - BACKFEED_HISTORY_DAYS * DAY_MS,
  );
  const queued = enrollments.filter((row) => {
    const campaign = campaigns.get(row.campaignId);
    return row.status === "queued" && campaign && queuedSendKind(row, campaign) === "invite";
  });
  const leads = await getDocs<LeadRow>("leads", [...sent, ...queued].map((row) => row.leadId), LEAD_FIELDS);
  // Every accepted invite's thread: the status fields can forget a reply.
  const threads = await getDocs<Conversation>(
    "conversations",
    sent
      .filter((row) => inviteAccepted(row, leads.get(row.leadId)?.outreachStatus))
      .map((row) => `${workspaceId}-${row.leadId}`),
    CONVERSATION_FIELDS,
  );
  const history: BackfeedHistoryRow[] = sent.map((row) => {
    const sender = historySender(storedSender(row));
    return { ...row, senderId: sender.id, senderConnected: sender.usable };
  });
  const { invites, leftOut } = backfeedInvites({
    rows: history,
    leads,
    threads: new Map([...threads.values()].map((thread) => [thread.leadId, thread])),
    nowMs,
  });

  const sentById = new Map(sent.map((row) => [row.id, row]));
  const own = invites.map((invite) => {
    const row = sentById.get(invite.id)!;
    return { campaignKey: outreachCampaignKey(workspaceId, row.campaignId), row: savedInvite(invite, storedSender(row)) };
  });
  const deleted = rowsOfDeleted(options.saved ?? new Map<string, SavedInvite[]>(), own).map(({ sender, kind, country, ...result }): BackfeedResult => ({
    ...result, path: [historySender(sender).id, kind, ...(country ? [country] : [])],
  }));

  const model = buildBackfeedModel([...invites, ...deleted]);
  const arms = state.actingSince ? compareBackfeedArms(invites, Date.parse(state.actingSince), nowMs) : null;

  // The breaker parks an account's invites as they come due, so none of its
  // rows may be moved ahead while it is on.
  const usableSenders = [...new Set(queued.map(senderOf).filter((sender) => sender.usable).map((sender) => sender.id))];
  const coolingDown = new Set<string>();
  const sentToday = new Map<string, number>();
  await Promise.all(
    usableSenders.map(async (id) => {
      const [cooldown, usage] = await Promise.all([
        getInviteCooldown(workspaceId, id),
        getDailyQuotaUsage(workspaceId, workspace.timezone, id),
      ]);
      if (cooldown) coolingDown.add(id);
      sentToday.set(id, usage[day]?.invites ?? 0);
    }),
  );
  reads += 3 * usableSenders.length;

  // The tick stops a lead's second invite once the first has gone out, so a
  // lead with two waiting invites keeps both where they are: moving one ahead
  // could spend a slot on an invite that is then never sent.
  const invitesPerLead = new Map<string, number>();
  for (const row of queued) invitesPerLead.set(row.leadId, (invitesPerLead.get(row.leadId) ?? 0) + 1);

  const waiting: BackfeedWaiting[] = [];
  const rowsById = new Map<string, EnrollmentRow>();
  const held = new Map<string, number>();
  for (const row of queued) {
    const slotAt = Date.parse(row.nextActionAt);
    // A time that cannot be read is no slot, and nothing could trade with it.
    if (!Number.isFinite(slotAt)) continue;
    const campaign = campaigns.get(row.campaignId)!;
    const lead = leads.get(row.leadId);
    const sender = senderOf(row);
    const reason =
      backfeedHeldReason({
        enrollment: row,
        campaign,
        lead,
        agents,
        exclusions,
        senderUsable: sender.usable,
        senderCoolingDown: coolingDown.has(sender.id),
        nowMs,
      }) || (invitesPerLead.get(row.leadId)! > 1 ? "lead has another invite waiting" : "");
    if (reason) held.set(reason, (held.get(reason) ?? 0) + 1);
    // A row Backfeed ever moved counts its limit from the slot it first held,
    // whatever has re-planned it since.
    const firstSlotAt = Date.parse(row.backfeedFirstSlot ?? "");
    const startedAt = Number.isFinite(firstSlotAt) ? firstSlotAt : slotAt;
    const signalAt = lead && backfeedKind(lead, nowMs).signalAt;
    rowsById.set(row.id, row);
    waiting.push({
      id: row.id,
      senderId: sender.id,
      slotAt,
      path: lead ? backfeedPath(sender.id, lead, nowMs) : [sender.id, "search"],
      ...(signalAt ? { signalAt } : {}),
      movable: !reason,
      latestAt: latestSlot(startedAt, Date.parse(row.createdAt)),
    });
  }
  const dailyLimit = Number(workspace.settings?.dailyInviteLimit) || 10;
  const crowded = crowdedInvites({
    waiting,
    nowMs,
    dayOf: (ms) => localDayAndHour(workspace.timezone, ms).day,
    dailyLimit,
    sentToday,
  });
  if (crowded.size) held.set("more planned that day than the limit", crowded.size);

  // Two days of the daily invite cap, per sender: the invites that go out
  // before tomorrow's run, plus a day of margin.
  const nearPerSender = 2 * dailyLimit;
  const moves =
    skipped || arms?.worse
      ? []
      : planBackfeedMoves({
          waiting: waiting.filter((row) => !crowded.has(row.id)),
          model,
          nowMs,
          nearPerSender,
          canTake: (row, slotAt) => {
            const source = rowsById.get(row.id)!;
            const zone = sendWindowTimeZoneForLead(leads.get(source.leadId)?.location, workspace.timezone);
            return isWithinSendWindow(campaigns.get(source.campaignId)!.sendWindow || "always", zone, slotAt);
          },
        });

  let moved = 0;
  if (options.write) {
    for (const move of moves) {
      // A trade that fails wrote nothing and uses no row another trade uses,
      // so the rest still go ahead and the run still records what it moved.
      try {
        const done = await swapBackfeedSlots({
          workspaceId,
          runId: options.runId,
          sender: move.rows[0].senderId,
          rows: move.rows.map(({ id }) => {
            const { campaignId, nextActionAt, currentStepIndex } = rowsById.get(id)!;
            return { id, campaignId, slot: nextActionAt, stepIndex: currentStepIndex };
          }),
        });
        if (done) moved += 1;
      } catch (error) {
        console.error(`[backfeed] trade failed in ${workspaceId}:`, error);
      }
    }
  }

  const { mode, reason }: Pick<BackfeedState, "mode" | "reason"> = skipped
    ? { mode: state.mode ?? "off", reason: state.reason ?? "switched_off" }
    : arms?.worse
      ? { mode: "paused", reason: `worse_${arms.worse}` }
      : moves.length || state.actingSince
        ? { mode: "acting", reason: "ranking" }
        : { mode: "watching", reason: "nothing_to_move" };
  return {
    mode,
    reason,
    skipped,
    invites,
    own,
    deleted,
    leftOut,
    model,
    arms,
    waiting,
    held,
    nearPerSender,
    moves,
    moved,
    reads,
  };
}

const stateRef = (workspaceId: string) => getDb().collection(BACKFEED_STATE_COLLECTION).doc(workspaceId);

// One run per workspace per local day, across every server process. Returns
// what was stored before, or null when today's run is already taken.
async function claimBackfeedDay(workspaceId: string, day: string, runId: string) {
  const ref = stateRef(workspaceId);
  return getDb().runTransaction(async (transaction) => {
    const state = ((await transaction.get(ref)).data() ?? {}) as Partial<BackfeedState>;
    if (state.lastRunDay === day) return null;
    // The switch may have gone off since this phase listed the workspace.
    const workspace = (await transaction.get(getDb().collection("workspaces").doc(workspaceId))).data() as Workspace | undefined;
    if (!workspace || skipReason(workspace, state, day)) return null;
    // Not "off" from here on: a run that dies after trading slots leaves a
    // record the tick knows it may have to undo.
    const mode = !state.mode || state.mode === "off" ? "watching" : state.mode;
    transaction.set(ref, { workspaceId, mode, runId, lastRunDay: day, updatedAt: nowIso() }, { merge: true });
    return state;
  });
}

// An undo or a new day's claim can replace this run while it loads history.
// Neither its result nor a late error is allowed to overwrite the newer run.
async function finishRun(workspaceId: string, runId: string, result: FirebaseFirestore.DocumentData, done = true) {
  const ref = stateRef(workspaceId);
  return getDb().runTransaction(async (transaction) => {
    const current = (await transaction.get(ref)).data();
    if (current?.runId !== runId) return false;
    if (current.mode !== "off") {
      const workspace = (await transaction.get(getDb().collection("workspaces").doc(workspaceId))).data();
      if (workspace?.settings?.backfeedEnabled !== true) return false;
    }
    transaction.set(ref, { ...result, ...(done ? { runId: FieldValue.delete() } : {}), updatedAt: nowIso() }, { merge: true });
    return true;
  });
}

function logBackfeed(workspaceId: string, status: "completed" | "error", message: string) {
  return logAutomationRun({ workspaceId, kind: "campaign", status, message }).catch((error) =>
    console.error("[backfeed] failed to log run:", error),
  );
}

// The send-window test for an undo (see planBackfeedRestore): whether a lead
// may be sent at a time, from its campaign's window and its own time zone.
// Nothing is read for campaigns that send at any hour.
async function restoreWindowCheck(
  workspaceId: string,
  rows: Array<{ id: string; campaignId: string; leadId: string }>,
) {
  const campaigns = await loadWorkspaceDocs<{ sendWindow?: SendWindow }>(
    workspaceId,
    "campaigns",
    rows.map((row) => row.campaignId),
    ["workspaceId", "sendWindow"],
  );
  const windowOf = (row: { campaignId: string }) => campaigns.docs.get(row.campaignId)?.sendWindow || "always";
  const windowed = rows.filter((row) => windowOf(row) !== "always");
  if (!windowed.length) return () => true;
  const [workspace, leads] = await Promise.all([
    getDb().collection("workspaces").doc(workspaceId).get(),
    loadWorkspaceDocs<Pick<Lead, "location">>(
      workspaceId,
      "leads",
      windowed.map((row) => row.leadId),
      ["workspaceId", "location"],
    ),
  ]);
  const timezone = workspace.get("timezone") as string | undefined;
  const byId = new Map(windowed.map((row) => [row.id, row]));
  return (id: string, slot: string) => {
    const row = byId.get(id);
    if (!row) return true;
    const zone = sendWindowTimeZoneForLead(leads.docs.get(row.leadId)?.location, timezone);
    return isWithinSendWindow(windowOf(row), zone, Date.parse(slot));
  };
}

const restoreSlots = (workspaceId: string) =>
  restoreBackfeedSlots(workspaceId, (rows) => restoreWindowCheck(workspaceId, rows));

// Backfeed was switched off: every waiting invite it moved goes back, and the
// comparison starts over if it is switched on again. A workspace
// Backfeed never ran in has no record and nothing to put back. Returns how
// many invites changed time.
export async function undoBackfeed(workspaceId: string) {
  const ref = stateRef(workspaceId);
  const runId = randomUUID();
  // Revoke the daily claim before reading the queue. Keep the retry pending
  // until the restore commits, including if the server stops mid-undo.
  const claimed = await getDb().runTransaction(async (transaction) => {
    const state = (await transaction.get(ref)).data() as Partial<BackfeedState> | undefined;
    if (!state || (state.mode === "off" && !state.restoreLeft)) return false;
    const workspace = (await transaction.get(getDb().collection("workspaces").doc(workspaceId))).data();
    if (workspace?.settings?.backfeedEnabled === true && state.mode !== "off") return false;
    const retryDelay = state.restoreRetryAt ? RESTORE_RETRY_MS : BACKFEED_CHECK_INTERVAL_MS;
    transaction.set(ref, {
      runId,
      mode: "off",
      reason: "switched_off",
      restoreLeft: state.restoreLeft || 1,
      restoreRetryAt: new Date(Date.now() + retryDelay).toISOString(),
      movedLastRun: 0,
      arms: null,
      actingSince: FieldValue.delete(),
      messageTrials: FieldValue.delete(),
      messageHours: FieldValue.delete(),
      messageError: FieldValue.delete(),
      kinds: FieldValue.delete(),
      lastRunDay: FieldValue.delete(),
      lastError: FieldValue.delete(),
      updatedAt: nowIso(),
    }, { merge: true });
    return true;
  });
  if (!claimed) return 0;
  const { moved, left } = await restoreSlots(workspaceId);
  if (!(await finishRun(workspaceId, runId, {
    restoreLeft: left,
    ...(left ? {} : { restoreRetryAt: FieldValue.delete() }),
  }))) return 0;
  if (moved) {
    await logBackfeed(workspaceId, "completed", `Backfeed put ${moved} invite${moved === 1 ? "" : "s"} back.`);
  }
  return moved;
}

// Saved on its own and before the ranking, so a day on which the ranking fails
// is not lost for the messages too. When this fails, yesterday's shares stay.
async function learnMessages(workspaceId: string, runId: string, nowMs: number, saved: SavedRows<SavedSend>) {
  const { own, result } = await loadMessageResults(workspaceId, nowMs, saved).then(
    ({ trials, hours, own }) => ({
      own, result: { messageTrials: trials, messageHours: hours, messageError: FieldValue.delete() },
    }),
    (error) => {
      console.warn(`[backfeed] Message history unavailable in ${workspaceId}:`, error);
      return { own: [], result: { messageError: (error instanceof Error ? error.message : String(error)).slice(0, 300) } };
    },
  );
  if (await finishRun(workspaceId, runId, result, false)) await saveResults(workspaceId, "sends", own);
}

async function runBackfeedDay(workspace: Workspace, state: Partial<BackfeedState>, runId: string, nowMs: number) {
  const saved = await loadResults(workspace.id, nowMs);
  await learnMessages(workspace.id, runId, nowMs, saved.sends);
  // Once paused, invites are not moved again until the owner switches Backfeed
  // off and on. All that is left to do for them is finish putting them back.
  if (state.mode === "paused") {
    const { left } = state.restoreLeft ? await restoreSlots(workspace.id) : { left: 0 };
    await finishRun(workspace.id, runId, { restoreLeft: left, lastRunAt: nowIso(), lastError: FieldValue.delete() });
    return 0;
  }

  const run = await runBackfeedForWorkspace(workspace, { nowMs, write: true, runId, state, saved: saved.invites });
  const learned = [...run.invites, ...run.deleted];
  // A put-back that fails must not lose the stop: the record still says
  // paused, with rows left, and tomorrow's run finishes the put-back.
  const restored =
    run.mode === "paused"
      ? await restoreSlots(workspace.id).catch((error) => {
          console.error(`[backfeed] could not put invites back in ${workspace.id}:`, error);
          return { moved: 0, left: 1 };
        })
      : null;
  const now = nowIso();
  const finished = await finishRun(workspace.id, runId, {
    workspaceId: workspace.id,
    mode: run.mode,
    reason: run.reason,
    lastRunAt: now,
    lastError: FieldValue.delete(),
    ...(run.moved && !state.actingSince ? { actingSince: now } : {}),
    restoreLeft: restored?.left ?? 0,
    counted: learned.length,
    accepted: learned.filter((invite) => invite.accepted).length,
    kinds: backfeedKindResults(learned),
    waiting: run.waiting.length,
    movedLastRun: run.moved,
    movedTotal: (state.movedTotal ?? 0) + run.moved,
    // Once the comparison ends (compareBackfeedArms) its last result stays.
    arms: run.arms ?? state.arms ?? null,
  });
  if (!finished) return 0;
  await saveResults(workspace.id, "invites", run.own);
  if (restored) {
    await logBackfeed(
      workspace.id,
      "completed",
      `Backfeed stopped moving invites: the ones it ranks did worse than the ones it leaves alone. ${restored.moved} invite${restored.moved === 1 ? "" : "s"} put back. Switch Backfeed off and on in Settings to start it again.`,
    );
  }
  if (run.moved) {
    await logBackfeed(
      workspace.id,
      "completed",
      `Backfeed moved ${run.moved} invite${run.moved === 1 ? "" : "s"} ahead.`,
    );
  }
  return run.moved;
}

// The tick's Backfeed phase. Workspaces with the Settings switch on get one
// run per local day. Workspaces that had it on and no longer do get their
// moved invites put back, whichever way the switch was flipped.
export async function runBackfeed(mode: AutomationSafetyMode) {
  // Before the claims, so a dry run does not use up anyone's day.
  if (mode.disabled || mode.dryRun) return 0;
  if (!(await claimSystemTask("backfeed", BACKFEED_CHECK_INTERVAL_MS))) return 0;

  const [workspaces, stateSnap] = await Promise.all([
    listBackfeedWorkspaces(),
    getDb().collection(BACKFEED_STATE_COLLECTION).get(),
  ]);
  const enabled = new Set(workspaces.map((workspace) => workspace.id));
  const states = new Map(
    stateSnap.docs.map((doc) => [doc.id, doc.data() as Partial<BackfeedState>]),
  );
  let moved = 0;

  for (const doc of stateSnap.docs) {
    const state = doc.data() as Partial<BackfeedState>;
    if (state.mode === "off" ? !state.restoreLeft : enabled.has(doc.id)) continue;
    if (state.restoreRetryAt && Date.parse(state.restoreRetryAt) > Date.now()) continue;
    if (isWorkspaceAutomationPaused(mode, doc.id)) continue;
    try {
      await undoBackfeed(doc.id);
    } catch (error) {
      console.error(`[backfeed] undo failed for ${doc.id}:`, error);
    }
  }

  for (const workspace of workspaces) {
    if (isWorkspaceAutomationPaused(mode, workspace.id)) continue;
    const nowMs = Date.now();
    const day = localDayAndHour(workspace.timezone, nowMs).day;
    if (skipReason(workspace, states.get(workspace.id) ?? {}, day)) continue;
    const runId = randomUUID();
    let claimed = false;
    try {
      const state = await claimBackfeedDay(workspace.id, day, runId);
      if (!state) continue;
      claimed = true;
      moved += await runBackfeedDay(workspace, state, runId, nowMs);
    } catch (error) {
      // The day stays claimed: a workspace that fails does not get its whole
      // history read again every ten minutes.
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[backfeed] run failed for ${workspace.id}:`, error);
      const failure = { workspaceId: workspace.id, lastError: message.slice(0, 300), updatedAt: nowIso() };
      if (claimed) {
        if (!(await finishRun(workspace.id, runId, failure).catch(() => false))) continue;
      } else {
        await stateRef(workspace.id).set(failure, { merge: true }).catch(() => undefined);
      }
      await logBackfeed(workspace.id, "error", `Backfeed run failed: ${message.slice(0, 200)}`);
    }
  }
  return moved;
}
