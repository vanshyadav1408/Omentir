import { describe, expect, test } from "bun:test";
import { agentIsOn, agentModeLabel, describeAgentStatus, type AgentStatusFacts } from "./agent-status";

const NOW = Date.parse("2026-09-25T10:00:00.000Z");
const formatAt = (iso: string) => `<${iso}>`;
const options = { subscriptionActive: true, nowMs: NOW, formatAt };

const sending: AgentStatusFacts = {
  agentStatus: "active",
  leadsOnly: false,
  findsLeads: true,
  nextRunAt: "2026-09-26T08:00:00.000Z",
  accountConnected: true,
  automationPaused: false,
  outreachOff: false,
  campaignStatus: "active",
  nextSend: { kind: "invite", at: "2026-09-25T14:40:00.000Z" },
  awaitingAcceptance: 0,
};

describe("describeAgentStatus", () => {
  test("a lapsed subscription says so, because the tick skips these agents without logging anything", () => {
    // This is how both July customers went quiet: the agent looked active and
    // simply stopped. The plan check has to beat every other state.
    const line = describeAgentStatus(sending, { ...options, subscriptionActive: false });
    expect(line.tone).toBe("stopped");
    expect(line.text).toContain("subscription ended");
  });

  test("a healthy agent names its next send and when, so the user can see it is working", () => {
    const line = describeAgentStatus(sending, options);
    expect(line).toEqual({
      tone: "active",
      label: "Sending",
      text: "Next invite <2026-09-25T14:40:00.000Z>.",
    });
  });

  test("a send already due reads as going out now, not a timestamp in the past", () => {
    const line = describeAgentStatus(
      { ...sending, nextSend: { kind: "message", at: "2026-09-25T09:58:00.000Z" } },
      options,
    );
    expect(line.text).toBe("Next message is going out now.");
  });

  test("invites parked by the LinkedIn breaker read as a LinkedIn limit with its end time", () => {
    // Parked invites carry the breaker's end as their time. Showing only that
    // time made a 2-day pause look like a normal schedule.
    const line = describeAgentStatus(
      {
        ...sending,
        inviteLimitUntil: "2026-09-27T08:00:00.000Z",
        nextSend: { kind: "invite", at: "2026-09-27T08:00:00.000Z" },
      },
      options,
    );
    expect(line.tone).toBe("paused");
    expect(line.text).toBe(
      "LinkedIn limited invites from this account. Invites resume <2026-09-27T08:00:00.000Z>.",
    );
  });

  test("messages still flowing under an invite breaker keep the agent active but mention the limit", () => {
    const line = describeAgentStatus(
      {
        ...sending,
        inviteLimitUntil: "2026-09-27T08:00:00.000Z",
        nextSend: { kind: "reply", at: "2026-09-25T11:00:00.000Z" },
      },
      options,
    );
    expect(line.tone).toBe("active");
    expect(line.text).toContain("Next reply <2026-09-25T11:00:00.000Z>.");
    expect(line.text).toContain("paused by LinkedIn");
  });

  test("a paused campaign under an active agent is called out, since it never reaches the Actions page", () => {
    const line = describeAgentStatus({ ...sending, campaignStatus: "paused" }, options);
    expect(line.tone).toBe("paused");
    expect(line.text).toContain("Outreach is paused");
  });

  test("a disconnected LinkedIn account stops the agent and points to Settings", () => {
    const line = describeAgentStatus({ ...sending, accountConnected: false }, options);
    expect(line.tone).toBe("stopped");
    expect(line.text).toContain("Reconnect it in Settings");
  });

  test("the user's own pause wins over a disconnected account so the reason shown is the one they can undo first", () => {
    const line = describeAgentStatus(
      { ...sending, agentStatus: "paused", accountConnected: false },
      options,
    );
    expect(line.text).toContain("You paused this agent");
  });

  // Sends never depended on the search. "Stopped" sent owners looking for a
  // fault while their invites kept going out.
  test("a failed lead search does not hide that outreach goes on, and says when the search runs again", () => {
    const line = describeAgentStatus({ ...sending, agentStatus: "error" }, options);
    expect(line).toEqual({
      tone: "active",
      label: "Sending",
      text: "Next invite <2026-09-25T14:40:00.000Z>. The last lead search failed. Next lead search <2026-09-26T08:00:00.000Z>.",
    });
  });

  test("a failed lead search is named in every state an agent with outreach can be in", () => {
    const error = { ...sending, agentStatus: "error" as const };
    const states: AgentStatusFacts[] = [
      { ...error, inviteLimitUntil: "2026-09-27T08:00:00.000Z" },
      { ...error, inviteLimitUntil: "2026-09-27T08:00:00.000Z", nextSend: { kind: "reply", at: sending.nextSend!.at } },
      { ...error, nextSend: undefined, awaitingAcceptance: 2 },
      { ...error, nextSend: undefined },
      { ...error, outreachOff: true },
      { ...error, campaignStatus: "paused" },
      { ...error, campaignStatus: undefined },
      { ...error, leadsOnly: true },
    ];
    for (const state of states) {
      const healthy = describeAgentStatus({ ...state, agentStatus: "active", nextRunAt: undefined }, options);
      const failed = describeAgentStatus(state, options);
      expect(failed.text).toBe(
        `${healthy.text} The last lead search failed. Next lead search <2026-09-26T08:00:00.000Z>.`,
      );
    }
  });

  test("an agent that only finds leads is not shown as fine while its search fails", () => {
    const line = describeAgentStatus({ ...sending, agentStatus: "error", leadsOnly: true }, options);
    expect(line.tone).toBe("waiting");
  });

  test("a disconnected LinkedIn account is the reason shown, not the lead search it made fail", () => {
    const line = describeAgentStatus({ ...sending, agentStatus: "error", accountConnected: false }, options);
    expect(line.text).toBe("Your LinkedIn account is disconnected. Reconnect it in Settings to keep going.");
  });

  test("invites waiting on acceptance explain why nothing is scheduled instead of looking idle", () => {
    const line = describeAgentStatus(
      { ...sending, nextSend: undefined, awaitingAcceptance: 1 },
      options,
    );
    expect(line.tone).toBe("waiting");
    expect(line.text).toContain("1 invite is waiting to be accepted");
    expect(line.text).toContain("Next lead search <2026-09-26T08:00:00.000Z>.");
  });

  test("an agent that has found nobody yet does not say everyone was contacted", () => {
    // Right after launch the card read "Everyone found so far has been
    // contacted. Next lead search today at 11:28 AM", with the time in the past.
    const quiet = { ...sending, nextSend: undefined, nextRunAt: "2026-09-25T09:59:00.000Z" };
    expect(describeAgentStatus({ ...quiet, hasLeads: false }, options).text).toBe(
      "No leads yet. Next lead search is about to start.",
    );
    expect(describeAgentStatus({ ...quiet, hasLeads: true }, options).text).toBe(
      "Everyone found so far has been contacted. Next lead search is about to start.",
    );
    // An outreach agent on an empty list said the same.
    expect(describeAgentStatus({ ...quiet, findsLeads: false, hasLeads: false }, options).text).toBe(
      "No leads yet. Add leads to start sending.",
    );
  });

  test("LinkedIn's monthly search limit is named as the reason few leads arrive", () => {
    // A free LinkedIn account then sees about three people per search until the
    // month ends. Nothing said so, and it looked as if Omentir had stopped.
    const limited = { ...sending, nextSend: undefined, searchProblem: "limited" as const };
    for (const facts of [limited, { ...limited, leadsOnly: true }, { ...limited, awaitingAcceptance: 3 }]) {
      expect(describeAgentStatus(facts, options).text).toContain("LinkedIn's monthly search limit is reached");
    }
    expect(describeAgentStatus({ ...limited, findsLeads: false }, options).text).not.toContain("search limit");
  });

  test("a paused search or an empty one is named too", () => {
    const quiet = { ...sending, nextSend: undefined };
    expect(describeAgentStatus({ ...quiet, searchProblem: "paused" }, options).text).toContain("LinkedIn has paused search");
    expect(describeAgentStatus({ ...quiet, searchProblem: "empty" }, options).text).toContain("Try other job titles or locations");
    expect(describeAgentStatus(quiet, options).text).not.toContain("LinkedIn");
  });

  test("a provider failure explains zero leads without asking the owner to change good filters", () => {
    for (const searchProblem of ["failed", "scoring"] as const) {
      const facts = { ...sending, searchProblem };
      const quiet = describeAgentStatus({ ...facts, nextSend: undefined, hasLeads: false }, options);
      expect(quiet.text).toContain(searchProblem === "failed" ? "LinkedIn search failed" : "couldn't score");
      expect(quiet.text).not.toContain("Try other job titles");
      // Already queued invites go ahead, even while discovery is down.
      expect(describeAgentStatus(facts, options).text).toContain("Next invite");
      expect(describeAgentStatus({ ...facts, leadsOnly: true }, options).tone).toBe("waiting");
    }
  });

  test("a competitor link LinkedIn has no page for is named, so the user can replace it", () => {
    // An agent watched three dead links for days and only said it found 0 leads.
    const line = (...deadLinks: string[]) =>
      describeAgentStatus({ ...sending, leadsOnly: true, nextSend: undefined, deadLinks }, options).text;
    expect(line("https://www.linkedin.com/company/gone")).toContain(
      "LinkedIn has no page at linkedin.com/company/gone. Replace this link in Setup.",
    );
    expect(line("https://www.linkedin.com/company/a", "https://linkedin.com/in/b")).toContain(
      "linkedin.com/company/a, linkedin.com/in/b. Replace these links in Setup.",
    );
    expect(line()).not.toContain("no page");
  });

  test("a leads-only agent never claims it will contact anyone", () => {
    const line = describeAgentStatus(
      { ...sending, leadsOnly: true, nextSend: { kind: "invite", at: sending.nextSend!.at } },
      options,
    );
    expect(line.text).toContain("never contacts them");
    expect(line.text).not.toContain("invite");
  });

  test("outreach switched off for the workspace beats an active campaign with a send lined up", () => {
    // The workspace switch overrides every agent and campaign. A card that
    // still said "Next invite at 2:40" would promise a send that cannot
    // happen, which is the silent stall this line exists to prevent.
    const line = describeAgentStatus({ ...sending, outreachOff: true }, options);
    expect(line.tone).toBe("paused");
    expect(line.label).toBe("Outreach off");
    expect(line.text).toContain("Outreach is off for this workspace");
    expect(line.text).not.toContain("Next invite");
    // Lead finding is not outreach, so the agent keeps searching and says so.
    expect(line.text).toContain("still finds leads");
    expect(line.text).toContain("Next lead search <2026-09-26T08:00:00.000Z>.");
  });

  test("the outreach switch does not relabel an agent that never contacts anyone", () => {
    const line = describeAgentStatus({ ...sending, outreachOff: true, leadsOnly: true }, options);
    expect(line.text).toContain("never contacts them");
  });

  test("an outreach-only agent with an empty queue asks for more leads rather than promising a search", () => {
    const line = describeAgentStatus(
      { ...sending, findsLeads: false, nextSend: undefined },
      options,
    );
    expect(line.label).toBe("Idle");
    expect(line.text).not.toContain("lead search");
  });
});

describe("agentIsOn", () => {
  // The tick keeps sending for an agent whose search failed. The first press of
  // the switch used to resume it, so an owner who wanted it quiet saw it go on.
  test("an agent whose lead search failed is on, so one press of the switch pauses it", () => {
    expect(agentIsOn("error")).toBe(true);
    expect(agentIsOn("active")).toBe(true);
    expect(agentIsOn("running")).toBe(true);
    expect(agentIsOn("paused")).toBe(false);
  });
});

// An Intent Signals agent is stored with the same mode as a normal lead
// finder. Without its own label the Agents list cannot show which agents only
// message people who showed a signal.
describe("agentModeLabel", () => {
  test("an agent with ticked signals is an Intent Signals agent", () => {
    expect(agentModeLabel({ mode: "signals", signalSources: { triggers: ["funding"] } as never })).toBe(
      "Intent Signals",
    );
  });

  test("an agent without signals keeps the label it always had", () => {
    expect(agentModeLabel({ mode: "signals" })).toBe("Leads + outreach");
    expect(agentModeLabel({ mode: "signals", signalSources: { triggers: [] } as never })).toBe("Leads + outreach");
    expect(agentModeLabel({ mode: "signals", leadsOnly: true })).toBe("Leads Only");
  });

  // Steal Customers also carries competitor pages. Stray signal names on it
  // must not rename it.
  test("Steal Customers stays Steal Customers", () => {
    expect(
      agentModeLabel({ mode: "steal_customers", signalSources: { triggers: ["funding"] } as never }),
    ).toBe("Steal Customers");
  });
});
