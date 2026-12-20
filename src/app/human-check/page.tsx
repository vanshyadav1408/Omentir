import { createPageMetadata } from "../seo";
import { safeReturnPath } from "@/lib/safe-return-path";
import HumanCheckForm from "./human-check-form";

export const metadata = createPageMetadata({
  title: "Just a moment... - Omentir",
  description: "A quick check before omentir.com loads.",
  path: "/human-check",
  noIndex: true,
});

/** Laid out like Cloudflare's standard challenge page, in the site's dark theme. */
export default async function HumanCheckPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next } = await searchParams;
  return (
    <div className="site-theme flex min-h-screen flex-col">
      <div className="mx-auto w-full max-w-[60rem] flex-1 px-6 pt-[18vh]">
        <HumanCheckForm next={safeReturnPath(next, "/")} />
      </div>
      <p className="px-6 py-8 text-center text-xs text-[var(--site-text-3)]">
        Protected by Cloudflare Turnstile
      </p>
    </div>
  );
}
