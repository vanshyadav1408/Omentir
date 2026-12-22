import { groq } from "next-sanity";

// Every query here reads a whole content type at once. Keep it that way: one
// query per page is what used up the plan's 250k monthly requests in December
// 2026 (see src/lib/cms/snapshot.ts).

const seoPageFields = groq`{
  family,
  "slug": slug.current,
  title,
  description,
  summary,
  publishedDate,
  updatedDate,
  keywords,
  layout,
  verdict,
  highlights,
  who,
  connect,
  ctaTitle,
  ctaBody,
  primaryCta,
  secondaryCta,
  sections[]{ id, heading, paragraphs, bullets, code },
  faqItems[]{ question, answer },
  relatedLinks[]{ label, href, description },
  setupSteps[]{ title, description },
  comparisonTable{ headers, rows[]{ dimension, cells } },
  roundupItems[]{ name, bestFor, watchFor, href },
  phases[]{ title, detail },
  thread[]{ speaker, text },
  ogImage,
  "ogUrl": ogImage.asset->url,
  "ogAlt": ogImage.alt
}`;

export const seoListQuery = groq`*[_type == "seoPage" && defined(family)] | order(title asc) ${seoPageFields}`;

export const seoPagesByFamilyQuery = groq`*[_type == "seoPage" && family == $family] | order(title asc) ${seoPageFields}`;

export const blogListQuery = groq`*[_type == "blogPost"] | order(publishedDate desc) {
  "slug": slug.current,
  title,
  description,
  publishedDate,
  updatedDate,
  category,
  readTime,
  bannerSrc,
  bannerAlt,
  banner,
  "bannerUrl": banner.asset->url,
  "bannerHotspotAlt": banner.alt,
  keywords,
  featuredInLlms,
  highIntent,
  body[]{
    ...,
    _type == "image" => {
      ...,
      alt,
      "src": asset->url
    }
  },
  faqItems[]{ question, answer }
}`;

export const helpListQuery = groq`*[_type == "helpArticle"] | order(question asc) {
  "slug": slug.current,
  question,
  description,
  keywords,
  cluster,
  publishedDate,
  updatedDate,
  paragraphs,
  prompt,
  faqItems[]{ question, answer },
  relatedSlugs
}`;

export const guideListQuery = groq`*[_type == "guide"] | order(title asc) {
  "slug": slug.current,
  title,
  description,
  query,
  kicker,
  cluster,
  publishedDate,
  updatedDate,
  keywords,
  answer,
  sections[]{
    heading,
    paragraphs,
    bullets,
    code,
    table{ headers, rows[]{ dimension, cells } },
    steps[]{ title, detail },
    thread[]{ speaker, text },
    contrast{ badLabel, bad, goodLabel, good },
    callout
  },
  faqItems[]{ question, answer },
  related[]{ label, href, description },
  relatedHeading,
  ogImage,
  "ogUrl": ogImage.asset->url,
  "ogAlt": ogImage.alt
}`;

export const legalListQuery = groq`*[_type == "legalPage"] {
  slug,
  title,
  description,
  lede,
  keywords,
  updatedDate,
  sections[]{ title, body }
}`;

// A page's text in another language: a lookup from each English piece to its
// translation, stored as JSON (see src/lib/cms/translation-units.ts). `head`
// holds the title and summary fields, which is all a list of pages needs.
// `family` is "" for everything but an SEO page.
export const translationListQuery = groq`*[_type == "pageTranslation"]{ locale, sourceType, family, slug, head, body }`;
