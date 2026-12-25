import HomePage, { homeMetadata } from "./home-page";

// Rebuilt every five minutes so the introductory price leaves the page when the
// offer ends (atTodaysPrice), with no deploy.
export const revalidate = 300;

export const metadata = homeMetadata("en");

export default function Home() {
  return <HomePage />;
}
