import { expect, test } from "bun:test";
import { buildCampaignSteps } from "@/lib/server/campaign-sequence";
import type { CampaignStep } from "@/lib/server/types";
import { defaultSeqActions, makeSeqAction, manualSequenceProblem, manualSequenceValue, seqActionsFromSteps, type SeqAction } from "./manual-sequence";

function saved(actions: SeqAction[]) {
  const form = new FormData();
  form.set("manualDefaultOutreach", "on");
  form.set("manualSequence", manualSequenceValue(actions));
  return buildCampaignSteps(form, 60);
}
const written = (steps: SeqAction[]): SeqAction[] => steps.map((step) => ({ ...step, mode: "manual" }));

test("saving an agent without touching its messages leaves its campaign as it was", () => {
  // Steps that differ in any way throw away the messages already prepared for
  // the people in the campaign.
  const sequences: Record<string, CampaignStep[]> = {
    "made here": [
      { id: "connect", type: "connect", includeNote: true, noteTemplate: "Hi {{firstName}}" },
      { id: "wait-after-approval", type: "wait", delayMinutes: 1440 },
      { id: "first-message", type: "message", messageTemplate: "One", variantTemplate: "One, version B" },
      { id: "wait-second-message", type: "wait", delayMinutes: 1080 },
      { id: "second-message", type: "message", messageTemplate: "Two" },
      { id: "wait-third-message", type: "wait", delayMinutes: 1800 },
      { id: "third-message", type: "message", messageTemplate: "Three" },
    ],
    "made by an assistant, with a wait of 5 minutes": [
      { id: "connect-1", type: "connect", includeNote: false, noteTemplate: "" },
      { id: "wait-message-1", type: "wait", delayMinutes: 5 },
      { id: "message-1", type: "message", messageTemplate: "One" },
    ],
    "a message to existing connections": [{ id: "message-1", type: "message", messageTemplate: "One" }],
    "five messages and a wait of ten days": [
      { id: "connect", type: "connect", includeNote: false, noteTemplate: "" },
      ...["a", "b", "c", "d", "e"].flatMap((id): CampaignStep[] => [
        { id: `wait-${id}`, type: "wait", delayMinutes: 14_400 },
        { id, type: "message", messageTemplate: `Message ${id}` },
      ]),
    ],
  };
  for (const [name, steps] of Object.entries(sequences)) {
    expect([name, saved(seqActionsFromSteps(steps)!)]).toEqual([name, steps]);
  }
});

test("every message the owner adds is sent, not only the first three", () => {
  const steps = saved(written([...defaultSeqActions(), makeSeqAction("message"), makeSeqAction("message")]));
  expect(steps.filter((step) => step.type === "message")).toHaveLength(4);
  expect(new Set(steps.map((step) => step.id)).size).toBe(steps.length);
});

test("a cleared message is asked for, because AI writes the ones left empty", () => {
  const [connect, first, second] = written(defaultSeqActions());
  const cleared = [connect, { ...first, manualMessage: " " }, second];
  expect(manualSequenceProblem(cleared)).toBe("Step 2 has no message. Write one or remove the step.");
  expect(() => saved(cleared)).toThrow("Write every message");
  expect(manualSequenceProblem([connect])).toContain("Add at least one message");
  expect(() => saved([connect])).toThrow("Add at least one message");
  expect(manualSequenceProblem([connect, first, second])).toBe("");
});

test("an invitation note goes out only when its switch is on", () => {
  const [connect, ...messages] = written(defaultSeqActions());
  const note = (includeNote: boolean) => saved([{ ...connect, includeNote }, ...messages])[0];
  expect(defaultSeqActions()[0].includeNote).toBe(false);
  expect(note(false)).toMatchObject({ includeNote: false, noteTemplate: "" });
  expect(note(true)).toMatchObject({ includeNote: true, noteTemplate: connect.manualMessage });
});

test("two saved steps with one id are two steps in the editor", () => {
  // Changing or removing one did the same to the other.
  const actions = seqActionsFromSteps([
    { id: "message", type: "message", messageTemplate: "One" },
    { id: "message", type: "message", messageTemplate: "Two" },
  ])!;
  expect(actions.map((action) => action.manualMessage)).toEqual(["One", "Two"]);
  expect(actions[0].id).toBe("message");
  expect(actions[1].id).not.toBe("message");
});
