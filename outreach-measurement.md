# Backfeed Data

Backfeed is on by default. Lead finders look for people who comment or post, their invites go out first, and new AI drafts and follow-up times follow what got better answers. A workspace can switch it off in Settings. Backfeed Data is the internal outreach report.

[Open the dashboard](https://stats.omentir.com/?view=backfeed&period=30d) or read the [aggregate JSON](https://stats.omentir.com/api/stats?section=backfeed&period=30d) in an authorized Stats session. Both use the existing verified email allowlist in production. The API accepts the usual Stats periods and offsets. An assistant needs the same authorized access to read the report.

## Firestore costs

- Opening the report, changing dates or clicking Refresh loads the data. Leaving the tab open makes no further requests. Matching requests share a result within a five-minute window unless you click Refresh.
- Each server process loads one report at a time, up to 50,000 events including outcomes up to 21 days after the selected period. A range over the limit returns HTTP 429. The server does not display partial totals.
- All processes share two daily allowances in Firestore, with 250,000 reads for reports including workspace rows and 350,000 for ranking and message history. A restart keeps the totals. Reservations reset at midnight UTC and count even if a scan fails.
- The daily job checks each eligible workspace once per local day. It reserves enough reads for each enrollment, its lead and its conversation, plus a small margin for new enrollments. If the budget is too low or the workspace has over 50,000 enrollments, it skips ranking and records the reason. The read-only preview checks the allowance without reserving it.
- The same job reads and writes one small `backfeedResults` record per campaign. The reads come from the ranking allowance. A thousand campaigns written twice a day cost about $0.06 a month.
- Hosted production can record up to 200,000 live events per UTC month across all workspaces, even with ranking off. Servers reserve small blocks in Firestore. A restart can leave some credits unused. If a whole batch no longer fits, analytics pauses until next month and the report flags affected months, including outcome windows. Customer outreach continues. Missing events are not queued for replay. A lead held for the same reason on every retry is recorded once, until the reason or step changes or the server restarts.
- At [Iowa Standard prices](https://cloud.google.com/firestore/pricing), 31 days of scan allowances cost up to $5.58. Live writes with a lead lookup each add up to $0.24. Historical imports with `--apply` have a separate $0.12 allowance. That leaves $4.06 of a $10 target for storage, extra queries, reservations, manual previews, swaps, undo and retries. Backfeed makes no model calls. What it reads on LinkedIn is paid from the 75 profile views each account has a day.
- The [index configuration](firestore.indexes.json) keeps single-field indexes on `outreachEvents` for `at`, `workspaceId` and `leadKey`. The daily message scan needs the composite index on `workspaceId`, `kind` and `at`. Deploy the indexes before enabling message learning. Event storage accumulates over time.

## Invite scheduling

- Each waiting lead gets a chance of accepting and then talking. It starts from rates measured on Omentir's own accounts and moves toward what the same sender got from the same kind of lead and the same country in the last 150 days.
- A lead takes an earlier slot when Backfeed is at least 75% sure it is the better choice. Someone who commented, posted or was in the news in the last 30 days only needs the better chance. The lead that gives up the slot goes out at most 21 days later than first planned, or as long again as it was going to wait when that is longer. One invite in five never trades, as the comparison.
- Once both sides have 50 invites that are at least 21 days old, Backfeed stops moving invites if it is 99.9% sure the moved side does worse.
- Each swap checks that the run is still current, the switch is on, outreach is active and both campaigns and invitations are still eligible. Switching off cancels the current run even if the owner immediately switches it back on.
- Undo restores all affected slots for a sender together. A conflict leaves those slots and markers intact. The scheduler retries a failed switch-off restore after ten minutes, then every six hours if the failure persists. New ranking waits until the restore finishes.

## Lead finding

- Classic lead finders that run outreach look for two groups, from an agent's second run on. Steal Customers, Intent Signals and leads-only agents do not.
- People who comment: once a day an agent reads up to three posts about one of the product profile's keywords of two or more words and keeps comments from the last seven days that ask something or mention what the product does. A keyword that brought no lead rests for 30 days, any other for a week. While it rests, no agent of the workspace reads it.
- People who post: someone who fits on their search card gets one read of their last posts. With a post from the last 30 days, their profile is opened and they are judged again with their company. The post goes on the lead as its signal. Others are saved from the card, so their company is often empty until they accept.
- Everyone is opened before their posts are read while the agent asks for a company size or Settings block a company.
- Both are paid from the 75 profile views a LinkedIn account has a day. A keyword starts while fewer than 48 are used and posts are read until 65 are. Each run leaves an equal part of what is left to the agents of the same account that have yet to run that day.
- A group that does no better than searched leads in this workspace is not looked for, and neither is any once Backfeed has stopped itself.

## Message styles

The daily job checks message results separately from invites. Learning from messages goes on when invite ranking has stopped itself.

- Backfeed learns from up to 180 days of live sequence sends, each after seven days. It leaves out reconstructed events, Run now and conversations that already had a reply. Each lead counts once per message.
- A message scores 0 for silence, -1 for a refusal, 1 for another answer, 2 for a friendly one and 3 when the talk reached strong interest or an inferred booking within 21 days.
- New AI messages try a shorter length and a different ending, each on its own share of messages. The share follows how likely the style is to do better and stays between 10% and 90%. Manual text, saved drafts, replies and steps with the owner's writing rules stay as they are.
- For follow-ups, Backfeed compares three-hour periods starting at 9 am, noon and 3 pm on the recipient's clock and needs to be 95% sure. It can delay a new slot up to four hours on the same local and quota day. The configured wait, send window, spacing and caps still apply. Unknown locations keep their ordinary times.
- Switching Backfeed off clears what it learned about messages and leaves existing drafts and scheduled message times alone.
- A scan is skipped when even 45 days hold more than 20,000 events or when the read allowance is used up. The last results stay, and the report shows the reason.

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

## After an agent is deleted

Deleting an agent deletes its leads, invites, conversations and events. What Backfeed learned from them stays in Firestore collection `backfeedResults`, one record per campaign, so the next agent does not start from nothing.

- Each daily run saves how many invites and messages of which sort a campaign sent and how they ended. An invite is counted by LinkedIn account, kind of lead, country, days waited and result. A message is counted by its number, style, sending hour and result.
- There is no name, link, text or lead ID in it, and nothing dated closer than four weeks. A country with fewer than five invites in the campaign is left out.
- A campaign that still has its own rows is counted from those. The saved counts take over once they are gone.
- The delete does nothing extra. Results that came in after the last daily run are not in the counts.
- Counts leave after 150 days for invites and 180 for messages, like the rows they stand for. Deleting the workspace deletes them. Nothing new is saved while Backfeed is off.
- The comparison between moved and unmoved invites uses only invites that still exist.

## Historical reconstruction

The optional backfill script (`scripts/backfill-outreach-events.ts`, kept out of this repository) reads stored workspace records. Use only with authorization for the target database. A preview reads the database and prints candidate counts. It makes no writes.

```sh
bun --conditions=react-server scripts/backfill-outreach-events.ts --workspace=WORKSPACE_ID
```

Use `--all` instead of `--workspace=WORKSPACE_ID` for all workspaces. Append `--apply` to create missing documents. Existing event IDs are preserved. The script sends no outreach and makes no model calls.

Each read-only preview stops by 100,000 document reads. Imports with `--apply` share 400,000 units per UTC month. A read uses one unit and an attempted write uses three. The script checks the allowance before fetching and writing each page. If it stops, earlier pages may already be saved. A page covering 30 leads stops if either related query returns more than 300 documents.

Historical events use the surviving profile, enrollment and transcript. They cannot restore deleted messages, earlier overwritten intents, historical targeting settings or exact acceptance times. Only the latest eligible reply can inherit a surviving classification. Reconstructed invites count toward invite volume and are excluded from acceptance rates. Use the **Data source** comparison to check coverage.
