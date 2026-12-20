import { afterEach, expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));
const { getChristmasPromoPlanId } = await import("./whop");

const original = process.env.WHOP_CHRISTMAS_PLAN_ID;
afterEach(() => {
  if (original === undefined) delete process.env.WHOP_CHRISTMAS_PLAN_ID;
  else process.env.WHOP_CHRISTMAS_PLAN_ID = original;
});

test("only a plan id counts as the Christmas plan, so a missing or wrong setting stops that checkout instead of selling something else", () => {
  delete process.env.WHOP_CHRISTMAS_PLAN_ID;
  expect(getChristmasPromoPlanId()).toBeUndefined();

  // A product id cannot be checked out, and Whop would pick a plan for us.
  process.env.WHOP_CHRISTMAS_PLAN_ID = "prod_abc";
  expect(getChristmasPromoPlanId()).toBeUndefined();

  process.env.WHOP_CHRISTMAS_PLAN_ID = " plan_abc\n";
  expect(getChristmasPromoPlanId()).toBe("plan_abc");
});
