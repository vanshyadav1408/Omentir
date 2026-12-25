import { expect, mock, test } from "bun:test";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Agent } from "@/lib/server/types";

mock.module("next/navigation", () => ({ useRouter: () => ({ replace() {} }), usePathname: () => "/agents/new" }));
mock.module("@/app/actions", () => ({
  findLinkedInSearchLeadsAction() {}, createWorkspaceAction() {}, switchWorkspaceAction() {},
}));
const { default: AgentSetup } = await import("./agent-setup");
const { ToastProvider } = await import("@/app/toast");

const agent = (extra: Partial<Agent> = {}) => ({
  id: "agent", workspaceId: "ws", mode: "signals", name: "Test", status: "active", targetGroupId: "group", targetGroupName: "Group",
  prompt: "Sales leaders", filters: { titles: ["Founder"], industries: ["SaaS"], locations: ["Austin, Texas"], keywords: ["B2B"] }, ...extra,
}) as Agent;

function form(props: Partial<ComponentProps<typeof AgentSetup>>) {
  const never = async () => { throw new Error("not called"); };
  const html = renderToStaticMarkup(createElement(ToastProvider, null, createElement(AgentSetup, {
    createAgent: never, prepareAgent: never, draftSetup: never, suggestCompetitors: never, ...props,
  })));
  const values = (name: string) =>
    [...html.matchAll(new RegExp(`<input type="hidden" name="${name}" value="([^"]*)"`, "g"))].map((match) => match[1].replaceAll("&quot;", '"'));
  const steps = ["ICP", "Signals", "CSV", "Competitors", "Leads", "Outreach", "Review"].filter((title) => html.includes(`>${title}</span></button>`));
  return { html, values, steps };
}

test("editing an uploaded list keeps it one, without asking for the file again", () => {
  // Saved as a lead finder, it would look for strangers and message them.
  const { html, values, steps } = form({
    initialAgent: agent({ mode: "outreach", prompt: "", filters: { titles: [], industries: [], locations: [], keywords: [] } }),
    outreachOnly: true, hasExistingCampaign: true,
  });
  expect(values("mode")).toEqual(["outreach"]);
  expect(steps).toEqual(["Leads", "Outreach", "Review"]);
  expect(html).not.toContain('type="file"');
  expect(form({ outreachOnly: true }).html).toContain('type="file"');
});

test("editing an agent that only finds leads never asks how to contact them", () => {
  expect(form({ initialAgent: agent({ leadsOnly: true }), leadsOnly: true }).steps).toEqual(["ICP", "Leads"]);
  expect(form({
    initialAgent: agent({ leadsOnly: true, signalSources: { competitorUrls: [], founderUrls: [], keywords: [], triggers: ["funding"] } }), leadsOnly: true,
  }).steps).toEqual(["ICP", "Signals", "Leads"]);
  expect(form({ initialAgent: agent() }).steps).toEqual(["ICP", "Leads", "Outreach", "Review"]);
});

test("editing written outreach submits every message and the saved email switch", () => {
  const ids = ["a", "b", "c", "d"];
  const { values } = form({
    initialAgent: agent(), hasExistingCampaign: true, initialNotifyOnReply: false,
    initialSteps: [
      { id: "connect", type: "connect", includeNote: false, noteTemplate: "" },
      ...ids.map((id) => ({ id, type: "message" as const, messageTemplate: `Message ${id}` })),
    ],
  });
  expect(JSON.parse(values("manualSequence")[0]).map(({ id }: { id: string }) => id)).toEqual(["connect", ...ids]);
  expect(values("notifyOnReply")).toEqual(["off"]);
  expect(values("locations")).toContain("Austin, Texas");
});

test("written messages an assistant set up with AI replies keep them when the owner saves", () => {
  // Saving used to turn the answers off without a word, for a new name even.
  const written = (reply: ComponentProps<typeof AgentSetup>["initialReplyHandling"]) => form({
    initialAgent: agent(), hasExistingCampaign: true, initialReplyHandling: reply, initialBookingLink: "https://cal.com/me/intro",
    initialSteps: [
      { id: "connect", type: "connect", includeNote: false, noteTemplate: "" },
      { id: "first", type: "message", messageTemplate: "Hello" },
    ],
  }).values;
  expect(written("ai_until_booked")("replyHandling")).toEqual(["ai_until_booked"]);
  expect(written("ai_until_booked")("bookingLink")).toEqual(["https://cal.com/me/intro"]);
  expect(written("ai_until_interest")("replyHandling")).toEqual(["ai_until_interest"]);
  // Everybody else who writes the messages also gets the replies.
  for (const reply of ["handoff", undefined] as const) {
    expect(written(reply)("replyHandling")).toEqual(["handoff"]);
    expect(written(reply)("bookingLink")).toEqual([""]);
  }
});

test("the first step has no Back button", () => {
  // Editing an uploaded list starts on the second step of the full form.
  expect(form({}).html).not.toContain(">Back<");
  expect(form({ outreachOnly: true }).html).not.toContain(">Back<");
});
