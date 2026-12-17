import PricingPage, { pricingMetadata } from "../../pricing-page";

export const metadata = pricingMetadata("zh");

export default function ZhPricing() {
  return <PricingPage locale="zh" />;
}
