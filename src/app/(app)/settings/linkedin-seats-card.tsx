"use client";

import { useState } from "react";
import {
  extraSeatMonthlyPriceLabel,
  MAX_EXTRA_LINKEDIN_SEATS,
} from "@/lib/linkedin-seat-pricing";
import { TextField } from "@/app/ui/text-field";
import { BillingPanel, SubscriptionSummary } from "./monthly-subscription";

export default function LinkedInSeatsCard({
  includedAccounts,
  currentSeats,
  monthlyUsd,
  subscribed,
}: {
  includedAccounts: number;
  currentSeats: number;
  monthlyUsd?: number;
  subscribed: boolean;
}) {
  const [count, setCount] = useState(String(currentSeats || 1));
  const selected = Number(count);
  const valid = Number.isInteger(selected) && selected >= 1 && selected <= MAX_EXTRA_LINKEDIN_SEATS;
  const changing = currentSeats > 0;
  const canSubscribe = valid && selected !== currentSeats;
  const price = extraSeatMonthlyPriceLabel(selected === currentSeats ? monthlyUsd : undefined, selected);

  return (
    <section aria-label="Extra Seats" style={{ fontFamily: "var(--font-varta)" }}>
      <SubscriptionSummary
        isNew={!changing}
        items={[{
          name: "Extra Seats",
          price: changing ? extraSeatMonthlyPriceLabel(monthlyUsd, currentSeats) : null,
          detail: changing
            ? `${currentSeats} extra LinkedIn ${currentSeats === 1 ? "account" : "accounts"}`
            : subscribed
              ? `${includedAccounts} LinkedIn ${includedAccounts === 1 ? "account" : "accounts"} included in your plan`
              : "Subscribe first to add extra LinkedIn accounts.",
        }]}
      />
      {subscribed ? (
        <BillingPanel>
          <div className="flex items-center justify-between gap-4 py-4">
            <div>
              <label htmlFor="extra-seats-count" className="text-[14px] font-semibold text-zinc-950">
                Extra LinkedIn accounts
              </label>
              <p className="mt-0.5 text-[13px] font-medium text-zinc-700" aria-live="polite">
                {valid ? `${includedAccounts + selected} accounts in total` : `Choose 1 to ${MAX_EXTRA_LINKEDIN_SEATS} accounts.`}
              </p>
            </div>
            <div className="w-20 shrink-0">
              <TextField
                id="extra-seats-count"
                form=""
                type="number"
                inputMode="numeric"
                min={1}
                max={MAX_EXTRA_LINKEDIN_SEATS}
                value={count}
                error={!valid}
                onChange={(event) => setCount(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.preventDefault();
                }}
              />
            </div>
          </div>
          <div className="flex items-center justify-between gap-4 py-4">
            <div>
              <p className="text-[14px] font-semibold text-zinc-950">{changing && canSubscribe ? "New monthly total" : "Monthly total"}</p>
              <p className="mt-0.5 text-[13px] font-medium text-zinc-700" aria-live="polite">
                {valid ? price : null}
              </p>
            </div>
            {canSubscribe ? (
              <a href={`/checkout/seats?count=${selected}`} className="m3-btn m3-btn-filled h-8 shrink-0">
                Subscribe
              </a>
            ) : (
              <button type="button" disabled className="m3-btn m3-btn-filled h-8 shrink-0">
                Subscribe
              </button>
            )}
          </div>
        </BillingPanel>
      ) : null}
    </section>
  );
}
