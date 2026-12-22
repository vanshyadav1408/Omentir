import PricingPage, { pricingMetadata } from "../pricing-page";

// Rebuilt every five minutes so the Christmas price leaves the page when the
// offer ends (atTodaysPrice), with no deploy.
export const revalidate = 300;

export function generateMetadata() {
  return pricingMetadata("en");
}

export default function Pricing() {
  return <PricingPage />;
}
