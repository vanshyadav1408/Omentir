// Whop payments shown in Settings > Subscription, and the receipt built from
// one. Pure so the list route, the receipt route and the UI share one reading
// of Whop's fields.

import type { ReceiptPdf } from "@/lib/receipt-pdf";
import { formatZonedDate } from "@/lib/time-zone";

export type BillingPaymentStatus =
  | "paid"
  | "refunded"
  | "partially_refunded"
  | "disputed"
  | "failed"
  | "pending";

export type BillingPayment = {
  id: string;
  createdAt: string;
  description: string;
  kind: string;
  status: BillingPaymentStatus;
  currency: string;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  refunded: number;
  promoCode?: string;
  paymentMethod?: string;
  failureReason?: string;
};

/** The fields read from a Whop payment (list and retrieve share them). */
export type WhopPaymentLike = {
  id: string;
  created_at: string;
  status: string | null;
  substatus: string | null;
  billing_reason: string | null;
  currency: string | null;
  subtotal: number | null;
  total: number | null;
  usd_total?: number | null;
  tax_amount: number | null;
  tax_behavior: string | null;
  refunded_amount: number | null;
  card_brand: string | null;
  card_last4: string | null;
  payment_method_type: string | null;
  failure_message: string | null;
  promo_code?: { code?: string | null } | null;
  product?: { title?: string | null } | null;
  user?: { email?: string | null; name?: string | null } | null;
  billing_address?: {
    name?: string | null;
    line1?: string | null;
    line2?: string | null;
    city?: string | null;
    state?: string | null;
    postal_code?: string | null;
    country?: string | null;
  } | null;
};

const KIND_LABELS: Record<string, string> = {
  subscription_create: "New subscription",
  subscription_cycle: "Renewal",
  subscription_update: "Plan change",
  subscription: "Subscription",
  one_time: "One-time payment",
  manual: "Manual charge",
};

const METHOD_LABELS: Record<string, string> = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "Amex",
  discover: "Discover",
  jcb: "JCB",
  unionpay: "UnionPay",
  rupay: "RuPay",
  apple_pay: "Apple Pay",
  google_pay: "Google Pay",
  paypal: "PayPal",
};

function words(value: string) {
  const spaced = value.replace(/_/g, " ").trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

// Whop sets paid_at on failed attempts too, and a failed attempt keeps status
// "open". substatus is the only field that says what happened to the money.
export function billingPaymentStatus(payment: Pick<WhopPaymentLike, "status" | "substatus">): BillingPaymentStatus {
  const sub = payment.substatus || "";
  if (sub === "refunded" || sub === "auto_refunded") return "refunded";
  if (sub === "partially_refunded") return "partially_refunded";
  if (sub.startsWith("dispute") || sub.startsWith("resolution")) return "disputed";
  if (sub === "succeeded") return "paid";
  if (["failed", "uncollectible", "canceled", "price_too_low"].includes(sub)) return "failed";
  if (sub === "pending" || sub === "past_due") return "pending";
  if (payment.status === "paid") return "paid";
  if (payment.status === "void" || payment.status === "uncollectible") return "failed";
  return "pending";
}

/** Money left the buyer's card, so a receipt makes sense. */
export function billingPaymentHasReceipt(status: BillingPaymentStatus) {
  return status === "paid" || status === "refunded" || status === "partially_refunded" || status === "disputed";
}

export function billingPaymentMethod(payment: Pick<WhopPaymentLike, "card_brand" | "card_last4" | "payment_method_type">) {
  const brand = payment.card_brand ? METHOD_LABELS[payment.card_brand] || words(payment.card_brand) : "";
  if (payment.card_last4) return `${brand || "Card"} ending ${payment.card_last4}`;
  if (brand) return brand;
  const type = payment.payment_method_type;
  if (!type || type === "card") return undefined;
  return METHOD_LABELS[type] || words(type);
}

export function billingPaymentFromWhop(payment: WhopPaymentLike): BillingPayment {
  const status = billingPaymentStatus(payment);
  const total = round2(payment.total ?? payment.usd_total ?? 0);
  const subtotal = round2(payment.subtotal ?? total);
  const tax = round2(payment.tax_amount ?? 0);
  // Exclusive tax is added on top of the subtotal; otherwise it is already in
  // both numbers, so the gap between them is the promo discount.
  const discount = round2(
    Math.max(0, subtotal + (payment.tax_behavior === "exclusive" ? tax : 0) - total),
  );
  return {
    id: payment.id,
    createdAt: payment.created_at,
    description: payment.product?.title?.trim() || "Omentir",
    kind: KIND_LABELS[payment.billing_reason || ""] || "Payment",
    status,
    currency: (payment.currency || "usd").toLowerCase(),
    subtotal,
    discount,
    tax,
    total,
    refunded: round2(payment.refunded_amount ?? 0),
    promoCode: payment.promo_code?.code?.trim() || undefined,
    paymentMethod: billingPaymentMethod(payment),
    failureReason:
      status === "failed" ? payment.failure_message?.trim() || undefined : undefined,
  };
}

// Whop's payment search matches names and usernames as well as emails, so a
// result is only this user's when its buyer email is one of theirs exactly.
export function paymentBelongsToEmails(
  payment: Pick<WhopPaymentLike, "user">,
  emails: string[],
) {
  const email = payment.user?.email?.trim().toLowerCase();
  return Boolean(email) && emails.includes(email as string);
}

// Settings lists only the monthly plan's charges (first charge, renewals,
// plan changes). One-time and manual charges stay off the list.
export function isSubscriptionPayment(payment: Pick<WhopPaymentLike, "billing_reason">) {
  return Boolean(payment.billing_reason?.startsWith("subscription"));
}

export function formatBillingAmount(amount: number, currency: string) {
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currency.toUpperCase(),
      currencyDisplay: "narrowSymbol",
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency.toUpperCase()}`;
  }
}

export const BILLING_STATUS_LABELS: Record<BillingPaymentStatus, string> = {
  paid: "Paid",
  refunded: "Refunded",
  partially_refunded: "Partly refunded",
  disputed: "Disputed",
  failed: "Failed",
  pending: "Pending",
};

export function billingReceipt(
  payment: WhopPaymentLike,
  options: { timeZone?: string; supportEmail: string },
): ReceiptPdf {
  const p = billingPaymentFromWhop(payment);
  const money = (amount: number) => formatBillingAmount(amount, p.currency);
  const date = formatZonedDate(p.createdAt, options.timeZone, {
    month: "long",
    day: "numeric",
    year: "numeric",
  });
  const address = payment.billing_address;
  const billedTo = [
    address?.name || payment.user?.name,
    payment.user?.email,
    address?.line1,
    address?.line2,
    [address?.city, address?.state, address?.postal_code].filter(Boolean).join(", "),
    address?.country,
  ]
    .map((line) => line?.trim())
    .filter((line): line is string => Boolean(line));

  const totals: ReceiptPdf["totals"] = [{ label: "Subtotal", amount: money(p.subtotal) }];
  if (p.discount > 0) {
    totals.push({
      label: p.promoCode ? `Discount (${p.promoCode})` : "Discount",
      amount: `-${money(p.discount)}`,
    });
  }
  if (p.tax > 0) totals.push({ label: "Tax", amount: money(p.tax) });
  totals.push({ label: "Total", amount: money(p.total), strong: true });
  if (p.refunded > 0) totals.push({ label: "Refunded", amount: `-${money(p.refunded)}` });

  return {
    documentTitle: `Omentir receipt ${p.id}`,
    issuer: "Omentir",
    title: "Receipt",
    details: [
      ["Receipt number", p.id],
      ["Date", date],
      ...(p.paymentMethod ? [["Payment method", p.paymentMethod] as [string, string]] : []),
      ["Status", BILLING_STATUS_LABELS[p.status]],
    ],
    billedTo,
    items: [[`${p.description} · ${p.kind}`, money(p.subtotal)]],
    totals,
    notes: [
      "Payments to Omentir are processed by Whop.",
      `Questions about this charge? Email ${options.supportEmail}.`,
    ],
  };
}
