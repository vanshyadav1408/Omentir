import HomePage, { homeMetadata } from "./home-page";

export const metadata = homeMetadata("en");

export default function Home() {
  return <HomePage />;
}
