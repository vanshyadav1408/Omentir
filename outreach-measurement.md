# Backfeed Data

Backfeed is on by default. It can reorder waiting invites, guide new AI drafts and adjust follow-up times. A workspace can switch it off in Settings. Backfeed Data is the internal outreach report.

[Open the dashboard](https://stats.omentir.com/?view=backfeed&period=30d) or read the [aggregate JSON](https://stats.omentir.com/api/stats?section=backfeed&period=30d) in an authorized Stats session. Both use the existing verified email allowlist in production. The API accepts the usual Stats periods and offsets. An assistant needs the same authorized access to read the report.

## Firestore costs

- Opening the report, changing dates or clicking Refresh loads the data. Leaving the tab open makes no further requests. Matching requests share a result within a five-minute window unless you click Refresh.
- Each server process loads one report at a time, up to 50,000 events including outcomes up to 21 days after the selected period. A range over the limit returns HTTP 429. The server does not display partial totals.
- All processes share two daily allowances in Firestore, with 250,000 reads for reports including workspace rows and 350,000 for ranking and message history. A restart keeps the totals. Reservations reset at midnight UTC and count even if a scan fails.
- The daily job checks each eligible workspace once per local day. It reserves enough reads for each enrollment, its lead and its conversation, plus a small margin for new enrollments. If the budget is too low or the workspace has over 50,000 enrollments, it skips ranking and records the reason. The read-only preview checks the allowance without reserving it.
- Hosted production can record up to 200,000 live events per UTC month across all workspaces, even with ranking off. Servers reserve small blocks in Firestore. A restart can leave some credits unused. If a whole batch no longer fits, analytics pauses until next month and the report flags affected months, including outcome windows. Customer outreach continues. Missing events are not queued for replay. A lead held for the same reason on every retry is recorded once, until the reason or step changes or the server restarts.
- At [Iowa Standard prices](https://cloud.google.com/firestore/pricing), 31 days of scan allowances cost up to $5.58. Live writes with a lead lookup each add up to $0.24. Historical imports with `--apply` have a separate $0.12 allowance. That leaves $4.06 of a $10 target for storage, extra queries, reservations, manual previews, swaps, undo and retries. Backfeed makes no model or LinkedIn calls.
- The [index configuration](firestore.indexes.json) keeps single-field indexes on `outreachEvents` for `at`, `workspaceId` and `leadKey`. The daily message scan needs the composite index on `workspaceId`, `kind` and `at`. Deploy the indexes before enabling message learning. Event storage accumulates over time.

## Invite scheduling

- Scores need at least eight sender-weeks containing both accepted and unanswered invites, with at least 20 pairs across those weeks that use each invite at most once. A missed, failed or unfinished day breaks the 14-day streak.
- Each swap checks that the run is still current, the switch is on, outreach is active and both campaigns and invitations are still eligible. Switching off cancels the current run even if the owner immediately switches it back on.
- Undo restores all affected slots for a sender together. A conflict leaves those slots and markers intact. The scheduler retries a failed switch-off restore after ten minutes, then every six hours if the failure persists. New ranking waits until the restore finishes.

## Message preferences

The daily job checks message results separately from invite acceptance. A workspace can learn a preference while invite ranking is still watching. The report counts preferences by sender, campaign revision, step and A/B version. One group can have both copy and timing preferences.

- Backfeed compares live sequence sends from the past 90 days after each has had seven days for a reply. It excludes reconstructed events, edits, manual sends, Run now and conversations that already had a reply. Each lead contributes once per comparison.
- A positive result means strong interest or an inferred booking without a negative reply. Each side needs 20 sends and the favored side needs at least five positive results. The estimated chance of a higher positive rate must reach 99%, even counting unclassified replies in the other group's favor. A higher negative rate or strong evidence of fewer bookings blocks the change. These comparisons show associations.
- For AI drafts, Backfeed compares lengths above and below 25 words and whether follow-ups ask a question. The writer receives only style preferences. The owner's rules still apply. Manual text, saved drafts, A/B assignments and replies stay as they were.
- For follow-ups, Backfeed compares three-hour periods starting at 9 am, noon and 3 pm on the recipient's clock. It can delay a new slot up to four hours on the same local and quota day. The configured wait, send window, spacing and caps still apply. Unknown locations keep their ordinary times.
- Half of enrollments keep the original writer and timing for comparison. Backfeed stops a preference if the changed half shows strong evidence of fewer positive replies or bookings, or more negative replies. If invite ranking stops itself, message adjustments stop too. Switching Backfeed off clears the preferences and leaves existing drafts and scheduled message times alone.
- A scan skips message learning when it would exceed 20,000 events or the remaining read allowance, or when the period overlaps a known gap in event collection. A failed scan or a result older than 36 hours leaves the normal writer and scheduler in charge.

## Where outreach gets stuck

1. Start with **Enrolled to strong interest** and **Enrolled to inferred booking**. Both require a recorded invite or message in the same enrollment before the qualifying reply. A booking label comes from the conversation. Omentir has no signal for attendance, payment or a closed deal.
2. Check **Accepted to first message**. Open **No message after 7 days** for the last observed decision on each stalled enrollment. A missing decision is a gap in the evidence. A wait or a limit might be intentional.
3. Compare **Message source** and **Previous replies** before comparing copy. An AI response in an active conversation has a different starting point from a cold opener.
4. Read the sample size, workspace count, and reply classification coverage alongside each rate. Treat differences as associations. Compare A and B within one campaign revision and step. Only unedited variant sends enter that comparison.

## How the numbers work

- The top counts show activity in the selected dates. Interest, inferred bookings and leads who replied each count unique leads within their workspace. More than one reply from the same lead can contribute to intent counts.
- Each stage starts with events in the selected period. Eligible events had the full response window by the time of the report. Their outcomes may occur after the selected period. Each starting event can convert once per metric. Median time includes conversions only.
- Invite acceptance uses 21 days. Acceptance time is when Omentir observed the connection. A contact already connected at the start is a separate queue decision.
- Sent messages get seven days for a response. The report links a reply to the preceding observed send for the same lead. It uses provider time when available and rejects conflicting sender accounts. Multiple replies can supply different outcomes for the same send.
- Strong interest and inferred bookings use the same confidence checks as reply automation. A negative response can still count as a reply. Missing labels mean interest and bookings can be undercounted.
- Country and local time come from the lead location resolver. Job family and seniority use title patterns. Unknowns stay visible. Imported leads have no measured fit score. Name and company mentions, question counts, pricing and meeting language are text heuristics.

## Stored events

Hosted production writes to Firestore collection `outreachEvents`. Development and tests need a Firestore emulator for writes. Self-hosted local mode skips this collector. The existing direct-client deny rule applies. No additional PostHog events are sent.

| Event | What it records |
| --- | --- |
| discovered | Lead source, agent mode, country, role, fit, intent, activity freshness and profile availability |
| enrolled | Sender assignment, sequence settings, campaign revision and planned delay |
| invite, accepted | Actual invite note features, dropped notes, local timing and observed acceptance |
| outbound, inbound | Sender, origin, step, variant, copy features, previous message keys, time gaps and sync delay |
| classified | Reply label, confidence, strong interest, inferred booking, owner request and automation state |
| decision, follow_up | Queue outcomes, deferrals, failures, owner takeover and manual follow-up completion |

The collector keeps the workspace ID for cleanup. Lead, sender, campaign, enrollment and message identifiers are workspace-scoped hashes. These keys support linkage and are pseudonymous. The projection excludes raw names, profile URLs, contact details, prompts, message bodies, attachments, classifier explanations and provider error text. Workspace and permanent lead deletion remove related events. Event writes have a time limit. A write failure logs a warning and can leave a gap without retrying a provider send.

## Historical reconstruction

The optional [backfill](scripts/backfill-outreach-events.ts) reads stored workspace records. Use only with authorization for the target database. A preview reads the database and prints candidate counts. It makes no writes.

```sh
bun --conditions=react-server scripts/backfill-outreach-events.ts --workspace=WORKSPACE_ID
```

Use `--all` instead of `--workspace=WORKSPACE_ID` for all workspaces. Append `--apply` to create missing documents. Existing event IDs are preserved. The script sends no outreach and makes no model calls.

Each read-only preview stops by 100,000 document reads. Imports with `--apply` share 400,000 units per UTC month. A read uses one unit and an attempted write uses three. The script checks the allowance before fetching and writing each page. If it stops, earlier pages may already be saved. A page covering 30 leads stops if either related query returns more than 300 documents.

Historical events use the surviving profile, enrollment and transcript. They cannot restore deleted messages, earlier overwritten intents, historical targeting settings or exact acceptance times. Only the latest eligible reply can inherit a surviving classification. Reconstructed invites count toward invite volume and are excluded from acceptance rates. Use the **Data source** comparison to check coverage.
