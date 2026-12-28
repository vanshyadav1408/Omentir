import { auth } from "@/lib/server/auth";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense, type ReactNode } from "react";
import { createPageMetadata } from "@/app/seo";
import {
  getAgent,
  hasDailyQuotaRemaining,
  listAgentLeads,
  listCampaigns,
  listEnrollmentsForLeads,
  listLinkedInAccounts,
} from "@/lib/server/data";
import { resolveActiveWorkspace } from "@/lib/server/active-workspace";
import { hasActiveSubscription } from "@/lib/server/subscription";
import { loadAgentStatusFacts, sendingAccount } from "@/lib/server/agent-status";
import { getAutomationSafetyMode, isWorkspaceAutomationPaused } from "@/lib/server/automation-safety";
import { loadScheduledActionData, type ScheduledAction } from "@/lib/server/scheduled-actions";
import { enrollmentsBeforeTakeover } from "@/lib/server/takeover-counts";
import type { Agent, Campaign, CampaignEnrollmentPreview, CampaignStep, Lead, Workspace } from "@/lib/server/types";
import {
  agentModeLabel,
  describeAgentStatus,
  formatStatusTime,
  type AgentStatusFacts,
} from "@/lib/agent-status";
import {
  STAGE_ACCEPTED,
  STAGE_CONTACTED,
  STAGE_MESSAGED,
  STAGE_REPLIED,
  enrollmentProgressStage,
  leadStage,
} from "@/lib/outreach-stage";
import { formatZonedDate, resolveTimeZone } from "@/lib/time-zone";
import { agentSignalTriggers, INTENT_SIGNAL_LABELS } from "@/lib/intent-signals";
import { buildAbResults, type AbResults } from "@/lib/ab-test-stats";
import { nextQueuedAction, sendKind } from "@/lib/agent-next-send";
import { stepHasVariant } from "@/lib/server/outreach-rules";
import { campaignSenderIds, enrollmentSenderId, rotatesSenders } from "@/lib/sender-rotation";
import { AgentActionsSkeleton, AgentLeadsSkeleton, AgentOverviewSkeleton } from "@/app/app-skeletons";
import { LeadAvatar } from "@/app/lead-avatar";
import ActivityDashboard from "../../actions/activity-dashboard";
import { AgentIcon } from "./agent-icon";
import { ReplyRow, Workflow, type WorkflowStep } from "./workflow";
import { actionTime, invitesToday } from "./schedule";
import styles from "./agent.module.css";
import { AgentStartedToast } from "../agent-started-toast";

export const metadata = createPageMetadata({
  title: "Agent - Omentir",
  description: "Everything one Omentir agent does: lead search schedule, outreach, results and upcoming actions.",
  path: "/agents",
  noIndex: true,
});

export const dynamic = "force-dynamic";
export const revalidate = 0;

const TABS = [
  { id: "overview", label: "Overview" },
  { id: "actions", label: "Actions" },
  { id: "leads", label: "Leads" },
  { id: "results", label: "Results" },
] as const;
type Tab = (typeof TABS)[number]["id"] | "setup";

const DAY_MS = 86_400_000;
const LEADS_SHOWN = 100;
const STATUS = { active: "Active", running: "Searching", paused: "Paused", error: "Search failed", stopped: "Stopped" };

const STAGE_LABEL = ["Not contacted", "Invited", "Accepted", "Messaged", "Replied"];

const SEND_WINDOW_LABEL: Record<NonNullable<Campaign["sendWindow"]>, string> = {
  always: "Any time of day",
  business: "Weekdays, 9 AM to 6 PM their time",
  extended: "Every day, 7 AM to 10 PM their time",
};

const REPLY_HANDLING_LABEL: Record<NonNullable<Campaign["replyHandling"]>, string> = {
  handoff: "You take over after the first reply",
  ai: "AI replies until they show interest",
  ai_until_interest: "AI replies until they show interest",
  ai_until_booked: "AI replies until a meeting is booked",
};

const CAMPAIGN_STATUS_LABEL: Record<Campaign["status"], string> = {
  active: "Running",
  paused: "Paused",
  draft: "Draft",
};

export default async function AgentPage(props: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string; replied?: string; section?: string }>;
}) {
  const [{ id }, { tab: query, replied, section }] = await Promise.all([props.params, props.searchParams]);
  const tab: Tab = query === "setup" ? "setup" : TABS.find((item) => item.id === query)?.id ?? "overview";
  const { userId } = await auth();
  if (!userId) {
    await auth.protect();
    throw new Error("Unauthorized");
  }

  const workspace = await resolveActiveWorkspace(userId);
  const agent = await getAgent(workspace.id, id);
  if (!agent) return notFound();

  const path = `/agents/${agent.id}`;
  const panel = tab === "overview" || tab === "actions"
    ? { tab, live: readStatus(workspace, agent, userId) }
    : { tab, details: readSender(workspace, agent, userId) };
  return (
    <div className={styles.page}>
      <AgentStartedToast />
      <header className={styles.header}>
        <div className={styles.bar}>
          <div className={styles.identity}>
            <h1 title={agent.name || agent.targetGroupName}>{agent.name || agent.targetGroupName || "Agent"}</h1>
            <Suspense fallback={null}>
              <AgentBadge agent={agent} workspace={workspace} status={panel.live ?? panel.details} />
            </Suspense>
          </div>
          <Link href={`${path}?tab=setup`} className={styles.setup} aria-current={tab === "setup" ? "page" : undefined}>
            <AgentIcon name="setup" /> Setup
          </Link>
        </div>
        <nav aria-label="Agent sections" className={styles.tabs}>
          {TABS.map(({ id, label }) => (
            <Link key={id} href={id === "overview" ? path : `${path}?tab=${id}`} aria-current={id === tab ? "page" : undefined}>
              {label}
            </Link>
          ))}
        </nav>
      </header>
      <div key={tab} className={styles.scroll}>
        <div className={tab === "overview" ? styles.overview : styles.column}>
          {tab !== "overview" && (
            <Link href={path} className={styles.back}><AgentIcon name="back" /> Overview</Link>
          )}
          <Suspense fallback={tab === "overview" ? <AgentOverviewSkeleton /> : tab === "leads" ? <AgentLeadsSkeleton /> : <AgentActionsSkeleton tab={tab} />}>
            {panel.live ? (
              <AgentSchedule agent={agent} workspace={workspace} tab={panel.tab} live={panel.live} />
            ) : (
              <AgentDetails agent={agent} workspace={workspace} tab={panel.tab} sender={panel.details} repliedOnly={replied === "1"} section={section} />
            )}
          </Suspense>
        </div>
      </div>
    </div>
  );
}

type AgentProps = { agent: Agent; workspace: Workspace };

async function readStatus(workspace: Workspace, agent: Agent, userId: string) {
  const accountsRead = listLinkedInAccounts(workspace, userId);
  const statuses = await loadAgentStatusFacts(workspace, agent, accountsRead);
  return { facts: statuses[agent.id], accounts: await accountsRead };
}

// The other tabs only need the sender and pause state, without reading the send queue.
async function readSender(workspace: Workspace, agent: Agent, userId: string) {
  const [accounts, campaigns] = await Promise.all([listLinkedInAccounts(workspace, userId), listCampaigns(workspace.id)]);
  const campaign = contactingCampaign(agent, campaigns, []);
  const senderId = campaign ? campaign.linkedInAccountId : agent.linkedInAccountId;
  const account = await sendingAccount(workspace.id, accounts, senderId);
  const facts = {
    accountConnected: Boolean(account),
    automationPaused: isWorkspaceAutomationPaused(getAutomationSafetyMode(), workspace.id),
  };
  return { accounts, campaigns, senderId, account, facts };
}

async function AgentBadge({ agent, workspace, status: statusRead }: AgentProps & {
  status: Promise<{ facts: Pick<AgentStatusFacts, "accountConnected" | "automationPaused"> }>;
}) {
  const { facts } = await statusRead;
  const status = !hasActiveSubscription(workspace) || !facts.accountConnected ? "stopped"
    : facts.automationPaused || (agent.mode === "outreach" && workspace.settings.outreachPaused) ? "paused"
    : agent.status;
  return <span className={styles.status} data-status={status}>{STATUS[status]}</span>;
}

async function AgentSchedule({ agent, workspace, tab, live }: AgentProps & {
  tab: "overview" | "actions";
  live: ReturnType<typeof readStatus>;
}) {
  const { timezone } = workspace;
  const [{ facts, accounts }, data] = await Promise.all([
    live,
    loadScheduledActionData(workspace.id, { agentId: agent.id }, Promise.resolve(workspace.settings)),
  ]);
  const { actions, leads, campaigns, conversationFacts } = data;
  const now = new Date().getTime();
  const subscribed = hasActiveSubscription(workspace);
  const stopped = !subscribed || facts.automationPaused || agent.status === "paused" || !facts.accountConnected;
  const paused = stopped || facts.outreachOff;
  const search = agent.mode !== "outreach";
  const sends = !agent.leadsOnly;
  const limited = Boolean(facts.inviteLimitUntil);
  const invite = sends && !paused && !limited && actions.find((item) => item.kind === "connection");
  const queued = invite && data.enrollments.find((item) => item.id === invite.id);
  const sequence = queued && campaigns.find((item) => item.id === queued.campaignId);
  const inviteSender = sequence && queued && accounts.find(
    (item) => item.id === (enrollmentSenderId(sequence, queued) ?? accounts[0]?.id),
  );
  const atDailyLimit = inviteSender && !(await hasDailyQuotaRemaining(
    workspace.id, "invites", workspace.settings.dailyInviteLimit, timezone, inviteSender.id,
  ));
  const next = paused ? undefined : nextQueuedAction(actions, limited);
  const limitedInvite = !paused && limited && !next ? nextQueuedAction(actions, false) : undefined;
  const waiting = actions.filter((action) => action.awaitingConnection).length;
  // An agent can share a lead group. Only its own queue describes its next send.
  const ownFacts: AgentStatusFacts = {
    ...facts,
    nextSend: next ? { kind: sendKind(next), at: next.at } : limitedInvite && { kind: "invite", at: limitedInvite.at },
    awaitingAcceptance: waiting,
  };
  const formatAt = (iso: string) => formatStatusTime(iso, timezone, now);
  const status = describeAgentStatus(ownFacts, { subscriptionActive: subscribed, nowMs: now, formatAt });
  const showStatus = status.tone !== "active" || agent.status === "error" || Boolean(agent.searchProblem) || Boolean(agent.deadLinks?.length) || limited;
  const notice = (
    <>
      {showStatus && <p className={styles.notice} data-tone={status.tone}>{status.text}</p>}
      {atDailyLimit && inviteSender && (
        <p className={styles.notice}>{inviteSender.displayName || "This account"} reached today’s limit of {workspace.settings.dailyInviteLimit} invites.</p>
      )}
      {sends && !paused && facts.inviteLimitUntil && !next && !limitedInvite && (
        <p className={styles.notice}>LinkedIn paused invites until {formatAt(facts.inviteLimitUntil)}.</p>
      )}
    </>
  );
  const searchAt = search && !stopped ? (agent.status === "running" ? "running" : agent.nextRunAt) : undefined;
  const path = `/agents/${agent.id}`;
  const actionsHref = `${path}?tab=actions`;
  const setupHref = `${path}?tab=setup`;
  if (tab === "actions") {
    return (
      <>
        {notice}
        <ActivityDashboard
          items={actions.map((action) => {
            if (!paused && !(limited && action.kind === "connection")) return action;
            return {
              ...action,
              held: true,
              canRunNow: false,
              timeline: action.timeline.map((step) => step.status === "completed" ? step : { ...step, at: undefined, estimated: undefined }),
            };
          })}
          serverNow={now}
          timezone={timezone}
          setupHref={setupHref}
          searchAt={searchAt}
          paused={paused}
          invitesSent={sends ? invitesToday(data.enrollments, timezone, now) : undefined}
        />
      </>
    );
  }

  const enrollments = await enrollmentsBeforeTakeover(workspace.id, data.enrollments);
  const { accepted, messaged, replied, contacted, foundThisWeek, stageOf } = agentStats(agent, leads, enrollments, now);
  const campaign = contactingCampaign(agent, campaigns, enrollments);
  const sender = await sendingAccount(workspace.id, accounts, campaign?.linkedInAccountId ?? agent.linkedInAccountId);
  const senderName = campaign && rotatesSenders(campaign)
    ? campaignSenderIds(campaign).map((id) => accounts.find((item) => item.id === id)?.displayName).filter(Boolean).join(", ")
    : sender?.displayName;
  const message = !paused ? actions.find((item) => !item.awaitingConnection && item.kind === "message") : undefined;
  const enrollment = message && enrollments.find((item) => item.id === message.id);
  const messageCampaign = enrollment && campaigns.find((item) => item.id === enrollment.campaignId);
  const messageSender = messageCampaign && enrollment && enrollmentSenderId(messageCampaign, enrollment);
  const from = messageSender ? accounts.find((account) => account.id === messageSender)?.displayName : sender?.displayName;
  const steps: WorkflowStep[] = [];
  if (search) {
    steps.push({
      id: "search",
      label: "Find leads",
      count: `${leads.length} found`,
      panel: (
        <>
          <p className={styles.eyebrow}>Lead search</p>
          <h2>{foundThisWeek} new {foundThisWeek === 1 ? "lead" : "leads"} in 7 days</h2>
          {agent.prompt?.trim() && <p className={styles.prompt}>{agent.prompt.trim()}</p>}
          <Facts>
            {agentSignalTriggers(agent).length > 0 && <Fact label="Signals">{agentSignalTriggers(agent).map((trigger) => INTENT_SIGNAL_LABELS[trigger]).join(", ")}</Fact>}
            <Fact label="Last search">{agent.lastRunAt ? capitalize(formatAt(agent.lastRunAt)) : "Not run yet"}</Fact>
            <Fact label="Next search">{stopped ? "Paused" : searchAt === "running" ? "Searching now" : searchAt ? actionTime(searchAt, timezone, now) : "Not scheduled"}</Fact>
          </Facts>
          <More href={`${path}?tab=leads`}>See leads</More>
        </>
      ),
    });
  }
  if (sends) {
    steps.push({
      id: "connect",
      label: "Connect",
      count: `${accepted} accepted`,
      panel: (
        <>
          <p className={styles.eyebrow}>Connections</p>
          <h2>{accepted} {accepted === 1 ? "person" : "people"} accepted</h2>
          <Facts>
            <Fact label="People contacted">{contacted}</Fact>
            {contacted > 0 && <Fact label="Acceptance rate">{percent(accepted, contacted)}</Fact>}
            {!paused && <Fact label="Waiting for acceptance">{waiting}</Fact>}
            {senderName && <Fact label="Sender">{senderName}</Fact>}
            {!stopped && next?.kind === "connection" && <Fact label="Next invite">{next.lead?.name} · {actionTime(next.at, timezone, now)}</Fact>}
          </Facts>
          <More href={actionsHref}>See upcoming actions</More>
          <More href={`${setupHref}&section=sequence`}>View sequence</More>
        </>
      ),
    }, {
      id: "message",
      label: "Message",
      count: `${messaged} messaged`,
      panel: (
        <>
          {message ? (
            <NextMessage action={message} sender={from} time={actionTime(message.at, timezone, now)} />
          ) : (
            <>
              <p className={styles.eyebrow}>Next message</p>
              <h2>{paused || campaign?.status === "paused" ? "Outreach paused" : waiting ? "Waiting for acceptance" : "No messages scheduled"}</h2>
            </>
          )}
          <More href={actionsHref}>See upcoming actions</More>
        </>
      ),
    }, {
      id: "replies",
      label: "Replies",
      count: `${replied} ${replied === 1 ? "person" : "people"}`,
      panel: (
        <>
          <p className={styles.eyebrow}>Replies</p>
          <h2>{replied ? `${replied} ${replied === 1 ? "person" : "people"} replied` : "No replies yet"}</h2>
          {replied > 0 && (
            <>
              <ul className={styles.people}>
                {leads.filter((lead) => stageOf(lead) >= STAGE_REPLIED)
                  .sort((a, b) => (conversationFacts.get(b.id)?.lastInboundAt ?? "").localeCompare(conversationFacts.get(a.id)?.lastInboundAt ?? ""))
                  .slice(0, 3).map((lead) => {
                    const reply = conversationFacts.get(lead.id);
                    return subscribed ? (
                      <ReplyRow key={lead.id} leadId={lead.id} timeZone={resolveTimeZone(timezone)}>
                        <Person lead={lead} detail={reply?.lastInboundBody || lead.company} />
                        {reply?.lastInboundAt && <small>{capitalize(formatAt(reply.lastInboundAt))}</small>}
                      </ReplyRow>
                    ) : <li key={lead.id}><Person lead={lead} detail={lead.company} /></li>;
                  })}
              </ul>
              <More href={`${path}?tab=leads&replied=1`}>See everyone who replied</More>
              <More href="/messages">Open Messages</More>
            </>
          )}
        </>
      ),
    });
  }
  const initial = agent.status === "running" && search ? "search"
    : message && next?.kind === "message" ? "message"
    : next?.kind === "connection" || waiting ? "connect"
    : search ? "search" : "connect";
  return (
    <>
      {notice}
      <Workflow steps={steps} initial={initial} />
    </>
  );
}

function Person({ lead, detail }: { lead: Pick<Lead, "id" | "avatarUrl" | "name">; detail?: string }) {
  return (
    <div className={styles.person}>
      <LeadAvatar name={lead.name} avatarUrl={lead.avatarUrl} leadId={lead.id} className={styles.avatar} initialsClassName="font-medium" />
      <div>
        <strong>{lead.name || "Unnamed lead"}</strong>
        {detail && <small>{detail}</small>}
      </div>
    </div>
  );
}

function NextMessage({ action, sender, time }: { action: ScheduledAction; sender?: string; time: string }) {
  const lead = action.lead;
  const sent = action.timeline.filter((step) => step.kind === "message" && step.status === "completed").length;
  const step = sent === 0 ? "First message" : sent === 1 ? "First follow-up" : `Follow-up ${sent}`;
  return (
    <>
      <p className={styles.eyebrow}>{action.isReply ? "Next reply" : "Next message"}</p>
      <div className={styles.when}><AgentIcon name="clock" /> {time}</div>
      {lead && <Person lead={lead} detail={[lead.title, lead.company].filter(Boolean).join(", ")} />}
      {action.isReply && <p className={styles.meta}>Their last message</p>}
      <p className={styles.note}>{action.message}</p>
      <p className={styles.meta}>{[sender && `From ${sender}`, action.isReply ? "Reply" : step].filter(Boolean).join(" · ")}</p>
      {action.blockedReason && <p className={styles.notice}>{action.blockedReason}</p>}
    </>
  );
}

function More({ href, children }: { href: string; children: ReactNode }) {
  return <Link href={href} className={styles.more}>{children} <AgentIcon name="forward" /></Link>;
}

function agentStats(agent: Agent, leads: Lead[], enrollments: CampaignEnrollmentPreview[], now: number) {
  const stageOf = leadStages(agent, enrollments);
  const stages = leads.map(stageOf);
  const atLeast = (stage: number) => stages.filter((value) => value >= stage).length;
  return {
    stageOf,
    contacted: atLeast(STAGE_CONTACTED),
    accepted: atLeast(STAGE_ACCEPTED),
    messaged: atLeast(STAGE_MESSAGED),
    replied: atLeast(STAGE_REPLIED),
    foundThisWeek: leads.filter((lead) => now - Date.parse(lead.createdAt) < 7 * DAY_MS).length,
  };
}

function percent(part: number, total: number) {
  return `${Math.round(part / total * 100)}%`;
}

async function AgentDetails({ agent, workspace, tab, sender, repliedOnly, section }: AgentProps & {
  tab: "leads" | "results" | "setup";
  sender: ReturnType<typeof readSender>;
  repliedOnly: boolean;
  section?: string;
}) {
  const { id: workspaceId, timezone } = workspace;
  const leadsRead = listAgentLeads(workspaceId, agent.id);
  const [leads, enrollments, { campaigns, accounts, account, senderId }] = await Promise.all([
    leadsRead,
    agent.leadsOnly ? [] : leadsRead
      .then((rows) => listEnrollmentsForLeads(workspaceId, rows.map((lead) => lead.id)))
      .then((rows) => enrollmentsBeforeTakeover(workspaceId, rows)),
    sender,
  ]);
  const campaign = contactingCampaign(agent, campaigns, enrollments);
  const path = `/agents/${agent.id}`;
  if (tab === "setup") {
    const setupSenderId = campaign?.linkedInAccountId ?? agent.linkedInAccountId;
    const setupSender = setupSenderId === senderId ? account : await sendingAccount(workspaceId, accounts, setupSenderId);
    const senderNames = campaign && rotatesSenders(campaign)
      ? campaignSenderIds(campaign).map((id) => accounts.find((item) => item.id === id)?.displayName).filter(Boolean).join(", ")
      : "";
    return (
      <>
        <div className={styles.bar}>
          <h2>Agent setup</h2>
          <Link className={styles.setup} href={`/agents/new?id=${agent.id}`}>Edit agent</Link>
        </div>
        {agent.prompt?.trim() && agent.mode !== "outreach" && <p className={styles.prompt}>{agent.prompt.trim()}</p>}
        <Facts>
          <Fact label="Type">{agentModeLabel(agent)}</Fact>
          <Fact label="Created">{formatZonedDate(agent.createdAt, timezone)}</Fact>
          <Fact label="Lead group">{agent.targetGroupName || "No group"}</Fact>
          {agent.mode !== "outreach" && <Fact label="Lead search">{searchSchedule(agent, timezone)}</Fact>}
          {!agent.leadsOnly && <Fact label="Sender">{senderNames || setupSender?.displayName || "No connected LinkedIn account"}</Fact>}
        </Facts>
        {agent.mode !== "outreach" && <LeadFinding agent={agent} open={section === "search"} />}
        {!agent.leadsOnly && (
          <details className={styles.disclosure} open={section === "sequence"}>
            <summary>Outreach sequence</summary>
            <Outreach agent={agent} campaign={campaign} />
          </details>
        )}
        <More href="/agents">All agents</More>
      </>
    );
  }

  const { contacted, accepted, messaged, replied, foundThisWeek, stageOf } = agentStats(agent, leads, enrollments, new Date().getTime());
  if (tab === "leads") {
    const people = repliedOnly ? leads.filter((lead) => stageOf(lead) >= STAGE_REPLIED) : leads;
    const shown = people.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, LEADS_SHOWN);
    const label = people.length === 1 ? "lead" : "leads";
    const showThreads = repliedOnly && hasActiveSubscription(workspace);
    return (
      <>
        <div className={styles.bar}>
          <h2>{people.length > shown.length && `Newest ${shown.length} of `}{people.length} {label}{repliedOnly && " who replied"}</h2>
          {repliedOnly ? <More href={`${path}?tab=leads`}>All leads</More> : <More href="/leads">Open Leads</More>}
        </div>
        {shown.length ? (
          <ul className={styles.people}>
            {shown.map((lead) => showThreads ? (
              <ReplyRow key={lead.id} leadId={lead.id} timeZone={resolveTimeZone(timezone)}>
                <Person lead={lead} detail={[lead.title, lead.company].filter(Boolean).join(" · ")} />
              </ReplyRow>
            ) : (
              <li key={lead.id}>
                <Person lead={lead} detail={[lead.title, lead.company].filter(Boolean).join(" · ")} />
                <div className="shrink-0 text-right">
                  {!agent.leadsOnly && <span>{STAGE_LABEL[stageOf(lead)]}</span>}
                  <small>{agent.mode === "outreach" ? "Added" : "Found"} {formatZonedDate(lead.createdAt, timezone, { month: "short", day: "numeric" })}</small>
                </div>
              </li>
            ))}
          </ul>
        ) : <p className={styles.empty}>{repliedOnly ? "No replies yet." : "No leads yet."}</p>}
      </>
    );
  }

  const abResults = campaign?.steps.some((step) => step.type === "message" && stepHasVariant(step))
    ? buildAbResults(enrollments, campaign.id, new Set(leads.filter((lead) => stageOf(lead) >= STAGE_REPLIED).map((lead) => lead.id)))
    : undefined;
  return (
    <>
      <h2>All-time results</h2>
      <Facts>
        <Fact label={agent.mode === "outreach" ? "Leads" : "Leads found"}>{leads.length} <small>{foundThisWeek} in the last 7 days</small></Fact>
        {!agent.leadsOnly && (
          <>
            <Fact label="Contacted">{contacted} {leads.length > 0 && <small>{percent(contacted, leads.length)} of leads</small>}</Fact>
            <Fact label="Accepted">{accepted} {contacted > 0 && <small>{percent(accepted, contacted)} of those contacted</small>}</Fact>
            <Fact label="Messaged">{messaged} {leads.length > 0 && <small>{percent(messaged, leads.length)} of leads</small>}</Fact>
            <Fact label="Replied">{replied} {messaged > 0 && <small>{percent(replied, messaged)} of those messaged</small>}</Fact>
          </>
        )}
      </Facts>
      {abResults && (
        <details className={styles.disclosure}>
          <summary>A/B test results</summary>
          <AbTestTable results={abResults} />
        </details>
      )}
    </>
  );
}

function LeadFinding({ agent, open }: { agent: Agent; open: boolean }) {
  const { filters, signalSources } = agent;
  const chipGroups = [
    { label: "Job titles", items: filters?.titles ?? [] },
    { label: "Industries", items: filters?.industries ?? [] },
    { label: "Locations", items: filters?.locations ?? [] },
    { label: "Keywords", items: filters?.keywords ?? [] },
    {
      label: "Intent signals",
      items: agentSignalTriggers(agent).map((trigger) => INTENT_SIGNAL_LABELS[trigger]),
    },
    { label: "Hiring for", items: signalSources?.hiringRoles ?? [] },
    { label: "Words in their posts", items: signalSources?.keywords ?? [] },
    { label: "Competitor pages", items: (signalSources?.competitorUrls ?? []).map(shortUrl) },
    { label: "Founder pages", items: (signalSources?.founderUrls ?? []).map(shortUrl) },
  ].filter((group) => group.items.length);

  return chipGroups.length ? (
    <details className={styles.disclosure} open={open}>
      <summary>Search criteria</summary>
      <Facts>
        {chipGroups.map((group) => <Fact key={group.label} label={group.label}>{group.items.join(", ")}</Fact>)}
      </Facts>
    </details>
  ) : null;
}

function Outreach({ agent, campaign }: { agent: Agent; campaign?: Campaign }) {
  if (!campaign) {
    return <More href={`/agents/new?id=${agent.id}`}>Set up outreach</More>;
  }
  return (
    <>
      <div className={styles.bar}>
        <Link className={styles.more} href={`/campaigns/${campaign.id}`}>{campaign.name}</Link>
        <small>{CAMPAIGN_STATUS_LABEL[campaign.status]}</small>
      </div>
      <StepTimeline steps={campaign.steps} />
      <Facts>
        <Fact label="Send hours">{SEND_WINDOW_LABEL[campaign.sendWindow ?? "always"]}</Fact>
        {campaign.replyHandling && <Fact label="Replies">{REPLY_HANDLING_LABEL[campaign.replyHandling]}</Fact>}
      </Facts>
    </>
  );
}

// Reply rate per version of the A/B-tested messages. Leads only count once a
// tested message was actually sent to them.
function AbTestTable({ results }: { results: AbResults }) {
  return (
    <div className="flex flex-col gap-2">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-[var(--md-sys-color-on-surface-variant)]">
            <th className="py-1 font-medium">Version</th>
            <th className="py-1 font-medium">Sent</th>
            <th className="py-1 font-medium">Replied</th>
            <th className="py-1 font-medium">Reply rate</th>
          </tr>
        </thead>
        <tbody>
          {(["A", "B"] as const).map((side) => (
            <tr key={side} className="border-t border-[var(--md-sys-color-outline-variant)] text-[var(--md-sys-color-on-surface)]">
              <td className="py-1.5 font-semibold">{side}</td>
              <td className="py-1.5">{results[side].sent}</td>
              <td className="py-1.5">{results[side].replied}</td>
              <td className="py-1.5">{results[side].replyRate === null ? "-" : `${results[side].replyRate}%`}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {results.A.sent + results.B.sent < 40 ? (
        <p className="text-xs text-[var(--md-sys-color-on-surface-variant)]">
          Too few sends to call a winner yet. Wait for at least 20 on each side.
        </p>
      ) : null}
    </div>
  );
}

// Wait steps fold into the step after them as "1 day later", so the list reads
// as what gets sent and when.
function StepTimeline({ steps }: { steps: CampaignStep[] }) {
  const sent: { id: string; title: string; detail: string; after: number }[] = [];
  let waited = 0;
  let messages = 0;
  for (const step of steps) {
    if (step.type === "wait") {
      waited += step.delayMinutes;
      continue;
    }
    if (step.type === "connect") {
      sent.push({
        id: step.id,
        title: "Connection request",
        detail: step.aiNote ? "With an AI-written note" : step.includeNote ? "With a note" : "No note",
        after: waited,
      });
    } else {
      messages += 1;
      sent.push({
        id: step.id,
        title: `Message ${messages}`,
        detail: stepHasVariant(step)
          ? "A/B test"
          : step.messageTemplate.trim()
            ? "Your template"
            : "AI writes it when it's due",
        after: waited,
      });
    }
    waited = 0;
  }
  if (!sent.length) return <p className="text-sm text-[var(--md-sys-color-on-surface-variant)]">No steps yet.</p>;

  return (
    <ol className="flex flex-col">
      {sent.map((step, index) => (
        <li key={step.id} className="flex gap-3">
          <div className="flex flex-col items-center">
            <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full border border-[var(--md-sys-color-outline-variant)] text-[11px] font-semibold text-[var(--md-sys-color-on-surface)]">
              {index + 1}
            </span>
            {index < sent.length - 1 ? <span className="w-px flex-1 bg-[var(--md-sys-color-outline-variant)]" aria-hidden="true" /> : null}
          </div>
          <div className={`min-w-0 flex-1 ${index < sent.length - 1 ? "pb-4" : ""}`}>
            <p className="text-sm font-medium leading-6 text-[var(--md-sys-color-on-surface)]">{step.title}</p>
            <p className="text-xs text-[var(--md-sys-color-on-surface-variant)]">
              {index === 0 ? "First step" : step.after ? `${durationLabel(step.after)} later` : "No delay"} · {step.detail}
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}


// Same counting as the agent card: a lead's stage is the furthest of its own
// status and any of its enrollments. Leads-only agents never send, so their
// leads read as not contacted even if a shared-group enrollment points at them.
function leadStages(agent: Agent, enrollments: CampaignEnrollmentPreview[]) {
  const enrollmentStage = new Map<string, number>();
  for (const enrollment of enrollments) {
    enrollmentStage.set(
      enrollment.leadId,
      Math.max(
        enrollmentStage.get(enrollment.leadId) ?? 0,
        enrollmentProgressStage(enrollment.status, enrollment.connectionSentAt),
      ),
    );
  }
  return (lead: Lead) =>
    agent.leadsOnly ? 0 : Math.max(leadStage(lead.outreachStatus), enrollmentStage.get(lead.id) ?? 0);
}

// The campaign holding most of the agent's leads, a running one first. Falls
// back to the campaign on the agent's group before anyone is enrolled.
function contactingCampaign(agent: Agent, campaigns: Campaign[], agentEnrollments: { campaignId: string }[]) {
  const enrolled = new Map<string, number>();
  for (const { campaignId } of agentEnrollments) enrolled.set(campaignId, (enrolled.get(campaignId) ?? 0) + 1);
  const ranked = (list: Campaign[]) =>
    [...list].sort(
      (a, b) =>
        Number(b.status === "active") - Number(a.status === "active") ||
        (enrolled.get(b.id) ?? 0) - (enrolled.get(a.id) ?? 0),
    )[0];
  return ranked(campaigns.filter((campaign) => enrolled.has(campaign.id)))
    ?? ranked(campaigns.filter((campaign) => campaign.groupId === agent.targetGroupId));
}

// Discovery runs once a day at the wall-clock time the agent was created
// (runAnchorAt), or at the legacy runAtHour on older agents.
function searchSchedule(agent: Agent, timezone?: string) {
  if (agent.runAnchorAt) {
    return `Every day at ${formatZonedDate(agent.runAnchorAt, timezone, { hour: "numeric", minute: "2-digit" })}`;
  }
  if (typeof agent.runAtHour === "number") {
    const hour = agent.runAtHour % 12 || 12;
    return `Every day at ${hour}:00 ${agent.runAtHour < 12 ? "AM" : "PM"}`;
  }
  return "Once a day";
}

function durationLabel(minutes: number) {
  if (minutes >= 1440 && minutes % 1440 === 0) {
    const days = minutes / 1440;
    return `${days} ${days === 1 ? "day" : "days"}`;
  }
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${minutes} min`;
}

function shortUrl(url: string) {
  return url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
}

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function Facts({ children }: { children: ReactNode }) {
  return <dl className={styles.facts}>{children}</dl>;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}
