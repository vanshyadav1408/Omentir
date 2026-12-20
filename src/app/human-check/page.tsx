import { createPageMetadata } from "../seo";
import { safeReturnPath } from "@/lib/safe-return-path";
import HumanCheckForm from "./human-check-form";

export const metadata = createPageMetadata({
  title: "Just a moment... - Omentir",
  description: "A quick check before omentir.com loads.",
  path: "/human-check",
  noIndex: true,
});

// Cloudflare's challenge-page palette and system font, not the site theme, so
// the page looks like the Cloudflare check visitors already know. Light by
// default, dark when the visitor's system asks for it, as Cloudflare does.
// Plain CSS on purpose: globals.css remaps Tailwind's white to the dark theme,
// and the root is color-scheme: dark, which would also turn the Turnstile box dark.
const CLOUDFLARE_PAGE_CSS = `
.cf-check { color-scheme: light; background: #ffffff; color: #313131; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
@media (prefers-color-scheme: dark) { .cf-check { color-scheme: dark; background: #222222; color: #d9d9d9; } }
/* The support chat bubble does not belong on the check page. */
#ph-conversations-widget-container { display: none !important; }
`;

export default async function HumanCheckPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next } = await searchParams;
  return (
    <div className="cf-check flex min-h-screen flex-col">
      <style>{CLOUDFLARE_PAGE_CSS}</style>
      <div className="mx-auto w-full max-w-[60rem] flex-1 px-6 pt-32">
        <HumanCheckForm next={safeReturnPath(next, "/")} />
      </div>
      <p className="px-6 py-8 text-center text-xs">Protected by Cloudflare Turnstile</p>
    </div>
  );
}
