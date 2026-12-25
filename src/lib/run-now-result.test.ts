import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resultMessage } from "./run-now-result";

// The results of the send code, read from its source so that a new one cannot
// be forgotten here.
function sendResults() {
  const source = readFileSync(join(import.meta.dir, "server/automation.ts"), "utf8");
  const start = source.indexOf("async function runEnrollment(");
  const lines = source.slice(start, source.indexOf("\n}\n", start)).split("\n");
  return [...new Set(
    lines
      .filter((line) => /\breturn .*"|\bblocked = "/.test(line))
      .flatMap((line) => [...line.matchAll(/(?:return|=| \?| :) "([a-z-]+)"/g)].map((match) => match[1])),
  )];
}

// A pressed button skips the send window, the wait step and the pace of a tick,
// and is refused before it starts when there is no step it could run.
const NEVER_AFTER_A_PRESS = [
  "complete",
  "connect-paced",
  "error-parked",
  "message-paced",
  "outside-send-window",
  "unknown-step",
  "wait",
];

describe("what a press on Send now reports", () => {
  test("a reply the AI wrote is reported as sent, or the owner writes a second one", () => {
    expect(resultMessage("ai-reply", "message")).toEqual({ ok: true, text: "Reply sent." });
  });

  test("the last message of a sequence is not reported with a next step it does not have", () => {
    expect(resultMessage("message", "message")).toEqual({ ok: true, text: "Message sent." });
    expect(resultMessage("sequence-exhausted", "message")).toEqual({
      ok: false,
      text: "The sequence is finished, so nothing was sent.",
    });
  });

  test("a send that was called off is not called a failure or a delay", () => {
    for (const kind of ["connection", "message"] as const) {
      expect(resultMessage("send-cancelled", kind)).toEqual({
        ok: false,
        text: "Something changed while this was prepared, so it was not sent.",
      });
    }
  });

  test("every result of the send code has words of its own, never its internal name", () => {
    const results = sendResults();
    expect(results).toContain("send-cancelled");
    expect(results).toContain("duplicate-lead");
    expect(results.length).toBeGreaterThan(35);

    const nameless = results.filter((result) => resultMessage(result, "message").text.includes("("));
    expect(nameless.sort()).toEqual(NEVER_AFTER_A_PRESS);
  });
});
