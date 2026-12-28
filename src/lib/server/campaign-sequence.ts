import { z } from "zod";
import { MAX_WRITING_INSTRUCTIONS_CHARS } from "../agent-setup-defaults";
import { unknownPlaceholder, unknownPlaceholderMessage } from "./outreach-rules";
import type { CampaignStep, WritingRules } from "./types";

export const writingRulesSchema = z.object({
  writingInstructions: z.string().trim().max(MAX_WRITING_INSTRUCTIONS_CHARS).optional(),
  exampleMessages: z.array(z.string().trim().min(1).max(1000)).max(5).optional(),
  bannedPhrases: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  requireClosingQuestion: z.boolean().optional(),
}).strict();

export function replyRulesFromForm(formData: FormData) {
  const raw = formData.get("replyWritingRules");
  if (typeof raw !== "string") return undefined;
  try {
    return writingRulesSchema.parse(JSON.parse(raw));
  } catch {
    throw new Error("Check your AI reply instructions and examples.");
  }
}

// nextActionAt can point at a wait step that established the delay. The
// schedule should name the outreach after that wait without inventing a new time.
export function findNextScheduledStep(steps: CampaignStep[], currentStepIndex: number) {
  const index = findNextScheduledStepIndex(steps, currentStepIndex);
  const step = index === -1 ? undefined : steps[index];
  return step?.type === "wait" ? undefined : step;
}

export function findNextScheduledStepIndex(steps: CampaignStep[], currentStepIndex: number) {
  return steps.findIndex((step, index) => index >= currentStepIndex && step.type !== "wait");
}

export type CampaignSequenceAction = z.infer<typeof campaignSequenceActionSchema>;

const campaignSequenceActionSchema = z.object({
  id: z.string().optional(),
  kind: z.enum(["connect", "message", "follow"]).optional(),
  enabled: z.boolean().optional(),
  mode: z.enum(["ai", "manual"]).optional(),
  manualMessage: z.string().optional(),
  variantMessage: z.string().optional(),
  waitValue: z.coerce.number().finite().min(1).optional(),
  waitUnit: z.enum(["minutes", "hours", "days"]).optional(),
  includeNote: z.boolean().optional(),
  requireNote: z.boolean().optional(),
  ...writingRulesSchema.shape,
}).refine((action) => {
  const hasRules = Object.keys(writingRulesSchema.shape).some((key) => key in action);
  const note = action.kind === "connect" && action.includeNote && action.mode === "ai";
  if (action.requireNote && !note) return false;
  return !hasRules || (action.mode === "ai" && (action.kind !== "connect" || note));
}, "Use writing rules on AI messages or enabled AI notes. Only AI notes can be required.");

function stepRules(action: CampaignSequenceAction) {
  const rules: WritingRules = {};
  if (action.writingInstructions) rules.writingInstructions = action.writingInstructions;
  if (action.exampleMessages?.length) rules.exampleMessages = action.exampleMessages;
  if (action.bannedPhrases?.length) rules.bannedPhrases = action.bannedPhrases;
  if (action.requireClosingQuestion) rules.requireClosingQuestion = true;
  return Object.keys(rules).length ? { writingRules: rules } : {};
}

// Return editable actions so API clients can change one rule without losing
// the other steps, their IDs, or the waits between them.
export function campaignActionsFromSteps(steps: CampaignStep[]) {
  const actions: CampaignSequenceAction[] = [];
  let messages = 0;
  for (const [index, step] of steps.entries()) {
    if (step.type === "wait") continue;
    const before = steps[index - 1];
    const common = {
      id: step.id,
      ...(before?.type === "wait" ? { waitValue: before.delayMinutes, waitUnit: "minutes" as const } : {}),
      ...step.writingRules,
    };
    if (step.type === "connect") {
      actions.push({
        ...common, kind: "connect", includeNote: step.includeNote,
        ...(step.noteTemplate ? { mode: "manual", manualMessage: step.noteTemplate } : { mode: "ai" }),
        ...(step.requireNote ? { requireNote: true } : {}),
      });
    } else {
      actions.push({
        ...common, kind: messages++ ? "follow" : "message",
        ...(step.messageTemplate ? { mode: "manual", manualMessage: step.messageTemplate } : { mode: "ai" }),
        ...(step.variantTemplate ? { variantMessage: step.variantTemplate } : {}),
      });
    }
  }
  return actions;
}

function waitMinutesFromAction(action: CampaignSequenceAction) {
  const value = Math.max(1, Number(action.waitValue || 1));
  return action.waitUnit === "days" ? value * 24 * 60 : action.waitUnit === "minutes" ? value : value * 60;
}

// For the API and assistants. The app's form may hold a longer wait and has to
// be able to save it again.
export const outreachSequenceActionSchema = campaignSequenceActionSchema.refine(
  (action) => waitMinutesFromAction(action) <= 30 * 24 * 60,
  "A wait between steps can be 30 days at most.",
);

export function campaignStepsFromActions(actions: unknown): CampaignStep[] | null {
  const parsed = z.array(campaignSequenceActionSchema).min(1).max(20).safeParse(actions);
  if (!parsed.success) return null;

  const steps: CampaignStep[] = [];
  // People keep their place by id, so no two steps get the same one: not one
  // that came without an id, and not a copy of another step.
  const given = new Set(parsed.data.map((action) => action.id?.trim()));
  const used = new Set<string>();
  parsed.data
    .filter((action) => action.enabled !== false)
    .forEach((action, index) => {
      let id = action.id?.trim() || "";
      if (!id || used.has(id)) {
        id = `${action.kind || "step"}-${index}`;
        while (given.has(id) || used.has(id)) id += "-new";
      }
      used.add(id);
      if (index > 0) {
        steps.push({
          id: id === "first-message" && steps[0]?.id === "connect" && index === 1 ? "wait-after-approval" : `wait-${id}`,
          type: "wait",
          delayMinutes: waitMinutesFromAction(action),
        });
      }

      if (action.kind === "connect") {
        // Manual steps attach the note the user wrote. AI steps attach an
        // AI-written note only when the note was explicitly asked for;
        // otherwise the invite goes out bare.
        if (action.mode === "ai") {
          const aiNote = action.includeNote === true;
          steps.push({
            id,
            type: "connect",
            includeNote: aiNote,
            noteTemplate: "",
            ...(aiNote ? { aiNote: true, ...stepRules(action) } : {}),
            ...(action.requireNote ? { requireNote: true } : {}),
          });
          return;
        }
        const noteTemplate =
          action.includeNote === false ? "" : String(action.manualMessage || "").trim();
        steps.push({
          id,
          type: "connect",
          includeNote: Boolean(noteTemplate),
          noteTemplate,
        });
        return;
      }

      const variantTemplate =
        action.mode === "ai" ? "" : String(action.variantMessage || "").trim();
      steps.push({
        id,
        type: "message",
        messageTemplate:
          action.mode === "ai" ? "" : String(action.manualMessage || "").trim(),
        ...stepRules(action),
        ...(variantTemplate ? { variantTemplate } : {}),
      });
    });

  return steps.length ? steps : null;
}

export function sequenceHasManualCopy(steps: CampaignStep[]) {
  return steps.some((step) => {
    if (step.type === "connect") return step.includeNote && Boolean(step.noteTemplate.trim());
    if (step.type === "message") return Boolean(step.messageTemplate.trim());
    return false;
  });
}

export function parseCampaignSequence(value: FormDataEntryValue | null): CampaignStep[] | null {
  if (typeof value !== "string" || !value.trim()) return null;

  try {
    return campaignStepsFromActions(JSON.parse(value));
  } catch {
    return null;
  }
}

export function parseBasicCampaignFlow(
  formData: FormData,
  fallbackFirstMessageDelayMinutes: number,
) {
  const connectionNote = String(formData.get("connectionNote") || "").trim();
  const firstMessage = String(formData.get("firstMessage") || "").trim();
  const followUp = String(formData.get("followUpMessage") || "").trim();
  const useAiFirstMessage = formData.get("aiFirstMessage") === "on";
  const useAiFollowUp = formData.get("aiFollowUpMessage") === "on";
  const waitDays = Math.max(1, Number(formData.get("waitDays") || 0));
  const waitMinutes = Number.isFinite(waitDays)
    ? waitDays * 24 * 60
    : fallbackFirstMessageDelayMinutes;
  const steps: CampaignStep[] = [
    {
      id: "connect",
      type: "connect",
      includeNote: connectionNote.length > 0,
      noteTemplate: connectionNote,
    },
    {
      id: "wait-accepted",
      type: "wait",
      delayMinutes: waitMinutes,
    },
    {
      id: "first-message",
      type: "message",
      messageTemplate: useAiFirstMessage ? "" : firstMessage,
    },
  ];

  if (followUp || useAiFollowUp) {
    steps.push(
      { id: "wait-follow-up", type: "wait", delayMinutes: 24 * 60 },
      { id: "follow-up", type: "message", messageTemplate: useAiFollowUp ? "" : followUp },
    );
  }

  return steps;
}

// Default AI sequence used by the agent launch form and the Agent API/MCP when
// outreach is configured without a custom step list: connect (bare, or with an
// AI-written note when aiNote is set), then three AI-written messages with the
// same waits the UI seeds.
export function buildDefaultAiOutreachSteps(options?: {
  afterApprovalMinutes?: number;
  secondWaitMinutes?: number;
  thirdWaitMinutes?: number;
  aiNote?: boolean;
}): CampaignStep[] {
  const afterApprovalMinutes = Math.max(1, options?.afterApprovalMinutes ?? 15);
  const secondWaitMinutes = Math.max(1, options?.secondWaitMinutes ?? 18 * 60);
  const thirdWaitMinutes = Math.max(1, options?.thirdWaitMinutes ?? 30 * 60);
  return [
    {
      id: "connect",
      type: "connect",
      includeNote: Boolean(options?.aiNote),
      noteTemplate: "",
      ...(options?.aiNote ? { aiNote: true } : {}),
    },
    { id: "wait-after-approval", type: "wait", delayMinutes: afterApprovalMinutes },
    { id: "first-message", type: "message", messageTemplate: "" },
    { id: "wait-second-message", type: "wait", delayMinutes: secondWaitMinutes },
    { id: "second-message", type: "message", messageTemplate: "" },
    { id: "wait-third-message", type: "wait", delayMinutes: thirdWaitMinutes },
    { id: "third-message", type: "message", messageTemplate: "" },
  ];
}

const manualSequenceSchema = z.array(z.object({
  id: z.string().trim().min(1),
  kind: z.enum(["connect", "message"]),
  text: z.string().trim(),
  variant: z.string().trim(),
  waitMinutes: z.number().int().min(1),
})).min(1);

// Manual outreach means the user writes every message. An empty message step
// is AI-drafted at send time, so one is refused instead of sending text the
// user never wrote. Ids are the form's own, and a saved campaign comes back
// step for step, so saving an agent does not disturb the people in it.
function manualStepsFromForm(formData: FormData): CampaignStep[] {
  let actions: z.infer<typeof manualSequenceSchema>;
  try {
    actions = manualSequenceSchema.parse(JSON.parse(String(formData.get("manualSequence"))));
  } catch {
    throw new Error("Check your outreach steps.");
  }

  const steps: CampaignStep[] = [];
  for (const { id, kind, text, variant, waitMinutes } of actions) {
    if (steps.length) {
      const afterApproval = id === "first-message" && steps.length === 1 && steps[0].id === "connect";
      steps.push({ id: afterApproval ? "wait-after-approval" : `wait-${id}`, type: "wait", delayMinutes: waitMinutes });
    }
    if (kind === "connect") {
      steps.push({ id, type: "connect", includeNote: Boolean(text), noteTemplate: text });
      continue;
    }
    if (!text) throw new Error("Write every message in your sequence, or remove the empty step.");
    steps.push({ id, type: "message", messageTemplate: text, ...(variant ? { variantTemplate: variant } : {}) });
  }
  if (!steps.some((step) => step.type === "message")) {
    throw new Error("Add at least one message to your outreach sequence.");
  }
  return steps;
}

export function buildCampaignSteps(formData: FormData, fallbackFirstMessageDelayMinutes: number) {
  const connectionNote = String(formData.get("connectionNote") || "").trim();
  const includeNote = connectionNote.length > 0;
  const followUp = String(formData.get("followUpMessage") || "").trim();
  const useAiDefaultOutreach = formData.get("aiDefaultOutreach") === "on";
  const useManualDefaultOutreach = formData.get("manualDefaultOutreach") === "on";
  const useAiFirstMessage = formData.get("aiFirstMessage") === "on";
  const useAiFollowUp = formData.get("aiFollowUpMessage") === "on";
  const waitDaysRaw = formData.get("waitDays");
  const waitMinutes = waitDaysRaw ? Number(waitDaysRaw) * 24 * 60 : fallbackFirstMessageDelayMinutes;
  const afterApprovalMinutes = Math.max(
    1,
    Number(formData.get("afterApprovalMinutes") || 15) || 15,
  );
  const secondWaitMinutes =
    Math.max(1, Number(formData.get("secondWaitHours") || 18) || 18) * 60;
  const thirdWaitMinutes =
    Math.max(1, Number(formData.get("thirdWaitHours") || 30) || 30) * 60;
  const firstMessage = String(formData.get("firstMessage") || "").trim();

  const sequenceSteps = parseCampaignSequence(formData.get("sequence"));
  if (formData.has("sequence") && !sequenceSteps) {
    throw new Error("Check your outreach steps and writing rules.");
  }
  const steps: CampaignStep[] =
    sequenceSteps ||
    (useAiDefaultOutreach
      ? buildDefaultAiOutreachSteps({
          afterApprovalMinutes,
          secondWaitMinutes,
          thirdWaitMinutes,
          aiNote: formData.get("aiConnectionNote") === "on",
        })
      : useManualDefaultOutreach
        ? manualStepsFromForm(formData)
        : [
            {
              id: "connect",
              type: "connect",
              includeNote,
              noteTemplate: connectionNote,
            },
            {
              id: "wait-accepted",
              type: "wait",
              delayMinutes: Number.isFinite(waitMinutes)
                ? waitMinutes
                : fallbackFirstMessageDelayMinutes,
            },
            {
              id: "first-message",
              type: "message",
              messageTemplate: useAiFirstMessage ? "" : firstMessage,
            },
          ]);

  if (
    !sequenceSteps &&
    !useAiDefaultOutreach &&
    !useManualDefaultOutreach &&
    (followUp || useAiFollowUp)
  ) {
    steps.push(
      { id: "wait-follow-up", type: "wait", delayMinutes: 24 * 60 },
      { id: "follow-up", type: "message", messageTemplate: useAiFollowUp ? "" : followUp },
    );
  }

  const typo = unknownPlaceholder(steps);
  if (typo) throw new Error(unknownPlaceholderMessage(typo));
  return steps;
}

export function trailingStepsAfterSecondMessage(steps: CampaignStep[]) {
  let messagesSeen = 0;

  for (let index = 0; index < steps.length; index += 1) {
    if (steps[index].type !== "message") continue;
    messagesSeen += 1;

    if (messagesSeen === 2) {
      return steps.slice(index + 1);
    }
  }

  return [];
}
