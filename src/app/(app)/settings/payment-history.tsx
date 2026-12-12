"use client";

import { useEffect, useState } from "react";
import { Skeleton } from "@/app/app-skeletons";
import { useWorkspaceTimeZone } from "@/app/workspace-time-zone";
import {
  BILLING_STATUS_LABELS,
  billingPaymentHasReceipt,
  formatBillingAmount,
  type BillingPayment,
  type BillingPaymentStatus,
} from "@/lib/billing-payments";
import { formatZonedDate } from "@/lib/time-zone";

type State =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; payments: BillingPayment[] };

const STATUS_CLS: Record<BillingPaymentStatus, string> = {
  paid: "border-emerald-200 bg-emerald-50 text-emerald-700",
  refunded: "border-zinc-200 bg-zinc-100 text-zinc-700",
  partially_refunded: "border-zinc-200 bg-zinc-100 text-zinc-700",
  disputed: "border-amber-200 bg-amber-50 text-amber-800",
  pending: "border-amber-200 bg-amber-50 text-amber-800",
  // The dark theme remaps the emerald/amber/zinc chips but not red, so this
  // one mixes the theme's error color the same way.
  failed:
    "border-[color-mix(in_srgb,var(--md-sys-color-error)_35%,transparent)] bg-[color-mix(in_srgb,var(--md-sys-color-error)_18%,transparent)] text-[var(--md-sys-color-error)]",
};

function detailLine(payment: BillingPayment) {
  if (payment.failureReason) return payment.failureReason;
  const money = (amount: number) => formatBillingAmount(amount, payment.currency);
  return [
    payment.kind,
    payment.paymentMethod,
    payment.promoCode ? `Code ${payment.promoCode}` : "",
    payment.refunded > 0 ? `Refunded ${money(payment.refunded)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

export default function PaymentHistory({ appSumo }: { appSumo: boolean }) {
  const timeZone = useWorkspaceTimeZone();
  const [state, setState] = useState<State>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    fetch("/api/billing/payments", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return (await response.json()) as { payments: BillingPayment[] };
      })
      .then((data) => {
        if (!cancelled) setState({ status: "ready", payments: data.payments || [] });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (state.status === "loading") {
    return (
      <div className="divide-y divide-zinc-100 rounded-md border border-zinc-200 bg-white" aria-busy="true">
        {[0, 1, 2].map((row) => (
          <div key={row} className="flex items-center gap-4 px-4 py-4">
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="h-3.5 flex-1" />
            <Skeleton className="h-3.5 w-16" />
          </div>
        ))}
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <p className="rounded-md border border-zinc-200 bg-white px-4 py-3.5 text-[13px] text-zinc-700" role="alert">
        Could not load your payments. Refresh the page to try again.
      </p>
    );
  }

  if (!state.payments.length) {
    return (
      <p className="rounded-md border border-zinc-200 bg-white px-4 py-3.5 text-[13px] text-zinc-700">
        {appSumo
          ? "No payments here. Your license purchase is in your AppSumo account."
          : "No payments yet."}
      </p>
    );
  }

  return (
    <div className="divide-y divide-zinc-100 rounded-md border border-zinc-200 bg-white">
      {state.payments.map((payment) => (
        <div
          key={payment.id}
          className="flex flex-col gap-2 px-4 py-3.5 sm:flex-row sm:items-center sm:gap-4"
        >
          <span className="shrink-0 text-[13px] font-medium text-zinc-700 sm:w-28">
            {formatZonedDate(payment.createdAt, timeZone)}
          </span>
          <div className="min-w-0 flex-1">
            <div
              style={{ fontFamily: "var(--font-varta)" }}
              className="text-[14px] font-semibold text-zinc-950"
            >
              {payment.description}
            </div>
            <p className="mt-0.5 line-clamp-2 text-[12px] text-zinc-600">{detailLine(payment)}</p>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <span className="text-[14px] font-semibold tabular-nums text-zinc-950">
              {formatBillingAmount(payment.total, payment.currency)}
            </span>
            <span
              className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${STATUS_CLS[payment.status]}`}
            >
              {BILLING_STATUS_LABELS[payment.status]}
            </span>
            {billingPaymentHasReceipt(payment.status) ? (
              <a
                href={`/api/billing/payments/${payment.id}/receipt`}
                download
                className="m3-btn m3-btn-outlined h-8 gap-1 px-2.5 text-xs"
              >
                <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 4v11" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="5" y1="20" x2="19" y2="20" />
                </svg>
                Receipt
              </a>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
}
