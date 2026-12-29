"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { pricingPlans } from "./pricing-plans";
import { englishPathOf } from "./site-locale";

const proCheckout = pricingPlans.find((plan) => plan.name === "Pro")!.href;

/**
 * "Get started" opens signup, except on the pricing page: there the visitor has
 * read the price (the offer banner leads there too), so it buys Pro. Checkout
 * sends signed-out people through signup first.
 */
export default function GetStartedLink({
  className,
  onClick,
  children,
}: {
  className: string;
  onClick?: () => void;
  children: ReactNode;
}) {
  const pathname = usePathname() ?? "";
  if ((englishPathOf(pathname) ?? pathname) === "/pricing") {
    // A plain link, because next/link would prefetch checkout (see PlanLink).
    return (
      <a href={proCheckout} onClick={onClick} className={className}>
        {children}
      </a>
    );
  }
  return (
    <Link href="/signup" onClick={onClick} className={className}>
      {children}
    </Link>
  );
}
