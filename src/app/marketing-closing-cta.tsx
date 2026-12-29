import Link from "next/link";
import GetStartedLink from "./get-started-link";
import { localePath, type SiteLocale } from "./site-locale";
import { siteT } from "./site-messages";

export default function MarketingClosingCta({
  className,
  locale = "en",
}: {
  className?: string;
  locale?: SiteLocale;
}) {
  const t = siteT(locale);
  return (
    <section className={className}>
      <h2 className="text-[1.75rem] font-semibold leading-tight tracking-tight text-[var(--md-sys-color-on-surface)] md:text-4xl">
        {t("Get started with Omentir")}
      </h2>
      <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
        <GetStartedLink className="site-btn site-btn-primary w-full sm:w-auto">
          {t("Get started")}
        </GetStartedLink>
        <Link href={localePath(locale, "/#features")} className="site-btn site-btn-secondary w-full sm:w-auto">
          {t("See how it works")}
        </Link>
      </div>
    </section>
  );
}
