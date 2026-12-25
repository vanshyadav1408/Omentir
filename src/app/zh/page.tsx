import HomePage, { homeMetadata } from "../home-page";
import { setRequestLocale } from "../site-locale-request";
import { installZhRendering } from "../site-zh-render";

// Rebuilt every five minutes so the introductory price leaves the page when the
// offer ends (atTodaysPrice), with no deploy.
export const revalidate = 300;

export const metadata = homeMetadata("zh");

export default function ZhHome() {
  setRequestLocale("zh");
  installZhRendering();
  return <HomePage locale="zh" />;
}
