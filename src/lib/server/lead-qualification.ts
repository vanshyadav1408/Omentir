import "server-only";

import { createHash } from "crypto";
import { companySizeFits, requestedCompanySize } from "../company-size";
import { consumeLeadCheck } from "./data";
import { claimWorkspaceLead } from "./workspace-lead-history";
import { expandedTargetTitles, matchesTargetTitle } from "./ai";
import { intentProduct, intentQuestions, scoreIntent, type IntentEvidence } from "./intent-scoring";
import {
  buildLeadFitQuestions,
  leadFitFromAnswers,
  type JevAnswers,
  type LeadFitBasis,
} from "./lead-fit";
import type { Agent, Lead, ProductProfile } from "./types";

// Lead qualification runs on Typesafe's Jev decision model. Claude only writes
// messages; it has no say in whether a lead is eligible.
const TYPESAFE_URL = "https://api.typesafe.ai/v1/systemone";
const JEV_MODEL = "jev-latest";
const JEV_ATTEMPTS = 3;
const JEV_ATTEMPT_TIMEOUT_MS = 15_000;

// Jev calls per workspace per local day, shared out among its agents by
// getLeadCheckShare. Once an agent's part is spent, its search stops quietly.
export const DAILY_LEAD_FILTER_LIMIT = 300;

export class LeadFilterCapReached extends Error {
  constructor(agent: Agent) {
    super(`Agent ${agent.id} has no lead filter left for now.`);
    this.name = "LeadFilterCapReached";
  }
}

// How retrieveLinkedInCompanyEvidence starts the employer's line among the jobs.
const COMPANY_FACTS_PREFIX = "Current company: ";

let warnedMissingKey = false;

async function askJev(state: unknown, questions: Record<string, unknown>, apiKey: string) {
  for (let attempt = 0; ; attempt += 1) {
    let retryAfterMs = 1_000 * 2 ** attempt;
    try {
      const response = await fetch(TYPESAFE_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ state, model: JEV_MODEL, questions }),
        signal: AbortSignal.timeout(JEV_ATTEMPT_TIMEOUT_MS),
      });
      if (response.ok) {
        const body = (await response.json()) as { answers?: JevAnswers };
        return body.answers || {};
      }
      const detail = (await response.text()).slice(0, 300);
      // 429 rate limit and 529 overload are the documented retryable statuses.
      if (![429, 529].includes(response.status) && response.status < 500) {
        throw new Error(`Typesafe ${response.status}: ${detail}`);
      }
      const retryAfter = Number(response.headers.get("retry-after"));
      if (Number.isFinite(retryAfter) && retryAfter > 0) retryAfterMs = retryAfter * 1_000;
      if (attempt + 1 >= JEV_ATTEMPTS) throw new Error(`Typesafe ${response.status}: ${detail}`);
    } catch (error) {
      const retryable =
        error instanceof Error && (error.name === "TimeoutError" || error.name === "TypeError");
      if (!retryable || attempt + 1 >= JEV_ATTEMPTS) throw error;
    }
    console.error(`[jev] retrying after attempt ${attempt + 1}`);
    await new Promise((resolve) => setTimeout(resolve, Math.min(retryAfterMs, 8_000)));
  }
}

// Everything Jev is told except the lead, built once per agent. questionKey
// fingerprints it with the questions and model: a remembered rejection is only
// reused while the agent's request, the product profile, and the rubric are
// all unchanged.
export function leadQualificationContext(profile: ProductProfile | null, agent: Agent) {
  const targetTitles = expandedTargetTitles(agent, null);
  // An agent with no prompt or filters asks for "buyers of my product", so Jev
  // judges those leads against the product profile instead of an empty request.
  const hasAgentRequest = Boolean(
    agent.prompt?.trim() ||
      targetTitles.length ||
      agent.filters?.industries?.length ||
      agent.filters?.keywords?.length,
  );
  const basis: LeadFitBasis =
    agent.mode === "steal_customers" ? "steal" : hasAgentRequest || !profile ? "agent" : "product";

  const askLocation = basis === "agent" && !agent.filters.locations?.length;
  // Input tokens are the whole Jev bill, so Jev gets only what its questions
  // read. Against an agent's request the product only feeds the rival check,
  // which needs what the product is, not who buys it.
  const shared =
    basis === "agent"
      ? {
          agent_request: {
            // Who to leave out usually comes last, so a short cut drops it.
            prospect_definition: String(agent.prompt || "").slice(0, 1000),
            titles: agent.filters.titles,
            industries: agent.filters.industries,
            keywords: agent.filters.keywords,
          },
          sender_product: profile
            ? { companyName: profile.companyName, description: String(profile.description || "").slice(0, 120) }
            : null,
        }
      : {
          sender_product: profile
            ? {
                companyName: profile.companyName,
                description: String(profile.description || "").slice(0, 300),
                targetBuyers: (profile.targetBuyers || []).slice(0, 3),
                buyerTitles: (profile.buyerTitles || []).slice(0, 6),
                industries: (profile.industries || []).slice(0, 4),
              }
            : null,
          ...(basis === "steal" ? { agent_notes: agent.prompt } : {}),
        };
  const questions = buildLeadFitQuestions({ basis, hasProduct: Boolean(profile), askLocation });
  const questionKey = createHash("sha256")
    .update(JSON.stringify([JEV_MODEL, basis, shared, questions]))
    .digest("hex")
    .slice(0, 16);

  return { basis, targetTitles, shared, questions, questionKey };
}

export type LeadScore = {
  fitScore: number;
  intent?: Lead["intent"];
  // Whether the signal justifies writing. Set only for signals agents.
  qualified?: boolean;
  signalIndex?: number;
  scoreReasons: string[];
  summary: string;
  // Present only on a real Jev verdict; see the return at the bottom.
  questionKey?: string;
  // Why there is no Jev verdict. "rule": a fixed rule refused this person and
  // will again. "processed": this workspace already has a verdict on them.
  // "unavailable": the service did not answer, which says nothing about them.
  unscored?: "rule" | "processed" | "unavailable";
};

export async function scoreLeadForProduct(
  lead: Partial<Lead>,
  profile: ProductProfile | null,
  agent: Agent,
  timezone: string | undefined,
  signals?: { evidence: IntentEvidence[]; roleChecked: boolean },
  // How many of the workspace's lead filters this agent may use today.
  part = DAILY_LEAD_FILTER_LIMIT,
): Promise<LeadScore> {
  // Do not throw here: one missing config would mark every discovery agent Error
  // after the first candidate. Callers treat a low score as "skip this lead".
  const apiKey = process.env.TYPESAFE_API_KEY?.trim();
  if (!apiKey) {
    if (!warnedMissingKey) {
      warnedMissingKey = true;
      console.error("[jev] TYPESAFE_API_KEY is not set; every lead will be skipped as unqualified.");
    }
    return {
      fitScore: 40,
      scoreReasons: ["Lead scoring is unavailable without a Typesafe API key."],
      summary: lead.summary || "",
      unscored: "unavailable",
    };
  }

  // Only a missing title is unscorable. A missing company is common when the
  // profile-view budget blocked enrichment and the lead only carries search
  // data - those must still be judged on title + signal context, otherwise
  // budget exhaustion silently zeroes daily lead discovery.
  if (!lead.title?.trim()) {
    return {
      fitScore: 45,
      scoreReasons: ["The profile carries no current job title to judge fit from."],
      summary: lead.summary || "",
      unscored: "rule",
    };
  }

  if (
    profile?.companyName?.trim() &&
    lead.company?.trim().toLowerCase() === profile.companyName.trim().toLowerCase()
  ) {
    return {
      fitScore: 0,
      scoreReasons: ["The lead works at the product company."],
      summary: lead.summary || "",
      unscored: "rule",
    };
  }

  // A lead can already carry another agent's score and source attribution.
  // Those are conclusions, not profile evidence, and must not influence a new
  // agent's qualification decision.
  const scoringLead = { ...lead };
  delete scoringLead.fitScore;
  delete scoringLead.scoreReasons;
  delete scoringLead.sourceAgentId;
  delete scoringLead.groupIds;
  delete scoringLead.outreachStatus;

  const context = leadQualificationContext(profile, agent);
  const { targetTitles } = context;
  // Explicit titles are a hard gate. The workspace product vocabulary must not
  // make an unrelated persona look relevant to a narrowly configured agent.
  // Steal customers has no title ICP: commenters are filtered only by product fit.
  if (
    agent.mode !== "steal_customers" &&
    targetTitles.length &&
    !matchesTargetTitle(lead.title || "", targetTitles)
  ) {
    return {
      fitScore: 40,
      scoreReasons: ["The lead's current role does not match the agent's requested roles."],
      summary: lead.summary || "",
      unscored: "rule",
    };
  }

  // A company with no known size is left to Jev, like an unknown location.
  const size = agent.mode === "steal_customers"
    ? null
    : requestedCompanySize([agent.prompt, ...agent.filters.keywords]);
  const profileJobs = scoringLead.profileContext?.experience || [];
  if (size && companySizeFits(size, [lead.summary, ...profileJobs].join(" ")) === false) {
    return {
      fitScore: 40,
      scoreReasons: [`The company is not in the requested ${size.min}-${size.max} employee range.`],
      summary: lead.summary || "",
      unscored: "rule",
    };
  }

  const fallback: LeadScore = {
    fitScore: 40,
    scoreReasons: ["The lead could not be scored."],
    summary: lead.summary || "",
    unscored: "unavailable",
  };
  // withCompanyFacts puts the employer's LinkedIn page in front of the jobs.
  const companyFacts = profileJobs.find((entry) => entry.startsWith(COMPANY_FACTS_PREFIX));
  // The job at the company shown: a newer mentor seat or the job someone just
  // left would describe another role.
  const jobs = profileJobs.filter((entry) => entry !== companyFacts);
  const employer = lead.company?.trim().toLowerCase();
  const currentRole = employer ? jobs.find((entry) => entry.toLowerCase().includes(employer)) : jobs[0];

  // Jev reads only what the decision needs: unrelated profile detail costs it
  // accuracy, and state plus the longest question must fit in 32k tokens.
  const scoringLeadForModel = {
    name: scoringLead.name,
    title: scoringLead.title,
    company: scoringLead.company,
    location: scoringLead.location,
    summary: String(scoringLead.summary || "").slice(0, 300),
    // For thin profiles, how search found the person is the only role hint.
    leadReason: scoringLead.leadReason,
    // For engagement leads signalText repeats the comment and post below.
    ...(context.basis === "steal" && !scoringLead.engagementContext
      ? { signalText: String(scoringLead.signalText || "").slice(0, 300) }
      : {}),
    // Against an agent's request the summary and current role carry the job
    // title; About usually repeats them. Product and steal fit can hinge on a
    // situation ("open to work") that lives in About or past roles.
    ...(context.basis === "agent"
      ? {
          about: scoringLead.summary?.trim()
            ? undefined
            : String(scoringLead.profileContext?.about || "").slice(0, 200) || undefined,
          currentRole: currentRole?.slice(0, 150),
          companyFacts: companyFacts?.slice(0, 200),
        }
      : {
          about: String(scoringLead.profileContext?.about || "").slice(0, 300) || undefined,
          experience: profileJobs.slice(0, 3).map((entry) => String(entry).slice(0, 150)),
        }),
    engagementContext: scoringLead.engagementContext
      ? {
          kind: scoringLead.engagementContext.kind,
          sourceLabel: scoringLead.engagementContext.sourceLabel,
          postText: String(scoringLead.engagementContext.postText || "").slice(0, 300),
          commentText: String(scoringLead.engagementContext.commentText || "").slice(0, 300),
        }
      : undefined,
  };
  const state = {
    lead: scoringLeadForModel,
    ...context.shared,
    ...(signals ? {
      sender_product: intentProduct(profile),
      signals: Object.fromEntries(signals.evidence.map(({ type, fact, passage }, i) =>
        [`s${i}`, { type, fact, passage }],
      )),
    } : {}),
  };
  const questions = signals
    ? { ...context.questions, ...intentQuestions(signals.evidence) }
    : context.questions;

  const finish = await claimWorkspaceLead(agent.workspaceId, lead);
  if (!finish) {
    return {
      fitScore: 0,
      scoreReasons: ["Already processed in this workspace."],
      summary: fallback.summary,
      unscored: "processed",
    };
  }
  try {
    if (!(await consumeLeadCheck(agent, DAILY_LEAD_FILTER_LIMIT, part, timezone))) {
      throw new LeadFilterCapReached(agent);
    }
    const answers = await askJev(state, questions, apiKey);
    const verdict = leadFitFromAnswers(answers, context.basis);
    const assessment = signals ? scoreIntent(answers, signals.evidence, signals.roleChecked, Date.now()) : undefined;
    // Weak evidence today must not blacklist this person for a different event.
    await finish(!assessment || assessment.qualified);
    // questionKey marks a real Jev verdict. Callers remember rejections only
    // when it is present, so an outage or a missing key never blacklists anyone.
    return {
      ...verdict,
      ...assessment,
      summary: fallback.summary,
      questionKey: context.questionKey,
    };
  } catch (error) {
    await finish(false);
    if (error instanceof LeadFilterCapReached) throw error;
    console.error(
      "[jev] scoreLeadForProduct failed:",
      error instanceof Error ? error.message : error,
    );
    return fallback;
  }
}
