import { describe, expect, test } from "bun:test";
import {
  billingPaymentFromWhop,
  billingPaymentHasReceipt,
  billingReceipt,
  isSubscriptionPayment,
  paymentBelongsToEmails,
  type WhopPaymentLike,
} from "./billing-payments";

function whopPayment(overrides: Partial<WhopPaymentLike> = {}): WhopPaymentLike {
  return {
    id: "pay_1",
    created_at: "2026-12-11T03:38:20.043Z",
    status: "paid",
    substatus: "succeeded",
    billing_reason: "subscription_create",
    currency: "usd",
    subtotal: 49,
    total: 49,
    tax_amount: 0,
    tax_behavior: null,
    refunded_amount: 0,
    card_brand: "visa",
    card_last4: "4242",
    payment_method_type: "card",
    failure_message: null,
    promo_code: null,
    product: { title: "Pro" },
    user: { email: "buyer@example.com", name: "Ana Buyer" },
    billing_address: null,
    ...overrides,
  };
}

describe("billingPaymentFromWhop", () => {
  // Shapes copied from real Whop payments (2026-12): a declined charge keeps
  // status "open" and still carries paid_at, so only substatus tells.
  test("a declined charge shows as failed with its reason and gets no receipt", () => {
    const payment = billingPaymentFromWhop(
      whopPayment({
        status: "open",
        substatus: "failed",
        failure_message: "Your card has insufficient funds.",
      }),
    );
    expect(payment.status).toBe("failed");
    expect(payment.failureReason).toBe("Your card has insufficient funds.");
    expect(billingPaymentHasReceipt(payment.status)).toBe(false);
  });

  test("a refunded charge still has a receipt, since money moved", () => {
    const payment = billingPaymentFromWhop(
      whopPayment({ substatus: "refunded", refunded_amount: 49 }),
    );
    expect(payment.status).toBe("refunded");
    expect(payment.refunded).toBe(49);
    expect(billingPaymentHasReceipt(payment.status)).toBe(true);
  });

  test("a promo shows as a discount so subtotal minus discount equals what was charged", () => {
    const payment = billingPaymentFromWhop(
      whopPayment({ subtotal: 49, total: 44.1, promo_code: { code: "SAVE10" } }),
    );
    expect(payment.discount).toBe(4.9);
    expect(payment.subtotal - payment.discount).toBeCloseTo(payment.total, 2);
  });

  test("exclusive tax is not mistaken for a negative discount", () => {
    const payment = billingPaymentFromWhop(
      whopPayment({ subtotal: 49, total: 58.8, tax_amount: 9.8, tax_behavior: "exclusive" }),
    );
    expect(payment.discount).toBe(0);
    expect(payment.tax).toBe(9.8);
  });

  test("labels the card and the billing reason in plain words", () => {
    const payment = billingPaymentFromWhop(whopPayment({ billing_reason: "subscription_cycle" }));
    expect(payment.paymentMethod).toBe("Visa ending 4242");
    expect(payment.kind).toBe("Renewal");
  });
});

describe("paymentBelongsToEmails", () => {
  // Whop's payment search matches names and usernames too. Without an exact
  // email check, searching "ana@x.com" could list another buyer's payment,
  // with their address and card ending.
  test("rejects a search hit whose buyer email is someone else's", () => {
    const payment = whopPayment({ user: { email: "ana.other@example.com" } });
    expect(paymentBelongsToEmails(payment, ["ana@example.com"])).toBe(false);
  });

  test("accepts the user's own email regardless of case", () => {
    const payment = whopPayment({ user: { email: "Buyer@Example.com" } });
    expect(paymentBelongsToEmails(payment, ["buyer@example.com"])).toBe(true);
  });

  test("rejects a payment with no buyer email", () => {
    expect(paymentBelongsToEmails(whopPayment({ user: null }), ["buyer@example.com"])).toBe(false);
  });
});

describe("isSubscriptionPayment", () => {
  // Settings shows only the monthly plan's charges. A buyer with the monthly
  // plan plus one-time charges (seen on a real account, 2026-12) must not see
  // the one-time ones listed next to their renewals.
  test("keeps the first charge, renewals and plan changes of the monthly plan", () => {
    for (const reason of ["subscription_create", "subscription_cycle", "subscription_update", "subscription"]) {
      expect(isSubscriptionPayment(whopPayment({ billing_reason: reason }))).toBe(true);
    }
  });

  test("drops one-time and manual charges, and payments with no reason", () => {
    for (const reason of ["one_time", "manual", null]) {
      expect(isSubscriptionPayment(whopPayment({ billing_reason: reason }))).toBe(false);
    }
  });
});

describe("billingReceipt", () => {
  test("totals add up to the charged amount and name the promo", () => {
    const receipt = billingReceipt(
      whopPayment({ subtotal: 49, total: 44.1, promo_code: { code: "SAVE10" } }),
      { timeZone: "UTC", supportEmail: "help@example.com" },
    );
    expect(receipt.totals).toEqual([
      { label: "Subtotal", amount: "$49.00" },
      { label: "Discount (SAVE10)", amount: "-$4.90" },
      { label: "Total", amount: "$44.10", strong: true },
    ]);
    expect(receipt.details).toContainEqual(["Date", "December 11, 2026"]);
  });

  test("dates the receipt in the workspace zone, not UTC", () => {
    // 03:38 UTC on Dec 11 is still Dec 10 in New York.
    const receipt = billingReceipt(whopPayment(), {
      timeZone: "America/New_York",
      supportEmail: "help@example.com",
    });
    expect(receipt.details).toContainEqual(["Date", "December 10, 2026"]);
  });
});
