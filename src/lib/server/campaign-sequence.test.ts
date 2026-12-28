import { describe, expect, test } from "bun:test";
import {
  buildCampaignSteps,
  buildDefaultAiOutreachSteps,
  campaignActionsFromSteps,
  replyRulesFromForm,
  campaignStepsFromActions,
  sequenceHasManualCopy,
} from "./campaign-sequence";

describe("campaignStepsFromActions", () => {
  test("inserts wait steps between actions because the planner only sends after a delay, not immediately after connect", () => {
    const steps = campaignStepsFromActions([
      { kind: "connect", mode: "ai" },
      { kind: "message", mode: "manual", manualMessage: "Hi {{firstName}}", waitValue: 15, waitUnit: "minutes" },
    ]);
    expect(steps?.map((step) => step.type)).toEqual(["connect", "wait", "message"]);
    expect(steps?.[1]).toMatchObject({ type: "wait", delayMinutes: 15 });
    expect(steps?.[2]).toMatchObject({ type: "message", messageTemplate: "Hi {{firstName}}" });
  });

  test("treats an AI message as empty copy so Steal Customers can keep post and comment context", () => {
    const steps = campaignStepsFromActions([
      { kind: "connect", mode: "ai" },
      { kind: "message", mode: "ai", waitValue: 1, waitUnit: "hours" },
    ]);
    expect(sequenceHasManualCopy(steps || [])).toBe(false);
  });

  test("an AI connect step sends a bare invite unless a note was explicitly asked for, so existing AI agents keep their behaviour", () => {
    const [bare] = campaignStepsFromActions([{ kind: "connect", mode: "ai" }]) || [];
    expect(bare).toMatchObject({ type: "connect", includeNote: false, noteTemplate: "" });
    expect(bare).not.toHaveProperty("aiNote");

    const [withNote] =
      campaignStepsFromActions([
        // Any typed text on an AI step is ignored: the AI writes the note.
        { kind: "connect", mode: "ai", includeNote: true, manualMessage: "Hi {{firstName}}" },
      ]) || [];
    expect(withNote).toMatchObject({ type: "connect", includeNote: true, noteTemplate: "", aiNote: true });
  });

  test("an AI-written note is not manual copy, so Steal Customers can still use it", () => {
    const steps = campaignStepsFromActions([{ kind: "connect", mode: "ai", includeNote: true }]);
    expect(sequenceHasManualCopy(steps || [])).toBe(false);
  });

  test("flags a typed connection note as manual copy so Steal Customers can reject it", () => {
    const steps = campaignStepsFromActions([
      { kind: "connect", mode: "manual", includeNote: true, manualMessage: "Saw your comment" },
    ]);
    expect(sequenceHasManualCopy(steps || [])).toBe(true);
  });
});

test("a step without an id does not take the id of one that kept its own", () => {
  // An assistant drops the first message and adds one at the end. By place the
  // new one was "follow-2" as well, and people due for the kept one skipped it.
  const ids = (actions: unknown) => campaignStepsFromActions(actions)!.filter(({ type }) => type !== "wait").map(({ id }) => id);
  expect(ids([{ id: "connect-0", kind: "connect" }, { id: "follow-2", kind: "follow" }, { kind: "follow" }]))
    .toEqual(["connect-0", "follow-2", "follow-2-new"]);
  expect(new Set(ids([{ id: "a", kind: "message" }, { id: "a", kind: "follow" }, { id: "a", kind: "follow" }])).size).toBe(3);
});

test("a manual launch without readable steps is refused instead of sending something else", () => {
  // What the form sends is covered in agents/new/manual-sequence.test.ts.
  for (const value of [undefined, "", "[]", "[{}]", "not json"]) {
    const form = new FormData();
    form.set("manualDefaultOutreach", "on");
    if (value !== undefined) form.set("manualSequence", value);
    expect(() => buildCampaignSteps(form, 60)).toThrow("Check your outreach steps.");
  }
});

describe("buildCampaignSteps AI outreach", () => {
  function aiForm(extra: Record<string, string> = {}) {
    const formData = new FormData();
    formData.set("aiDefaultOutreach", "on");
    for (const [name, value] of Object.entries(extra)) formData.set(name, value);
    return formData;
  }

  test("the AI-note toggle is what turns notes on, and a launch without it keeps the bare invite", () => {
    const [bare] = buildCampaignSteps(aiForm(), 60);
    expect(bare).toMatchObject({ type: "connect", includeNote: false });
    expect(bare).not.toHaveProperty("aiNote");

    const [withNote] = buildCampaignSteps(aiForm({ aiConnectionNote: "on" }), 60);
    expect(withNote).toMatchObject({ type: "connect", includeNote: true, noteTemplate: "", aiNote: true });
  });

  test("a stray manual note field never rides along on an AI invite, because AI mode must not send text the AI did not write", () => {
    const [connect] = buildCampaignSteps(aiForm({ connectionNote: "Hi {{firstName}}" }), 60);
    expect(connect).toMatchObject({ type: "connect", includeNote: false, noteTemplate: "" });
  });
});

test("an editor save preserves the default waits and only overrides the chosen message and replies", () => {
  const steps = buildDefaultAiOutreachSteps({ aiNote: true, afterApprovalMinutes: 5 });
  const actions = campaignActionsFromSteps(steps);
  const rules = { requireClosingQuestion: true, bannedPhrases: ["Happy to connect"] };
  actions[2] = { ...actions[2], ...rules };
  const form = new FormData();
  form.set("aiDefaultOutreach", "on");
  form.set("sequence", JSON.stringify(actions));
  form.set("replyWritingRules", JSON.stringify({ writingInstructions: "Answer briefly." }));
  expect(buildCampaignSteps(form, 60)).toEqual(steps.map((step, index) =>
    index === 4 ? { ...step, writingRules: rules } : step,
  ));
  expect(replyRulesFromForm(form)).toEqual({ writingInstructions: "Answer briefly." });
});

test("a malformed editor submission cannot fall back to unrestricted AI outreach", () => {
  const form = new FormData();
  form.set("aiDefaultOutreach", "on");
  form.set("sequence", JSON.stringify([{ kind: "message", mode: "ai", bannedPhrases: [" "] }]));
  expect(() => buildCampaignSteps(form, 60)).toThrow("writing rules");
});

test("a message with a placeholder nothing can fill is not saved", () => {
  const form = new FormData();
  form.set("manualDefaultOutreach", "on");
  form.set("manualSequence", JSON.stringify([
    { id: "first-message", kind: "message", text: "Hi {{fristName}}", variant: "", waitMinutes: 1 },
  ]));
  expect(() => buildCampaignSteps(form, 15)).toThrow("{{fristName}} can't be filled in");
});
