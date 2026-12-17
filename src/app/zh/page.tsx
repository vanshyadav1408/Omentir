import HomePage, { homeMetadata } from "../home-page";

export const metadata = homeMetadata("zh");

export default function ZhHome() {
  return <HomePage locale="zh" />;
}
