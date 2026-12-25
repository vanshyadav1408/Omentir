import PricingPage, { pricingMetadata } from "../../pricing-page";
import { setRequestLocale } from "../../site-locale-request";
import { installZhRendering } from "../../site-zh-render";

// Rebuilt every five minutes so the introductory price leaves the page when the
// offer ends (atTodaysPrice), with no deploy.
export const revalidate = 300;

export function generateMetadata() {
  return pricingMetadata("zh");
}

export default function ZhPricing() {
  setRequestLocale("zh");
  installZhRendering();
  return <PricingPage locale="zh" />;
}
