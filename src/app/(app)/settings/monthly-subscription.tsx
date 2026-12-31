import Link from "next/link";
import { useId, useRef, useState, type ReactNode } from "react";
import { SettingsProCard } from "@/app/pricing-cards";
import { planRenewsOnWhop } from "@/lib/account-deletion";
import { extraSeatMonthlyPriceLabel } from "@/lib/linkedin-seat-pricing";
import type { MembershipBilling } from "@/lib/server/plan-cancellation";
import type { WorkspaceBilling } from "@/lib/server/types";
import { formatZonedDate } from "@/lib/time-zone";

const WHOP_ORDERS = "https://whop.com/@me/settings/orders/";

type Summary = { name: string; renewal?: string; price: string | null; detail: ReactNode; ended?: boolean };

function SubscriptionSummary({ items }: { items: Summary[] }) {
  const grouped = items.length > 1;
  if (!grouped && items[0].ended) {
    return (
      <>
        <h2 className="mb-3 text-xl font-semibold tracking-tight text-zinc-950">No active subscription</h2>
        <SettingsProCard />
      </>
    );
  }
  return (
    <>
      <h2
        style={{ fontFamily: "var(--font-varta)" }}
        className="mb-2 text-xl font-semibold tracking-tight text-zinc-950"
      >
        {grouped ? "Current subscriptions" : "Current subscription"}
      </h2>
      <div className="divide-y divide-zinc-200 rounded-md border border-zinc-200 bg-white px-4">
        {items.map(({ name, renewal, price, detail, ended }) => (
          <div key={name} className="flex items-center justify-between gap-2 py-4 sm:gap-4">
            <div className="min-w-0">
              <h3 className="flex flex-wrap items-baseline gap-x-1.5 text-[17px] font-semibold leading-6 tracking-tight text-zinc-950">
                {name}
                {renewal ? (
                  <span className="text-balance text-[13px] font-medium leading-5 tracking-normal text-zinc-700">{renewal}</span>
                ) : null}
              </h3>
              {!grouped && price ? <p className="mt-1 text-[13px] font-medium text-zinc-700">{price}</p> : null}
              {detail ? <p className="mt-0.5 text-[13px] font-medium text-zinc-700">{detail}</p> : null}
            </div>
            {grouped && price ? <span className="shrink-0 text-[14px] font-semibold text-zinc-950">{price}</span> : null}
            {/* The plan page shows today's price and the renewal terms before Whop. */}
            {ended ? <Link href="/upgrade" className="m3-btn m3-btn-filled h-8 shrink-0">Subscribe</Link> : null}
          </div>
        ))}
      </div>
    </>
  );
}

export function BillingPanel({ title = "Billing", children }: { title?: string; children: ReactNode }) {
  return (
    <>
      <h3
        style={{ fontFamily: "var(--font-varta)" }}
        className="mb-2 mt-4 text-xl font-semibold tracking-tight text-zinc-950"
      >
        {title}
      </h3>
      <div className="divide-y divide-zinc-200 rounded-md border border-zinc-200 bg-white px-4">
        {children}
      </div>
    </>
  );
}

type Subscription = {
  membership: MembershipBilling | null;
  discount?: { price: string; fullPrice?: string; renewsAt: string } | null;
  /** Null once they took the cancellation back on this page. */
  justCancelled?: { endsAt: string | null } | null;
  onCancel: () => void;
  onResume: () => void;
};

function renewalLabel(endsAt: string | null | undefined, price: string | undefined, timeZone: string) {
  if (!endsAt || !(Date.parse(endsAt) > Date.now())) return;
  const day = Number(formatZonedDate(endsAt, timeZone, { day: "numeric" }));
  const month = formatZonedDate(endsAt, timeZone, { month: "short" });
  const suffix = day >= 11 && day <= 13 ? "th" : (["th", "st", "nd", "rd"][day % 10] ?? "th");
  return `(Renews${price ? ` for ${price}` : ""} on ${day}${suffix} ${month})`;
}

function describeSubscription(
  { membership, discount, justCancelled, onCancel, onResume }: Subscription,
  billing: WorkspaceBilling | undefined,
  timeZone: string,
  email: string,
  extraSeats?: number,
) {
  const seats = extraSeats !== undefined;
  const legacy = billing?.plan === "startup";
  const name = seats ? "Extra Seats" : legacy ? "Monthly plan" : "Pro";
  const monthlyPrice = discount ? discount.fullPrice : membership?.renewalPrice;
  const price = monthlyPrice ? `${monthlyPrice}/month` : seats
    ? extraSeatMonthlyPriceLabel(membership?.monthlyUsd ?? billing?.extraSeatMonthlyUsd, extraSeats)
    : legacy ? null : "$49/month";
  const cancelled = justCancelled === undefined ? membership?.cancellation : justCancelled;
  const renews = seats ? Boolean(billing?.seatMembershipId) : planRenewsOnWhop(billing);
  const periodEnd = membership?.currentPeriodEnd === undefined && !seats
    ? billing?.currentPeriodEnd
    : membership?.currentPeriodEnd;
  const renewal = renews && !cancelled && periodEnd !== null
    ? renewalLabel(discount?.renewsAt ?? periodEnd, discount?.price ?? membership?.renewalPrice, timeZone)
    : undefined;
  const accessUntil = formatZonedDate(cancelled?.endsAt ?? periodEnd, timeZone) || "the end of your billing period";
  const payerEmail = membership?.payerEmail || (!seats && billing?.payerEmail) || email;

  let detail: ReactNode = "";
  let ended = false;
  if (cancelled) {
    detail = `Cancelled. You keep ${seats ? "them" : "access"} until ${accessUntil}.`;
  } else if (seats) {
    detail = `${extraSeats} extra LinkedIn ${extraSeats === 1 ? "account" : "accounts"}`;
  } else if (billing?.status === "pending" || billing?.status === "approval_pending") {
    detail = "Pending";
  } else if (!billing || (billing.status !== "active" && billing.status !== "bypassed")) {
    detail = "Inactive";
    ended = true;
  }

  return {
    name,
    renewal,
    price,
    detail,
    ended,
    seats,
    accessUntil,
    payerEmail,
    onCancel,
    onResume,
    manageUrl: membership?.manageUrl || WHOP_ORDERS,
    canManage: renews && !cancelled,
    canResume: renews && Boolean(cancelled),
  };
}

type BillingItem = ReturnType<typeof describeSubscription>;

function ManageBilling({ items }: { items: BillingItem[] }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const [first, second] = items;
  // Two purchases can share a payer but open different Whop memberships.
  const choose = second && first.manageUrl !== second.manageUrl;
  const sameEmail = !second || first.payerEmail.trim().toLowerCase() === second.payerEmail.trim().toLowerCase();

  return (
    <div className="flex items-center justify-between gap-4 py-4">
      <div className="min-w-0">
        <p className="text-[14px] font-semibold text-zinc-950">Update billing information</p>
        <p className="mt-0.5 text-[13px] font-medium text-zinc-700 [overflow-wrap:anywhere]">
          {sameEmail ? first.payerEmail : items.map(({ name, payerEmail }) => (
            <span key={name} className="block">{name} · {payerEmail}</span>
          ))}
        </p>
      </div>
      {choose ? (
        <div
          className="relative shrink-0"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && open) {
              setOpen(false);
              trigger.current?.focus();
            }
          }}
        >
          <button
            ref={trigger}
            type="button"
            className="m3-btn m3-btn-filled h-8 gap-1"
            aria-controls={menuId}
            aria-expanded={open}
            onClick={(event) => {
              event.currentTarget.focus();
              setOpen(!open);
            }}
          >
            Manage
            <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="m4 6 4 4 4-4" />
            </svg>
          </button>
          <div
            id={menuId}
            hidden={!open}
            className="m3-menu m3-menu--origin-top-right m3-menu--compact absolute right-0 top-[calc(100%+4px)] w-40"
          >
            {items.map(({ name, manageUrl }) => (
              <a
                key={name}
                href={manageUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="m3-menu-item"
                onClick={() => setOpen(false)}
              >
                {name}
              </a>
            ))}
          </div>
        </div>
      ) : (
        <a href={first.manageUrl} target="_blank" rel="noopener noreferrer" className="m3-btn m3-btn-filled h-8 shrink-0">
          Manage
        </a>
      )}
    </div>
  );
}

export default function MonthlySubscriptions({
  billing,
  email,
  timeZone,
  plan,
  seats,
  resuming = false,
}: {
  billing: WorkspaceBilling | undefined;
  email: string;
  timeZone: string;
  plan?: Subscription;
  seats?: Subscription & { count: number };
  resuming?: boolean;
}) {
  const items: BillingItem[] = [];
  if (plan) items.push(describeSubscription(plan, billing, timeZone, email));
  if (seats) items.push(describeSubscription(seats, billing, timeZone, email, seats.count));
  if (!items.length) return null;
  const renewing = items.filter((item) => item.canManage);
  const ending = items.filter((item) => item.canResume);
  const cancelPlanLabel = items.length === 1
    ? "Cancel subscription"
    : billing?.plan === "startup" ? "Cancel monthly plan" : "Cancel Pro";

  return (
    <section aria-label="Subscriptions" style={{ fontFamily: "var(--font-varta)" }}>
      <SubscriptionSummary items={items} />
      {renewing.length || ending.length ? (
        <BillingPanel>
          {renewing.length ? <ManageBilling items={renewing} /> : null}
          {ending.map(({ name, seats, accessUntil, onResume }) => (
            <div key={name} className="flex items-center justify-between gap-4 py-4">
              <div className="min-w-0">
                <p className="text-[14px] font-semibold text-zinc-950">{seats ? "Keep extra seats" : `Keep ${name}`}</p>
                <p className="mt-0.5 text-[13px] font-medium text-zinc-700">
                  Monthly payments continue from {accessUntil}.
                </p>
              </div>
              <button type="button" onClick={onResume} disabled={resuming} className="m3-btn m3-btn-filled h-8 shrink-0">
                {seats ? "Keep seats" : "Keep plan"}
              </button>
            </div>
          ))}
          {renewing.map(({ name, seats, accessUntil, onCancel }) => (
            <div key={name} className="flex items-center justify-between gap-4 py-4">
              <div className="min-w-0">
                <p className="text-[14px] font-semibold text-zinc-950">
                  {seats ? "Cancel extra seats" : cancelPlanLabel}
                </p>
                <p className="mt-0.5 text-[13px] font-medium text-zinc-700">
                  {seats
                    ? "Extra accounts disconnect at the end of the billing period."
                    : `You keep access until ${accessUntil}.`}
                </p>
              </div>
              <button type="button" onClick={onCancel} className="m3-btn m3-btn-outlined h-8 shrink-0">
                {seats ? "Cancel seats" : "Cancel plan"}
              </button>
            </div>
          ))}
        </BillingPanel>
      ) : null}
    </section>
  );
}
