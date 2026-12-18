import PricingPage, { pricingMetadata } from "../../pricing-page";
import { setRequestLocale } from "../../site-locale-request";
import { installZhRendering } from "../../site-zh-render";

export const metadata = pricingMetadata("zh");

export default function ZhPricing() {
  setRequestLocale("zh");
  installZhRendering();
  return <PricingPage locale="zh" />;
}
