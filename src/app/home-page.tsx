import Link from "next/link";
import CustomerLogoWall from "./customer-logo-wall";
import FaqSplitSection from "./faq-split-section";
import HomeInfo from "./home-info";
import HomeScrollActs from "./home-scroll-acts";
import HomeStory from "./home-story";
import { WinterRange } from "./home-winter-sky";
import { MarketingFooter, MarketingHeader } from "./marketing-shell";
import JsonLd from "./json-ld";
import PlanAwarePricingCards from "./plan-aware-pricing-cards";
import { localePath, type SiteLocale } from "./site-locale";
import { siteT } from "./site-messages";
import { atTodaysPrice, isChristmasOfferLive } from "@/lib/whop-plan-selection";
import {
  createFAQJsonLd,
  createPageMetadata,
  defaultTitle,
  organizationJsonLd,
  softwareApplicationJsonLd,
  websiteJsonLd,
} from "./seo";

/** The homepage in each language: src/app/page.tsx and src/app/zh/page.tsx
 *  render this and export its metadata. */
export function homeMetadata(locale: SiteLocale) {
  const t = siteT(locale);
  return createPageMetadata({
    title: t(defaultTitle),
    description: t(
      "Omentir finds ICP-fit buyers, drafts LinkedIn outreach from your profile, and helps turn interested replies into booked demos.",
    ),
    path: localePath(locale, "/"),
    keywords: [
      "convert LinkedIn users into customers",
      "AI LinkedIn outreach tool",
      "AI customer discovery",
      "book more demos",
    ].map(t),
  });
}

const faqItems = [
  {
    question: "What does Omentir actually do?",
    answer:
      "Omentir is an AI sales agent for LinkedIn. It finds buyers that match your ideal customer profile, sends personalized connection requests and messages from your own LinkedIn account, follows up automatically, and collects every reply in one unified inbox sorted by intent.",
  },
  {
    question: "What exactly do I get?",
    answer:
      "Everything you need to run LinkedIn outbound from one place: AI agents that find and score leads against your ideal customer profile, campaigns that send personalized connection requests, messages, and follow-ups from your account, message drafts you can edit or approve, a unified inbox for every reply, and daily sending limits that help protect your account.",
  },
  {
    question: "Is it safe for my LinkedIn account?",
    answer:
      "Omentir enforces daily invite and message limits and sends from your profile at a human pace. Those controls reduce sudden volume spikes, but you still own compliance with LinkedIn's rules.",
  },
  {
    question: "How much does Omentir cost?",
    answer:
      "Pro is $49 for your first 2 months, then $49/month. It includes one user, one LinkedIn account, 50 AI agents, unlimited leads, 50 campaigns, and API access. Enterprise includes unlimited users, unlimited LinkedIn accounts, and all Pro features, plus SSO, dedicated onboarding, and priority support.",
  },
  {
    question: "Is Omentir worth paying for?",
    answer:
      "Omentir is $49 for your first 2 months, then $49/month, with a minimum of three bookings per week or you pay nothing. If an eligible weekly guarantee is not met, you can apply for a full refund. If one customer is worth more than that to your business, a single conversion can cover the cost. Omentir is for founders who want a consistent LinkedIn outbound pipeline without paying separately for lead databases, sequencing tools, and an SDR team.",
  },
  {
    question: "How long does it take to get started?",
    answer:
      "Minutes. You connect your LinkedIn account, drop in your website or describe your ideal customer, and launch your first campaign. There is no onboarding call or sales process required.",
  },
  {
    question: "Who is Omentir built for?",
    answer:
      "Founders, solo operators, and small B2B sales teams that want a predictable outbound pipeline on LinkedIn without hiring SDRs or stitching together databases, sequencers, and inboxes.",
  },
];

/** Shown on the Chinese page only: the product a visitor signs up for is
 *  still in English, and the page should say so. */
const zhOnlyFaqItems = [
  {
    question: "Omentir 有中文界面吗？",
    answer: "目前没有。首页和定价页有中文版，产品界面和帮助文档还是英文。",
  },
];

export default function HomePage({ locale = "en" }: { locale?: SiteLocale }) {
  const t = siteT(locale);
  const faq = [
    ...faqItems.map((item) => ({ question: t(item.question), answer: t(atTodaysPrice(item.answer)) })),
    ...(locale === "zh" ? zhOnlyFaqItems : []),
  ];
  const jsonLd = [
    organizationJsonLd,
    websiteJsonLd,
    softwareApplicationJsonLd,
    createFAQJsonLd(faq),
  ];

  return (
    <main className="site-theme nx-home min-h-screen">
      <JsonLd id="home-jsonld" data={jsonLd} />
      <MarketingHeader transparentAtTop locale={locale} />
      <HomeScrollActs />

      <HomeStory locale={locale} />
      <HomeInfo locale={locale} />

      <div className="nx-rest">
        <CustomerLogoWall locale={locale} />
        <section id="pricing" aria-labelledby="home-pricing-heading" className="nx-info min-w-0">
          <h2 id="home-pricing-heading">
            {t("Pricing with a")} <em>{t("booking guarantee")}</em>
          </h2>
          <PlanAwarePricingCards site offerLive={isChristmasOfferLive()} className="mx-auto mt-12 w-full max-w-4xl" />
        </section>

        <FaqSplitSection items={faq} className="nx-faq" widthClass="nx-info" locale={locale} />

        <section aria-labelledby="nx-end-heading" className="nx-end">
          <i className="nx-stars" aria-hidden="true" />
          <WinterRange />
          <div>
            <h2 id="nx-end-heading">
              {locale === "zh" ? (
                <>
                  约到会议，建起你的<mark>销售管道</mark>。
                </>
              ) : (
                <>
                  Book meetings. <br />Build your <mark>revenue pipeline</mark>.
                </>
              )}
            </h2>
            <div className="nx-cta">
              <Link href="/signup" className="site-btn site-btn-primary">
                {t("Get started")}
              </Link>
              <Link href="/demo" className="site-btn site-btn-outline">
                {t("Book a demo")}
              </Link>
            </div>
          </div>
        </section>

        <MarketingFooter locale={locale} />
      </div>
    </main>
  );
}
