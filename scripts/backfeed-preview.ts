// bun --conditions=react-server scripts/backfeed-preview.ts --workspace=ID
// Read-only. Runs Backfeed's daily run for one workspace with writing off and
// prints what it learned about each group of leads, and which waiting invites
// it would move today.
import {
  BACKFEED_HISTORY_DAYS,
  BACKFEED_STATE_COLLECTION,
  backfeedArm,
  backfeedChance,
  type BackfeedReason,
  type BackfeedState,
} from "../src/lib/server/backfeed";
import { loadResults } from "../src/lib/server/backfeed-results";
import { runBackfeedForWorkspace } from "../src/lib/server/backfeed-run";
import { getAutomationSafetyMode, isWorkspaceAutomationPaused } from "../src/lib/server/automation-safety";
import { getDb } from "../src/lib/server/firebase";
import type { Workspace } from "../src/lib/server/types";

const DAY_MS = 86_400_000;
// Smaller groups are counted but not printed.
const MIN_SHOWN = 10;
const REASONS: Record<BackfeedReason, string> = {
  switched_off: "switched off",
  nothing_to_move: "no waiting lead is clearly better than the ones that go next",
  ranking: "better leads go first",
  worse_accepted: "the leads it ranked accepted less than the ones it left alone",
  worse_interested: "the leads it ranked gave fewer interested replies",
  worse_negative: "the leads it ranked gave more negative replies",
};

const percent = (value: number | null) => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);
const pad = (value: string | number, width: number) => String(value).padEnd(width);

async function preview() {
  const workspaceId = process.argv.find((a) => a.startsWith("--workspace="))?.slice("--workspace=".length);
  if (!workspaceId) throw new Error("Pass --workspace=ID.");
  const safety = getAutomationSafetyMode();
  if (safety.disabled || safety.dryRun || isWorkspaceAutomationPaused(safety, workspaceId)) {
    console.log("No trades today. Live automation is disabled for this workspace.");
    return;
  }
  // Read as stored, the way the tick lists Backfeed workspaces. findWorkspace
  // would fill in missing settings and save them.
  const stored = await getDb().collection("workspaces").doc(workspaceId).get();
  if (!stored.exists) throw new Error("No such workspace.");
  const workspace = { ...(stored.data() as Workspace), id: stored.id };
  const state = (await getDb().collection(BACKFEED_STATE_COLLECTION).doc(workspaceId).get()).data() as
    | Partial<BackfeedState>
    | undefined;
  const nowMs = Date.now();
  const saved = await loadResults(workspaceId, nowMs, true);
  const run = await runBackfeedForWorkspace(workspace, { nowMs, write: false, state, saved: saved.invites });
  const { invites, deleted, leftOut, model, waiting } = run;

  const label = ([sender, kind, country]: string[]) => `…${sender.slice(-5)} / ${kind} / ${country ?? "no country"}`;
  const total = (field: "accepted" | "replied" | "interested" | "negative" | "meeting") =>
    invites.filter((invite) => invite[field]).length;

  console.log(`\nBACKFEED PREVIEW  workspace …${workspaceId.slice(-5)}  (read-only)`);
  const { backfeedEnabled } = workspace.settings ?? {};
  console.log(
    `Switch: ${backfeedEnabled === undefined ? "on by default, stored when the workspace is next opened" : backfeedEnabled ? "on" : "off"}. ` +
      `Stored state: ${state?.mode ?? "none"}.`,
  );
  if (run.skipped) console.log(`No new trades today. ${run.skipped}`);
  else console.log(`Today it would be ${run.mode}: ${REASONS[run.reason]}.`);
  console.log(`\nInvites it learns from (sent in the last ${BACKFEED_HISTORY_DAYS} days): ${invites.length}, and ${deleted.length} of deleted agents.`);
  console.log(`Left out: ${leftOut.duplicate} second invites to the same person, ${leftOut.missingLead} whose lead was deleted.`);
  console.log(
    `Accepted ${total("accepted")} (${percent(invites.length ? total("accepted") / invites.length : null)}), ` +
      `replied ${total("replied")}, interested ${total("interested")}, negative ${total("negative")}, meetings ${total("meeting")}.`,
  );

  // Every group it has invited or could invite next.
  const paths = new Map([...invites, ...waiting].map((row) => [label(row.path), row.path]));
  const rows = [...paths]
    .map(([name, path]) => ({
      name,
      chance: backfeedChance(model, path),
      sent: invites.filter((invite) => label(invite.path) === name),
      waiting: waiting.filter((row) => label(row.path) === name).length,
    }))
    .filter((row) => row.sent.length >= MIN_SHOWN || row.waiting >= MIN_SHOWN);
  console.log("\nBY SENDER, KIND OF LEAD AND COUNTRY");
  console.log(
    `${pad("group", 40)}${pad("invites", 9)}${pad("accepted", 10)}${pad("talked", 8)}${pad("chance of a conversation", 26)}waiting`,
  );
  for (const row of rows.sort((a, b) => b.chance.mean - a.chance.mean)) {
    const accepted = row.sent.filter((invite) => invite.accepted).length;
    const talked = row.sent.filter((invite) => invite.accepted && invite.replied && !invite.negative).length;
    console.log(
      `${pad(row.name, 40)}${pad(row.sent.length, 9)}${pad(accepted, 10)}${pad(talked, 8)}` +
        `${pad(`${percent(row.chance.mean)} +/- ${percent(Math.sqrt(row.chance.variance))}`, 26)}${row.waiting}`,
    );
  }

  if (run.arms) {
    const side = (name: string, counts: NonNullable<typeof run.arms>["treated"]) =>
      `  ${pad(name, 22)}${counts.invites} invites, ${percent(counts.invites ? counts.accepted / counts.invites : null)} accepted, ` +
      `${counts.interested} interested, ${counts.negative} negative`;
    console.log(`\nSINCE IT BEGAN TRADING SLOTS (${state?.actingSince?.slice(0, 10)})`);
    console.log(side("leads it ranks", run.arms.treated));
    console.log(side("leads it leaves alone", run.arms.control));
    console.log(`  Chance the ranked leads accept more: ${run.arms.sure === null ? "too early to say" : percent(run.arms.sure)}.`);
  }

  const treated = waiting.filter((row) => backfeedArm(row.id) === "treated").length;
  const slots = waiting.map((row) => row.slotAt).sort((a, b) => a - b);
  const day = (ms: number | undefined) => (ms === undefined ? "n/a" : new Date(ms).toISOString().slice(0, 10));
  console.log(`\nWAITING INVITES: ${waiting.length} (${treated} Backfeed may rank, ${waiting.length - treated} kept on today's order).`);
  console.log(
    `Planned from ${day(slots[0])} to ${day(slots[slots.length - 1])}. Overdue: ${slots.filter((slot) => slot <= nowMs).length}. ` +
      `Up for trade per sender: the next ${run.nearPerSender}.`,
  );
  for (const [reason, count] of [...run.held].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${count} keep their slot: ${reason}`);
  }

  console.log(`\nLeads Backfeed would move ahead today: ${run.moves.length}.`);
  const groups = new Map<string, { count: number; ahead: number[]; behind: number[]; least: number }>();
  for (const { rows: [lead, ...back], confidence } of run.moves) {
    const key = `${label(lead.path)}  ahead of  ${label(back[0].path)}`;
    const group = groups.get(key) ?? { count: 0, ahead: [], behind: [], least: 1 };
    group.count += 1;
    group.least = Math.min(group.least, confidence);
    group.ahead.push((lead.slotAt - back[0].slotAt) / DAY_MS);
    back.forEach((row, index) => group.behind.push(((back[index + 1] ?? lead).slotAt - row.slotAt) / DAY_MS));
    groups.set(key, group);
  }
  const middle = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(0);
  for (const [key, { count, ahead, behind, least }] of groups) {
    console.log(
      `  ${count}x ${key}: ${middle(ahead)} days sooner, at least ${percent(least)} sure. ` +
        `${behind.length} others wait ${middle(behind)} days longer (most ${Math.max(...behind).toFixed(0)}).`,
    );
  }
  console.log(`\nDocuments read: about ${run.reads}. Nothing was written.`);
}

if (import.meta.main) {
  await preview().then(
    () => process.exit(0),
    (error) => {
      console.error(error);
      process.exit(1);
    },
  );
}
