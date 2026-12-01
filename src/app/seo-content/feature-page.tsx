import Link from "next/link";
import { CalPageHero } from "../marketing-shell";
import SquircleIcon from "../squircle-icon";
import { linkifyProducts } from "./product-links";
import {
  CtaBlock,
  familyCrumbs,
  FaqBlock,
  MarkdownTwinLink,
  pageJsonLd,
  RelatedLinks,
  SectionBody,
  SeoPageChrome,
} from "./shared";
import { type SeoContentPage, type SeoSection, type SeoThreadLine } from "./types";

/* Feature pages read as a product page: a centred hero, then every
   section in full as a row
   (heading left, text right). "first-week" is a highlighted band and
   "not-for" a caution card. Nothing is folded away. Sanity "highlights"
   are not shown as pills on purpose; they only feed the markdown twin. */
const FIRST_WEEK = "first-week";
const NOT_FOR = "not-for";

export default function FeaturePageView({ page }: { page: SeoContentPage }) {
  const path = `/features/${page.slug}`;
  const primary = page.primaryCta ?? { label: "Start with Omentir", href: "/signup" };

  const firstWeek = page.sections.find((section) => section.id === FIRST_WEEK);
  const notFor = page.sections.find((section) => section.id === NOT_FOR);
  const [lead, ...middle] = page.sections.filter(
    (section) => section !== firstWeek && section !== notFor,
  );

  return (
    <SeoPageChrome jsonLdId={`seo-features-${page.slug}-jsonld`} jsonLd={pageJsonLd("features", page)}>
      <CalPageHero
        crumbs={familyCrumbs("features", page.slug)}
        title={page.title}
        description={page.summary}
      >
        <div className="mt-8 flex w-full flex-col items-center justify-center gap-3 sm:w-auto sm:flex-row">
          <Link href={primary.href} className="site-btn site-btn-primary w-full sm:w-auto">
            {primary.label}
          </Link>
          {lead ? (
            <a href={`#${lead.id}`} className="site-btn site-btn-outline w-full sm:w-auto">
              How it works
            </a>
          ) : null}
        </div>
      </CalPageHero>

      <div className="cal-read cal-read-wide">
        <article className="feat-rows">
          {lead ? <FeatureRow section={lead} lead /> : null}

          {page.thread?.length ? <ThreadRow lines={page.thread} /> : null}
          {page.phases?.length ? (
            <StepsRow
              id="first-weeks"
              heading="First weeks"
              steps={page.phases.map((phase) => ({ title: phase.title, description: phase.detail }))}
            />
          ) : null}
          {page.setupSteps?.length ? (
            <StepsRow id="setup-steps" heading="Setup" steps={page.setupSteps} />
          ) : null}

          {middle.map((section) => (
            <FeatureRow key={section.id} section={section} />
          ))}

          {firstWeek ? (
            <section id={firstWeek.id} className="feat-band scroll-mt-28">
              <SquircleIcon icon="send" tone="blue" size={40} />
              <div className="min-w-0">
                <h2 className="cal-read-h2">{firstWeek.heading}</h2>
                <FullBody section={firstWeek} />
              </div>
            </section>
          ) : null}

          {notFor ? (
            <section id={notFor.id} className="feat-caution scroll-mt-28">
              <h2>{notFor.heading}</h2>
              <FullBody section={notFor} />
            </section>
          ) : null}
        </article>

        <div className="mx-auto mt-16 max-w-[44rem] space-y-14 md:mt-20 md:space-y-16">
          {page.relatedLinks ? <RelatedLinks links={page.relatedLinks} /> : null}
          <FaqBlock page={page} branded />
          <CtaBlock
            page={page}
            boxed
            title="Run this on the LinkedIn account you already use"
            body="Connect LinkedIn, fill Workspace, and try the motion in one place."
          />
          <MarkdownTwinLink path={path} title={page.title} />
        </div>
      </div>
    </SeoPageChrome>
  );
}

function FeatureRow({ section, lead = false }: { section: SeoSection; lead?: boolean }) {
  return (
    <section id={section.id} className={`feat-row scroll-mt-28${lead ? " is-lead" : ""}`}>
      <h2 className="feat-row-head">{section.heading}</h2>
      <FullBody section={section} />
    </section>
  );
}

/** Setup steps or first-week phases, as a numbered list inside a row. */
function StepsRow({
  id,
  heading,
  steps,
}: {
  id: string;
  heading: string;
  steps: ReadonlyArray<{ title: string; description: string }>;
}) {
  return (
    <section id={id} className="feat-row scroll-mt-28">
      <h2 className="feat-row-head">{heading}</h2>
      <ol className="feat-steps">
        {steps.map((step, index) => (
          <li key={step.title}>
            <span className="feat-steps-num" aria-hidden="true">
              {index + 1}
            </span>
            <div className="min-w-0">
              <p className="feat-steps-title">{linkifyProducts(step.title)}</p>
              <p className="feat-steps-text">{linkifyProducts(step.description)}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

const SPEAKERS: Record<SeoThreadLine["speaker"], string> = {
  you: "You",
  them: "Prospect",
  draft: "Draft to approve",
};

/** A sample conversation as a plain transcript inside a row. */
function ThreadRow({ lines }: { lines: SeoThreadLine[] }) {
  return (
    <section id="sample-thread" className="feat-row scroll-mt-28">
      <h2 className="feat-row-head">Sample thread</h2>
      <ol className="feat-thread">
        {lines.map((line, index) => (
          <li key={`${line.speaker}-${index}`} className={`is-${line.speaker}`}>
            <span className="feat-thread-who">{SPEAKERS[line.speaker]}</span>
            <p>{line.text}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

function FullBody({ section }: { section: SeoSection }) {
  return (
    <SectionBody
      id={section.id}
      paragraphs={section.paragraphs}
      bullets={section.bullets}
      code={section.code}
      className="feat-body"
    />
  );
}
