import CustomerLogoWall from "./customer-logo-wall";
import FaqSplitSection from "./faq-split-section";
import JsonLd from "./json-ld";
import MarketingClosingCta from "./marketing-closing-cta";
import { MarketingFooter, MarketingHeader } from "./marketing-shell";
import PlanAwarePricingCards from "./plan-aware-pricing-cards";
import {
  createBreadcrumbJsonLd,
  createFAQJsonLd,
  createPageMetadata,
  siteUrl,
  softwareApplicationJsonLd,
} from "./seo";
import { localePath, type SiteLocale } from "./site-locale";
import { siteT } from "./site-messages";
import { atTodaysPrice, isChristmasOfferLive } from "@/lib/whop-plan-selection";

/** The pricing page in each language: src/app/pricing/page.tsx and
 *  src/app/zh/pricing/page.tsx render this and export its metadata. */
export function pricingMetadata(locale: SiteLocale) {
  const t = siteT(locale);
  return createPageMetadata({
    title: t(atTodaysPrice("Omentir pricing: 2 months of Pro for $49, Enterprise custom")),
    description: t(
      atTodaysPrice(
        "Omentir pricing for founders and sales teams running LinkedIn outbound with AI: 2 months of Pro for $49, then $49 a month. Enterprise for teams that need SSO.",
      ),
    ),
    path: localePath(locale, "/pricing"),
    keywords: ["Omentir pricing", "LinkedIn outreach pricing", "AI sales software pricing"].map(t),
  });
}

const faqItems = [
  {
    question: "Which Omentir plan should I start with?",
    answer:
      "Choose Pro when you want to start right away. It is $49 for your first 2 months, then $49/month. Choose Enterprise when your team needs SSO, dedicated onboarding, or priority support.",
  },
  {
    question: "What is included in each plan?",
    answer:
      "Pro includes one user, one LinkedIn account, 50 AI agents, unlimited leads per day, 50 campaigns, AI automated campaigns, API access, and email customer support. Enterprise includes unlimited users, unlimited LinkedIn accounts, all Pro features, plus SSO, dedicated onboarding, and priority support.",
  },
  {
    question: "What is the booking guarantee?",
    answer:
      "You get a minimum of three bookings per week or you pay nothing. If an eligible weekly guarantee is not met, you can apply for a full refund.",
  },
  {
    question: "How do I get Enterprise?",
    answer:
      "Book a call to discuss your team's SSO, onboarding, and support needs.",
  },
  {
    question: "Can I self-host Omentir instead of paying?",
    answer:
      "Yes. Omentir is open source under the MIT license, and the repository ships with a Docker setup for running it on your own infrastructure with your own Firebase, AI provider, and residential proxy accounts. The paid plans are the managed version: we run the servers, providers, updates, and support for you.",
  },
  {
    question: "Is Omentir worth paying for?",
    answer:
      "Omentir is $49 for your first 2 months, then $49/month, with a minimum of three bookings per week or you pay nothing. It is for founders who want a consistent LinkedIn outbound pipeline without paying separately for lead databases, sequencing tools, and an SDR team.",
  },
  {
    question: "Can I control sending limits?",
    answer:
      "Yes. Omentir is built around safe, human-paced outreach. Users can control sending limits from Settings, and campaigns still respect LinkedIn provider, billing, and infrastructure limits.",
  },
] as const;

export default function PricingPage({ locale = "en" }: { locale?: SiteLocale }) {
  const t = siteT(locale);
  const faq = faqItems.map((item) => ({ question: t(item.question), answer: t(atTodaysPrice(item.answer)) }));
  const jsonLd = [
    softwareApplicationJsonLd,
    createBreadcrumbJsonLd([
      { name: t("Home"), url: `${siteUrl}${localePath(locale, "/")}` },
      { name: t("Pricing"), url: `${siteUrl}${localePath(locale, "/pricing")}` },
    ]),
    createFAQJsonLd(faq),
  ];

  return (
    <>
      <JsonLd id="pricing-jsonld" data={jsonLd} />
      <main className="site-theme min-h-screen overflow-x-hidden">
        <MarketingHeader transparentAtTop locale={locale} />
        <div className="relative">
          <section className="omentir-primary-width relative z-10 min-w-0 pt-28 md:pt-36">
            <h1 className="text-center text-[2.5rem] font-normal leading-[1.15] tracking-[-0.025em] text-[var(--md-sys-color-on-surface)] md:text-[3.25rem]">
              {t("Pricing")}
            </h1>
            <PlanAwarePricingCards site offerLive={isChristmasOfferLive()} className="mx-auto mt-10 max-w-4xl md:mt-12" />
            <p className="mx-auto mt-8 max-w-2xl text-center text-sm font-normal leading-6 text-[var(--md-sys-color-on-surface-variant)] md:mt-10">
              {t("LinkedIn provider, billing, and infrastructure limits may apply. Users control sending limits from Settings.")}
            </p>
          </section>

          <div className="relative z-10 pt-16 md:pt-24">
            <CustomerLogoWall headingId="pricing-customer-logo-wall" locale={locale} />
          </div>

          <FaqSplitSection
            items={faq}
            className="relative z-10 mt-16 md:mt-24"
            locale={locale}
          />

          <MarketingClosingCta
            locale={locale}
            className="relative z-10 mx-auto w-full max-w-4xl min-w-0 px-4 py-24 text-center md:px-8 md:py-32"
          />
        </div>
        <MarketingFooter locale={locale} />
      </main>
    </>
  );
}
