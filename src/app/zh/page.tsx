import HomePage, { homeMetadata } from "../home-page";
import { setRequestLocale } from "../site-locale-request";
import { installZhRendering } from "../site-zh-render";

export const metadata = homeMetadata("zh");

export default function ZhHome() {
  setRequestLocale("zh");
  installZhRendering();
  return <HomePage locale="zh" />;
}
