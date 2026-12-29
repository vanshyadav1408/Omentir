import { afterAll, expect, mock, test } from "bun:test";
import type { Workspace } from "@/lib/server/types";

let billing: Partial<NonNullable<Workspace["billing"]>> | undefined;
const localMode = process.env.RUN_LOCALLY;
process.env.RUN_LOCALLY = "";
mock.module("server-only", () => ({}));
mock.module("@/lib/server/auth", () => ({ auth: async () => ({ userId: "me" }) }));
mock.module("@/lib/server/data", () => ({ getWorkspace: async () => ({ id: "me", billing }) }));
const { GET } = await import("./route");
afterAll(() => {
  if (localMode === undefined) delete process.env.RUN_LOCALLY;
  else process.env.RUN_LOCALLY = localMode;
  mock.restore();
});

// Checkout charges every subscriber the regular price. The retired Startup plan
// has no card to mark, so its subscribers were shown the offer.
test("everyone without a plan is shown the offer, past customers included, and no subscriber is", async () => {
  const cards = async (value: typeof billing) => {
    billing = value;
    return (await GET()).json();
  };
  expect(await cards({ status: "active", plan: "startup" })).toEqual({ plan: null, regular: true });
  expect(await cards({ status: "active", plan: "solo" })).toEqual({ plan: "solo", regular: true });
  expect(await cards({ status: "cancelled", plan: "solo" })).toEqual({ plan: null, regular: false });
  expect(await cards(undefined)).toEqual({ plan: null, regular: false });
});
