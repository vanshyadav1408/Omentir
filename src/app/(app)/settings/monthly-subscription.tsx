import { planRenewsOnWhop } from "@/lib/account-deletion";
import { extraSeatMonthlyPriceLabel } from "@/lib/linkedin-seat-pricing";
import type { MembershipBilling } from "@/lib/server/plan-cancellation";
import type { WorkspaceBilling } from "@/lib/server/types";
import { formatZonedDate } from "@/lib/time-zone";
import type { ReactNode } from "react";

const WHOP_ORDERS = "https://whop.com/@me/settings/orders/";

export function SubscriptionSummary({
  name,
  price,
  detail,
  isNew = false,
}: {
  name: string;
  price: string | null;
  detail: ReactNode;
  isNew?: boolean;
}) {
  return (
    <>
      <h2 className="mb-2 flex items-center gap-2 text-xl font-semibold text-zinc-700">
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 12a9 9 0 1 0 2.6-6.4L3 8m0-5v5h5M12 7v5l3 3" />
        </svg>
        {isNew ? "New subscription" : "Current subscription"}
      </h2>
      <div className="rounded-md border border-zinc-200 bg-white p-5">
        <h3 className="text-[17px] font-semibold leading-6 tracking-tight text-zinc-950">{name}</h3>
        {price ? <p className="mt-1 text-[13px] font-medium text-zinc-700">{price}</p> : null}
        {detail ? <p className="mt-0.5 text-[13px] font-medium text-zinc-700">{detail}</p> : null}
      </div>
    </>
  );
}

export function BillingPanel({ children }: { children: ReactNode }) {
  return (
    <>
      <h3 className="mb-2 mt-4 text-xl font-semibold text-zinc-700">Billing</h3>
      <div className="divide-y divide-zinc-200 rounded-md border border-zinc-200 bg-white px-4">
        {children}
      </div>
    </>
  );
}

export default function MonthlySubscription({
  billing,
  membership,
  email,
  timeZone,
  extraSeats,
  discount,
  justCancelled,
  onCancel,
}: {
  billing: WorkspaceBilling | undefined;
  membership: MembershipBilling | null;
  email: string;
  timeZone: string;
  extraSeats?: number;
  discount?: { price: string; renewsAt: string } | null;
  justCancelled: { endsAt: string | null } | null;
  onCancel: () => void;
}) {
  const seats = extraSeats !== undefined;
  const legacy = billing?.plan === "startup";
  const name = seats ? "Extra Seats" : legacy ? "Monthly plan" : "Pro";
  const price = seats
    ? extraSeatMonthlyPriceLabel(membership?.monthlyUsd ?? billing?.extraSeatMonthlyUsd, extraSeats)
    : legacy ? null : "$49/month";
  const cancelled = justCancelled ?? membership?.cancellation;
  // A seat membership can renew independently of the main plan.
  const renews = seats ? Boolean(billing?.seatMembershipId) : planRenewsOnWhop(billing);
  const planEnd = seats ? undefined : membership?.currentPeriodEnd || billing?.currentPeriodEnd;
  const periodEnd = formatZonedDate(cancelled?.endsAt || (!cancelled && discount?.renewsAt) || planEnd, timeZone);
  const accessUntil = periodEnd || "the end of your billing period";
  const payerEmail = membership?.payerEmail || (!seats && billing?.payerEmail) || email;

  let detail: ReactNode = "";
  if (cancelled) {
    detail = `Cancelled. You keep ${seats ? "them" : "access"} until ${accessUntil}.`;
  } else if (seats) {
    detail = (
      <>
        {extraSeats} extra LinkedIn {extraSeats === 1 ? "account" : "accounts"}
        {discount && periodEnd ? <span className="block">Renews on {periodEnd} for {discount.price}</span> : null}
      </>
    );
  } else if (billing?.status === "pending" || billing?.status === "approval_pending") {
    detail = "Pending";
  } else if (!billing || (billing.status !== "active" && billing.status !== "bypassed")) {
    detail = "Inactive";
  } else if (renews && periodEnd) {
    detail = `Renews on ${periodEnd}${discount ? ` for ${discount.price}` : ""}`;
  }

  return (
    <section aria-label={name} style={{ fontFamily: "var(--font-varta)" }}>
      <SubscriptionSummary name={name} price={price} detail={detail} />

      {renews && !cancelled ? (
        <BillingPanel>
          <div className="flex items-center justify-between gap-4 py-4">
            <div className="min-w-0">
              <p className="text-[14px] font-semibold text-zinc-950">Update billing information</p>
              <p className="mt-0.5 text-[13px] font-medium text-zinc-700 [overflow-wrap:anywhere]">{payerEmail}</p>
            </div>
            <a
              href={membership?.manageUrl || WHOP_ORDERS}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Manage ${name} billing`}
              className="m3-btn m3-btn-filled h-8 shrink-0"
            >
              Manage
            </a>
          </div>
          <div className="flex items-center justify-between gap-4 py-4">
            <div className="min-w-0">
              <p className="text-[14px] font-semibold text-zinc-950">
                {seats ? "Cancel extra seats" : "Cancel subscription"}
              </p>
              <p className="mt-0.5 text-[13px] font-medium text-zinc-700">
                {seats
                  ? "Extra accounts disconnect at the end of the billing period."
                  : `You keep access until ${accessUntil}.`}
              </p>
            </div>
            <button
              type="button"
              onClick={onCancel}
              className="m3-btn m3-btn-outlined h-8 shrink-0"
            >
              {seats ? "Cancel seats" : "Cancel plan"}
            </button>
          </div>
        </BillingPanel>
      ) : null}
    </section>
  );
}
