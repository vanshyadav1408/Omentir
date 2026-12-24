import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";

mock.module("server-only", () => ({}));
const reserve = mock<(units: number) => Promise<void>>(async () => {});
mock.module("../src/lib/server/backfeed-budget", () => ({
  reserveBackfillUnits: reserve,
  reserveOutreachEvents: () => { throw new Error("Backfills cannot spend the live allowance"); },
}));
let enrollments = 0;
let read = 0;
let written = 0;
const lead = { id: "lead", workspaceId: "ws", createdAt: "2026-10-01T00:00:00Z" };
function collection(name: string, limit = Infinity) {
  return {
    where() { return this; },
    select() { return this; },
    limit: (n: number) => collection(name, n),
    get: async () => {
      const size = Math.min(limit, name === "leads" ? 1 : name === "campaignEnrollments" ? enrollments : 0);
      read += Math.max(1, size);
      return {
        size, empty: size === 0,
        docs: Array.from({ length: size }, (_, index) => ({
          id: String(index), data: () => name === "leads" ? lead : {
            id: String(index), workspaceId: "ws", leadId: "lead", createdAt: lead.createdAt, connectionSentAt: lead.createdAt,
          },
        })),
      };
    },
    doc: () => ({ create: async () => { written++; } }),
  };
}
mock.module("../src/lib/server/firebase", () => ({ getDb: () => ({ collection }) }));
const { backfill } = await import("./backfill-outreach-events");

beforeEach(() => {
  reserve.mockClear();
  read = written = enrollments = 0;
  spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => mock.restore());

test("preview reads candidates without writing either events or budget reservations", async () => {
  await backfill(["--workspace=ws"]);
  expect(read).toBe(3);
  expect(written).toBe(0);
  expect(reserve).not.toHaveBeenCalled();
});

test("an exhausted monthly allowance blocks the first page before its scans", async () => {
  reserve.mockRejectedValueOnce(new Error("monthly limit"));
  await expect(backfill(["--all", "--apply"])).rejects.toThrow("monthly limit");
  expect(read).toBe(0);
  expect(written).toBe(0);
});

test("a write-heavy page is charged before it starts, without leaving half a history", async () => {
  enrollments = 200;
  reserve.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("monthly limit"));
  await expect(backfill(["--workspace=ws", "--apply"])).rejects.toThrow("monthly limit");
  expect(read).toBe(202);
  expect(written).toBe(0);
  await backfill(["--workspace=ws", "--apply"]);
  expect(written).toBe(401);
});

test("a lead with many enrollments cannot trigger an unbounded download or save partial results", async () => {
  enrollments = 10_000;
  await expect(backfill(["--all", "--apply"])).rejects.toThrow("Too many records");
  expect(read).toBe(303);
  expect(written).toBe(0);
});
