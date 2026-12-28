// One sentence per agent card saying what the agent is doing right now and, if
// nothing is moving, why. Both customers who cancelled in July had agents that
// had stopped sending days earlier with nothing on screen to say so; every
// silent path the automation has (lapsed plan, paused campaign, invite breaker,
// disconnected account, empty queue) must land on a line here.
//
// The server gathers the facts (src/lib/server/agent-status.ts); the sentence is
// built where it renders, with times in the workspace's zone.

import { formatZonedDate, zonedDayKey } from "@/lib/time-zone";
import type { Agent } from "@/lib/server/types";
import { agentSignalTriggers } from "@/lib/intent-signals";

export type AgentSendKind = "invite" | "message" | "reply";

export type AgentStatusFacts = {
  agentStatus: "active" | "paused" | "running" | "error";
  leadsOnly: boolean;
  // False for outreach-only agents, which never run a lead search.
  findsLeads: boolean;
  nextRunAt?: string;
  // Why the last search found few or no leads.
  searchProblem?: Agent["searchProblem"];
  deadLinks?: string[];
  // Leads found by this agent, or the list it uses for outreach only.
  hasLeads?: boolean;
  // The LinkedIn account the agent's outreach would send from is connected.
  accountConnected: boolean;
  // Either the server or this workspace has stopped all automation.
  automationPaused: boolean;
  automationMode?: "disabled" | "dry-run";
  // The user's own switch for the workspace (Settings and the Workspace page).
  // Stops sends only: agents keep finding leads.
  outreachOff: boolean;
  // The campaign on the agent's lead group, if any. Groups are shared, so this
  // is the sequence that contacts the agent's leads.
  campaignStatus?: "draft" | "active" | "paused";
  // Active LinkedIn invite breaker on the sending account.
  inviteLimitUntil?: string;
  nextSend?: { kind: AgentSendKind; at: string };
  // Invites sent and not yet accepted. Their follow-ups wait on LinkedIn, not
  // on a clock, so they never show up as a next send.
  awaitingAcceptance: number;
};

export type AgentStatusTone = "active" | "waiting" | "paused" | "stopped";

export type AgentStatusLine = {
  tone: AgentStatusTone;
  label: string;
  text: string;
};

const SEND_NOUN: Record<AgentSendKind, string> = {
  invite: "invite",
  message: "message",
  reply: "reply",
};

const SEARCH_PROBLEM: Record<NonNullable<Agent["searchProblem"]>, string> = {
  limited: "LinkedIn's monthly search limit is reached, so expect few new leads until next month.",
  paused: "LinkedIn has paused search on your account for now.",
  empty: "LinkedIn showed nobody in the last search. Try other job titles or locations.",
  failed: "A LinkedIn search failed.",
  scoring: "Omentir couldn't score leads during the last search.",
};

// Anything due within this window reads as "going out now": the tick runs every
// few minutes, so an exact minute would be false precision.
const DUE_NOW_MS = 5 * 60 * 1000;

export function describeAgentStatus(
  facts: AgentStatusFacts,
  options: {
    subscriptionActive: boolean;
    nowMs: number;
    formatAt: (iso: string) => string;
  },
): AgentStatusLine {
  const { formatAt, nowMs } = options;
  // Due already: a new agent, or a search the next tick picks up.
  const due = Boolean(facts.nextRunAt) && Date.parse(facts.nextRunAt!) <= nowMs;
  const nextSearch =
    facts.findsLeads && facts.nextRunAt
      ? ` Next lead search ${due ? "is about to start" : formatAt(facts.nextRunAt)}.` +
        (facts.searchProblem ? ` ${SEARCH_PROBLEM[facts.searchProblem]}` : "") +
        (facts.deadLinks?.length
          ? ` LinkedIn has no page at ${facts.deadLinks.map((url) => url.replace(/^https?:\/\/(www\.)?/, "")).join(", ")}. Replace ${facts.deadLinks.length > 1 ? "these links" : "this link"} in Setup.`
          : "")
      : "";
  // Sends do not depend on the search, and a failed one runs again by itself,
  // so it is only a note behind the line the agent would get without it.
  const searchFailed =
    facts.findsLeads && facts.agentStatus === "error" ? ` The last lead search failed.${nextSearch}`
      : facts.searchProblem === "failed" || facts.searchProblem === "scoring" ? nextSearch : "";
  const searchNote = searchFailed || nextSearch;

  if (!options.subscriptionActive) {
    return {
      tone: "stopped",
      label: "Stopped",
      text: "Your subscription ended, so this agent is not finding or contacting anyone.",
    };
  }
  if (facts.automationMode === "disabled") {
    return { tone: "paused", label: "Paused", text: "Automation is disabled on this server." };
  }
  if (facts.automationMode === "dry-run") {
    return { tone: "paused", label: "Dry run", text: "Agents skip lead searches and outreach in dry run mode." };
  }
  if (facts.automationPaused) {
    return {
      tone: "paused",
      label: "Paused",
      text: "Omentir paused automation on this workspace. Nothing sends until support turns it back on.",
    };
  }
  if (facts.agentStatus === "paused") {
    return {
      tone: "paused",
      label: "Paused",
      text: "You paused this agent. Nothing sends until you turn it back on.",
    };
  }
  if (!facts.accountConnected) {
    return {
      tone: "stopped",
      label: "Stopped",
      text: "Your LinkedIn account is disconnected. Reconnect it in Settings to keep going.",
    };
  }
  if (facts.agentStatus === "running") {
    return { tone: "active", label: "Searching", text: "Looking for new leads right now." };
  }
  if (facts.leadsOnly) {
    return {
      tone: searchFailed ? "waiting" : "active",
      label: "Finding leads",
      text: `This agent only finds leads and never contacts them.${searchNote}`,
    };
  }
  // Settings beats the campaign: an active sequence with sends lined up still
  // contacts nobody while the switch is off, so this comes before every
  // campaign state below.
  if (facts.outreachOff) {
    return {
      tone: "paused",
      label: "Outreach off",
      text: facts.findsLeads
        ? `Outreach is off for this workspace, so nobody is being contacted. This agent still finds leads.${searchNote}`
        : "Outreach is off for this workspace, so nobody is being contacted.",
    };
  }
  if (!facts.campaignStatus || facts.campaignStatus === "draft") {
    return facts.findsLeads
      ? {
          tone: "waiting",
          label: "Finding leads",
          text: `No outreach is set up, so nobody gets contacted.${searchNote}`,
        }
      : {
          tone: "stopped",
          label: "Stopped",
          text: "No outreach sequence is attached to this agent.",
        };
  }
  if (facts.campaignStatus === "paused") {
    return {
      tone: "paused",
      label: "Paused",
      text: `Outreach is paused, so nobody is being contacted.${searchFailed}`,
    };
  }

  const next = facts.nextSend;
  const limit = facts.inviteLimitUntil;
  if (next) {
    const noun = SEND_NOUN[next.kind];
    // Parked invites sleep until the breaker ends, so their time is the
    // breaker's end. Saying "LinkedIn limit" is the part the user needs.
    if (next.kind === "invite" && limit) {
      return {
        tone: "paused",
        label: "Paused",
        text: `LinkedIn limited invites from this account. Invites resume ${formatAt(limit)}.${searchFailed}`,
      };
    }
    const when =
      Date.parse(next.at) - nowMs <= DUE_NOW_MS ? "is going out now" : formatAt(next.at);
    const limitNote = limit ? ` Invites are paused by LinkedIn until ${formatAt(limit)}.` : "";
    return { tone: "active", label: "Sending", text: `Next ${noun} ${when}.${limitNote}${searchFailed}` };
  }

  if (facts.awaitingAcceptance > 0) {
    const count = facts.awaitingAcceptance;
    return {
      tone: "waiting",
      label: "Waiting",
      text: `${count} ${count === 1 ? "invite is" : "invites are"} waiting to be accepted. Follow-ups go out when people accept.${searchNote}`,
    };
  }
  return facts.findsLeads
    ? {
        tone: "waiting",
        label: "Waiting",
        text: `${facts.hasLeads === false ? "No leads yet." : "Everyone found so far has been contacted."}${searchNote}`,
      }
    : {
        tone: "waiting",
        label: "Idle",
        text:
          facts.hasLeads === false
            ? "No leads yet. Add leads to start sending."
            : "Everyone in this lead group has been contacted. Add leads to keep sending.",
      };
}

// An agent whose last search failed goes on sending, so it is on: one press of
// its switch must pause it.
export function agentIsOn(status: Agent["status"]) {
  return status !== "paused";
}

// "in 25 min", "today at 3:40 PM", "tomorrow at 8:00 AM", "Tue at 9:40 AM",
// "Oct 3 at 9:40 AM", all on the workspace's clock.
export function formatStatusTime(iso: string, timeZone: string | undefined, nowMs: number) {
  const diffMs = Date.parse(iso) - nowMs;
  if (diffMs > 0 && diffMs < 60 * 60 * 1000) {
    return `in ${Math.max(1, Math.round(diffMs / 60000))} min`;
  }
  const time = formatZonedDate(iso, timeZone, { hour: "numeric", minute: "2-digit" });
  const day = zonedDayKey(iso, timeZone);
  if (day === zonedDayKey(nowMs, timeZone)) return `today at ${time}`;
  if (day === zonedDayKey(nowMs + 24 * 60 * 60 * 1000, timeZone)) return `tomorrow at ${time}`;
  const dayLabel =
    diffMs > 0 && diffMs < 6 * 24 * 60 * 60 * 1000
      ? formatZonedDate(iso, timeZone, { weekday: "short" })
      : formatZonedDate(iso, timeZone, { month: "short", day: "numeric" });
  return `${dayLabel} at ${time}`;
}

export function agentModeLabel(agent: Pick<Agent, "mode" | "leadsOnly" | "signalSources">) {
  if (agent.mode === "steal_customers") return "Steal Customers";
  if (agent.mode === "outreach") return "Outreach Only";
  // Stored as "signals" too: the ticked signals are what set it apart.
  if (agentSignalTriggers(agent).length) return "Intent Signals";
  // Leads-only agents are stored as "signals" like full agents, so without this
  // there is no way to see which ones are barred from outreach.
  if (agent.leadsOnly) return "Leads Only";
  if (agent.mode === "signals") return "Leads + outreach";
  if (agent.mode === "filters") return "Filters";
  return "Prompt";
}
