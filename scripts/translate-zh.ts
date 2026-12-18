/**
 * Translates the public site into Simplified Chinese. One command, run again
 * whenever English text changes:
 *
 *   bun run translate:zh
 *
 * It does two jobs, and both only translate what has no Chinese yet.
 *
 * 1. CMS pages (blogs, guides, help, SEO pages, legal). Each page's text is
 *    cut into units (src/lib/cms/translation-units.ts) and the Chinese is
 *    stored in the CMS as a `pageTranslation` document, which /zh reads.
 * 2. Text in the code (page copy, labels, the sample screens). A development
 *    server lists the English it met on /zh pages with no Chinese
 *    (src/app/site-zh-render.ts). Those lines are translated into
 *    src/app/site-messages.zh.json. To pick up new text, open the /zh pages
 *    on the dev server first, or pass --crawl=http://localhost:3000.
 *    Text of client components goes to site-messages.client.zh.json, the
 *    part a browser downloads. It is also read straight from their source,
 *    because a client component shows text (an error, a result) that no
 *    first render of the page contains.
 *
 * Every translation is checked before it is stored. Code confirms that each
 * number, link, address and placeholder of the English is still there. Then a
 * second model call reads the English beside the Chinese and reports only
 * real errors (meaning changed, a fact added or dropped, a wrong term), with
 * a correction that is checked the same way. --review runs that check over
 * everything already stored, and writes what it changed to REVIEW_LOG.
 *
 * Flags: --only=cms|ui, --type=blogPost, --slug=some-slug, --limit=20,
 * --concurrency=6, --force (translate a page again from nothing),
 * --review (check stored translations again), --sample=50 (with --review,
 * that many pages picked at random), --dry-run (change nothing).
 * REVIEW_MODEL names a different model for the check.
 *
 * The check can also be done outside this script (by a person, or by an AI
 * session that reads files), which costs no API calls:
 *   --review-export=<folder> writes the stored CMS translations there as
 *     chunk-NNN.jsonl files beside rules.md, the reviewer's instructions.
 *   --review-apply=<folder> reads the chunk-NNN.fixes.json files a reviewer
 *     left there and stores each correction that passes the same tests.
 *     --reviewer=<name> is recorded on the pages it changes.
 *
 * The model comes from TRANSLATE_MODEL, else CLAUDE_MODEL. There is no default
 * in code, as elsewhere in this project.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { createClient } from "next-sanity";
import { z } from "zod";
import { mapBlogPost, mapGuide, mapHelpDraft, mapLegalPage, mapSeoPage } from "../src/lib/cms/mappers";
import { collectUnits, parseTranslationMap } from "../src/lib/cms/translation-units";
import { isWording } from "../src/lib/i18n-jsx/translate";
import {
  blogBySlugQuery,
  blogSlugsQuery,
  guideListQuery,
  helpListQuery,
  legalListQuery,
  seoPagesByFamilyQuery,
} from "../src/sanity/lib/queries";
import type { SeoFamily } from "../src/app/seo-content/types";
import { ZH } from "../src/app/site-messages";
import { ZH_MISSING_FILE } from "../src/app/site-zh-missing";
import { ZH_ROUTES } from "../src/app/zh/routes";

const LOCALE = "zh";
const APP_DIR = path.join(process.cwd(), "src", "app");
const UI_TABLE_FILE = path.join(APP_DIR, "site-messages.zh.json");
const CLIENT_TABLE_FILE = path.join(APP_DIR, "site-messages.client.zh.json");
const CLIENT_PRAGMA = "@jsxImportSource @/lib/i18n-jsx/client";
const FAMILIES: SeoFamily[] = ["features", "comparisons", "integrations", "use-cases", "alternatives"];

function flag(name: string) {
  const prefix = `--${name}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}
const DRY_RUN = process.argv.includes("--dry-run");
const FORCE = process.argv.includes("--force");
const REVIEW = process.argv.includes("--review");
const REVIEW_LOG = path.join(process.cwd(), "node_modules", ".cache", "omentir-zh-review.jsonl");
const REVIEW_EXPORT = flag("review-export");
const REVIEW_APPLY = flag("review-apply");
const ONLY = flag("only");
const CONCURRENCY = Number(flag("concurrency") ?? 6);

const model = process.env.TRANSLATE_MODEL?.trim() || process.env.CLAUDE_MODEL?.trim() || "";
if (!model && (!DRY_RUN || REVIEW)) {
  console.error("Set TRANSLATE_MODEL or CLAUDE_MODEL. There is no default model.");
  process.exit(1);
}
const reviewModel = process.env.REVIEW_MODEL?.trim() || model;
// The key and the address are both stated here. A shell can carry its own
// ANTHROPIC_BASE_URL or ANTHROPIC_AUTH_TOKEN (an AI coding session does), and
// the SDK would otherwise send this project's key to that address.
const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
  authToken: null,
  baseURL: "https://api.anthropic.com",
  // A full run sends many requests at once, so a rate limit is waited out.
  maxRetries: 6,
});

const ABOUT = `Omentir is a LinkedIn outreach tool for B2B founders and small sales teams. It finds leads that fit the customer's buyer profile, writes and sends LinkedIn messages from the customer's own LinkedIn account, and keeps the replies in one inbox. It can also be run from AI tools such as ChatGPT and Claude.`;

/** The house rules. The translator writes to them and the reviewer checks
 *  against them, so the two cannot disagree about what is correct. */
const RULES = `How to write:
- Write as a native Chinese B2B software writer would: plain, direct, short sentences. Translate the meaning, not word by word.
- No hype and no slogans the English does not have. Keep every fact, number, price, limit and condition exactly. Do not add, soften or drop a claim.
- Address the reader as 你, never 您.
- Translate every ordinary word. Do not leave an English word such as "definition" or "operator" inside a Chinese sentence. Only the names listed below stay in English.
- Never use a dash as punctuation: no —, no ——, no –. Use ，、：。 or start a new sentence.
- Use Chinese punctuation (，。：？！“”（）). Put a space between Chinese and Latin letters or digits: Omentir 的 AI，每月 $49。
- Sample messages, chat lines, LinkedIn message templates and example replies are content too. Write them in natural Mandarin, the way a person would type them.

Keep in English, exactly as written:
- Omentir, LinkedIn, and every other product, company or person name. A common word that only describes a kind of person or thing (a recruiter, a sponsor, a webinar) is not a name: translate it.
- URLs, email addresses, file names, code, commands, keyboard keys.
- Acronyms such as API, MCP, CRM, ICP, SDR, SSO, B2B, SaaS, AI.
- Names of buttons, tabs, menus and settings inside the Omentir app (Agents, Leads, Campaigns, Settings and so on). The app is in English, so the reader has to find the English word.

Markup to preserve:
- <m0>…</m0> wraps a run of formatted or linked text. Keep each tag exactly once, around the matching words. Never nest or drop one.
- {0}, {1} are slots that are filled in later with a link, a number or a name. Keep each exactly once and put it where Chinese word order wants it.
- Markdown links [text](url): translate the text, keep the url. Keep **bold** markers, list markers and line breaks.
- A leading number or slot with a period, as in "3. Billing" or "{0}. Billing", is a numbered heading. Keep the number, the period and the space exactly, and translate only the heading: "{0}. 账单".

Terms: lead 线索. lead finder 线索查找. outreach 外联. campaign 外联活动. AI agent AI 智能体. inbox 收件箱. reply 回复. follow-up 跟进. connection request or invite 连接邀请. demo 演示. booking 预约. pipeline 销售管道. workspace 工作区 (but capitalised Workspace is the tab in the Omentir app and stays English). warmup 预热. account safety 账号安全. pricing 定价. free tools 免费工具. use case 使用场景. alternative 替代方案. self-hosting 自托管. open source 开源. buyer 买家. prospect 潜在客户. buyer profile or ideal customer profile 客户画像. founder 创始人. sales team 销售团队. account (a company you sell to, not a login) 客户. onboarding (of a new customer or user, not of an employee) 新用户引导. closed-won 赢单. closed-lost 丢单. post (on LinkedIn) 帖子. playbook 实战手册. invite note or connection note 邀请附言.`;

const SYSTEM = `You translate the English text of omentir.com into Simplified Chinese for readers in mainland China and Taiwan.

${ABOUT}

${RULES}

An item that is only a name, a number or code needs no translation: return it unchanged.
Return one entry for every item, with the same id.`;

const REVIEW_SYSTEM = `You check Simplified Chinese translations of omentir.com text against the English they were made from. Each item has the English ("en") and its translation ("zh"). The Chinese must say exactly what the English says: nothing added, nothing dropped, nothing changed.

${ABOUT}

The translations were written to these rules. Text that follows them is correct:

${RULES}

Report an item only when it has a real error:
- The meaning is changed, reversed, weakened or strengthened. A condition, limit, exception or "not" is lost.
- A fact, number, price, date, name, step or claim is added, dropped or altered.
- A term is translated wrongly for B2B sales software, or against the term list above.
- English is left untranslated that the rules say to translate, or a name, code, URL or app label that must stay English was translated.
- A tag such as <m0> or a slot such as {0} wraps or sits beside the wrong words.
- 您 is used, or a dash is used as punctuation.
- The Chinese is ungrammatical or would confuse a native reader.

Do not report style. A natural translation that is not word for word is correct. Most items are correct, so report few.

For each item you report, give "issue" (a few English words) and "zh": the corrected translation of the WHOLE item, every sentence of it, not only the part you changed. It replaces the old translation entirely, follows the rules, and has the same tags and slots as the English. An item marked "check" already failed an automatic test named there: decide whether the Chinese is really wrong, and correct it if so.`;

const Output = z.object({ items: z.array(z.object({ id: z.number(), zh: z.string() })) });
const ReviewOutput = z.object({
  problems: z.array(z.object({ id: z.number(), issue: z.string(), zh: z.string() })),
});

const usage = { input: 0, output: 0, requests: 0 };
const reviewUsage = { input: 0, output: 0, requests: 0, checked: 0, corrected: 0, unresolved: 0 };

function slotsOf(text: string) {
  return [...text.matchAll(/<\/?m\d+>|\{\d+\}/g)].map((match) => match[0]).sort().join(" ");
}

/** Code fixes what code can: a dash that slipped through becomes a comma,
 *  and the formal 您 becomes 你. */
function tidy(zh: string) {
  return zh
    .replace(/您/g, "你")
    .replace(/\s*(——|—)\s*/g, "，")
    .replace(/(\d)\s*–\s*(\d)/g, "$1-$2")
    .replace(/\s*–\s*/g, "，")
    .replace(/，([，。：？！])/g, "$1")
    .trim();
}

/** What of the English must appear unchanged in the Chinese and does not: a
 *  number, an address, an email, a [placeholder] or a tool_name. These are
 *  facts a reader acts on, and code can check them exactly. */
function lostFacts(english: string, zh: string) {
  const plain = (text: string) => text.replace(/<\/?m\d+>|\{\d+\}/g, " ");
  const source = plain(english);
  const target = plain(zh);
  const flat = target.replace(/(\d),(?=\d)/g, "$1");
  const lost: string[] = [];
  for (const number of source.match(/\d[\d,]*(?:\.\d+)?/g) ?? []) {
    const digits = number.replace(/,/g, "").replace(/\.$/, "");
    if (!flat.includes(digits)) lost.push(number);
  }
  const literal = /https?:\/\/[^\s)\]"'<>]+|[\w.+-]+@[\w-]+\.[\w.]+|\[[A-Za-z][\w /-]*\]|\b[a-z]+(?:_[a-z0-9]+)+\b/g;
  for (const piece of source.match(literal) ?? []) {
    if (!target.includes(piece.replace(/[.,;:]+$/, ""))) lost.push(piece);
  }
  return [...new Set(lost)];
}

/** Whether `zh` may replace the translation of `english`: it keeps the tags
 *  and slots, and loses no fact the current translation kept. */
function acceptable(english: string, zh: string) {
  return Boolean(zh) && slotsOf(zh) === slotsOf(english);
}

/** Whether a correction still holds the whole item. A reviewer that returns
 *  only the sentence it changed would delete the rest of the paragraph, so a
 *  much shorter correction is refused, unless it has as much Chinese as
 *  before: then it only replaced English words that had been left in. */
function whole(before: string, after: string) {
  const chinese = (text: string) => text.match(/[\u3400-\u9fff]/g)?.length ?? 0;
  return after.length >= before.length * 0.75 || chinese(after) >= chinese(before);
}

async function reviewBatch(pairs: Array<[string, string]>, context: string) {
  const items = pairs.map(([en, zh], id) => {
    const lost = lostFacts(en, zh);
    return lost.length ? { id, en, zh, check: `missing from the Chinese: ${lost.join(", ")}` } : { id, en, zh };
  });
  const response = await anthropic.messages.parse({
    model: reviewModel,
    max_tokens: 16000,
    system: REVIEW_SYSTEM,
    messages: [{ role: "user", content: `${context}\n\nCheck each item.\n\n${JSON.stringify(items)}` }],
    output_config: { format: zodOutputFormat(ReviewOutput) },
  });
  reviewUsage.requests += 1;
  reviewUsage.input += response.usage.input_tokens;
  reviewUsage.output += response.usage.output_tokens;
  if (response.stop_reason !== "end_turn" || !response.parsed_output) {
    throw new Error(`reviewer stopped with ${response.stop_reason}`);
  }
  const fixes = new Map<string, { zh: string; issue: string }>();
  for (const problem of response.parsed_output.problems) {
    const pair = pairs[problem.id];
    if (!pair) continue;
    const zh = tidy(problem.zh);
    if (zh === pair[1]) continue;
    // A correction is held to the same tests as a translation. It may not
    // lose a fact the first translation had, and it may not drop part of
    // the item.
    if (whole(pair[1], zh) && acceptable(pair[0], zh) && lostFacts(pair[0], zh).length <= lostFacts(pair[0], pair[1]).length) {
      fixes.set(pair[0], { zh, issue: problem.issue });
    } else reviewUsage.unresolved += 1;
  }
  return fixes;
}

/** Checks translations against their English and returns the corrections,
 *  keyed by the English. A failed request leaves its items as they were. */
async function reviewAll(pairs: Array<[string, string]>, context: string, where: string) {
  const fixes = new Map<string, { zh: string; issue: string }>();
  const batches: Array<Array<[string, string]>> = [];
  let batch: Array<[string, string]> = [];
  let size = 0;
  for (const pair of pairs) {
    // A name, a number or code that was kept as it is has nothing to check.
    if (pair[0] === pair[1] && !/\s/.test(pair[0].trim())) continue;
    if (batch.length && (size + pair[0].length > 5000 || batch.length >= 40)) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(pair);
    size += pair[0].length;
  }
  if (batch.length) batches.push(batch);
  for (const group of batches) {
    try {
      const found = await reviewBatch(group, context);
      reviewUsage.checked += group.length;
      for (const [english, fix] of found) {
        fixes.set(english, fix);
        reviewUsage.corrected += 1;
        const before = group.find((pair) => pair[0] === english)?.[1];
        try {
          mkdirSync(path.dirname(REVIEW_LOG), { recursive: true });
          appendFileSync(REVIEW_LOG, `${JSON.stringify({ where, issue: fix.issue, english, before, after: fix.zh })}\n`);
        } catch {
          // The log is for a person to read afterwards. The run goes on.
        }
      }
    } catch (error) {
      console.warn(`  review failed for ${group.length} items in ${where} (${(error as Error).message})`);
    }
  }
  return fixes;
}

async function translateBatch(texts: string[], context: string): Promise<Map<string, string>> {
  const items = texts.map((text, id) => ({ id, text }));
  const response = await anthropic.messages.parse({
    model,
    max_tokens: 16000,
    system: SYSTEM,
    messages: [{ role: "user", content: `${context}\n\nTranslate each item.\n\n${JSON.stringify(items)}` }],
    output_config: { format: zodOutputFormat(Output) },
  });
  usage.requests += 1;
  usage.input += response.usage.input_tokens;
  usage.output += response.usage.output_tokens;
  if (response.stop_reason !== "end_turn" || !response.parsed_output) {
    throw new Error(`model stopped with ${response.stop_reason}`);
  }
  const translated = new Map<string, string>();
  for (const item of response.parsed_output.items) {
    const english = texts[item.id];
    if (english === undefined) continue;
    const zh = tidy(item.zh);
    // A translation that lost a tag or a slot would lose a link on the page.
    if (zh && slotsOf(zh) === slotsOf(english)) translated.set(english, zh);
  }
  return translated;
}

/** Translates `texts`, a few thousand characters per request, then has every
 *  result checked. Text the model got wrong once is asked for a second time,
 *  on its own. What still fails is left out, so it stays English on the site
 *  and is retried on the next run. */
async function translateAll(texts: string[], context: string, where: string): Promise<Map<string, string>> {
  const done = new Map<string, string>();
  const batches: string[][] = [];
  let batch: string[] = [];
  let size = 0;
  for (const text of texts) {
    if (batch.length && (size + text.length > 6000 || batch.length >= 40)) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(text);
    size += text.length;
  }
  if (batch.length) batches.push(batch);
  for (const group of batches) {
    try {
      for (const [english, zh] of await translateBatch(group, context)) done.set(english, zh);
    } catch (error) {
      console.warn(`  batch failed (${(error as Error).message}), retrying its items one at a time`);
    }
    for (const text of group) {
      if (done.has(text)) continue;
      try {
        const retry = await translateBatch([text], context);
        const zh = retry.get(text);
        if (zh) done.set(text, zh);
      } catch {
        // Left for the next run.
      }
    }
  }
  for (const [english, fix] of await reviewAll([...done], context, where)) done.set(english, fix.zh);
  return done;
}

async function pool<T>(items: T[], size: number, work: (item: T, index: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        await work(items[index]!, index);
      }
    })
  );
}

// ---------------------------------------------------------------- CMS pages

type Source = { sourceType: string; family: string; slug: string; title: string; page: unknown };

const sanity = createClient({
  projectId: process.env.NEXT_PUBLIC_SANITY_PROJECT_ID || "",
  dataset: process.env.NEXT_PUBLIC_SANITY_DATASET || "production",
  apiVersion: (process.env.NEXT_PUBLIC_SANITY_API_VERSION || "2025-01-01").replace(/^v/, ""),
  token: process.env.SANITY_API_WRITE_TOKEN,
  useCdn: false,
  perspective: "published",
});

function translationId(source: Pick<Source, "sourceType" | "family" | "slug">) {
  const hash = createHash("sha1").update(`${source.sourceType}/${source.family}/${source.slug}`).digest("hex");
  return `i18n-${LOCALE}-${hash.slice(0, 24)}`;
}

async function loadSources(): Promise<Source[]> {
  const sources: Source[] = [];
  const wanted = (type: string) => !flag("type") || flag("type") === type;
  if (wanted("seoPage")) {
    for (const family of FAMILIES) {
      const rows = await sanity.fetch<unknown[]>(seoPagesByFamilyQuery, { family });
      for (const row of rows) {
        const page = mapSeoPage(row, family);
        if (page) sources.push({ sourceType: "seoPage", family, slug: page.slug, title: page.title, page });
      }
    }
  }
  if (wanted("guide")) {
    for (const row of await sanity.fetch<unknown[]>(guideListQuery)) {
      const page = mapGuide(row);
      if (page) sources.push({ sourceType: "guide", family: "", slug: page.slug, title: page.title, page });
    }
  }
  if (wanted("helpArticle")) {
    for (const row of await sanity.fetch<unknown[]>(helpListQuery)) {
      const page = mapHelpDraft(row);
      if (page) sources.push({ sourceType: "helpArticle", family: "", slug: page.slug, title: page.question, page });
    }
  }
  if (wanted("legalPage")) {
    for (const row of await sanity.fetch<unknown[]>(legalListQuery)) {
      const page = mapLegalPage(row);
      if (page) sources.push({ sourceType: "legalPage", family: "", slug: page.slug, title: page.title, page });
    }
  }
  if (wanted("blogPost")) {
    const slugs = (await sanity.fetch<Array<{ slug?: string }>>(blogSlugsQuery)).map((row) => row.slug).filter(Boolean);
    await pool(slugs as string[], 8, async (slug) => {
      const page = mapBlogPost(await sanity.fetch<unknown>(blogBySlugQuery, { slug }));
      if (page) sources.push({ sourceType: "blogPost", family: "", slug: page.slug, title: page.title, page });
    });
  }
  const slug = flag("slug");
  const filtered = slug ? sources.filter((source) => source.slug === slug) : sources;
  filtered.sort((a, b) => `${a.sourceType}/${a.family}/${a.slug}`.localeCompare(`${b.sourceType}/${b.family}/${b.slug}`));
  return filtered;
}

const KIND: Record<string, string> = {
  seoPage: "a product marketing page",
  blogPost: "a blog article",
  guide: "a short how-to guide",
  helpArticle: "a help article about using the Omentir app",
  legalPage: "a legal page. Translate it precisely and formally, without changing what it commits to",
};

async function translateCms() {
  const sources = await loadSources();
  const stored = await sanity.fetch<Array<{ _id: string; head?: string; body?: string }>>(
    `*[_type == "pageTranslation" && locale == $locale]{ _id, head, body }`,
    { locale: LOCALE }
  );
  const existing = new Map(stored.map((doc) => [doc._id, doc]));

  const jobs = sources
    .map((source) => {
      const units = collectUnits(source.page);
      const doc = existing.get(translationId(source));
      const known = FORCE ? {} : parseTranslationMap(doc?.head, doc?.body);
      const missing = [...units.head, ...units.body].filter((unit) => !(unit in known));
      // A stored entry for wording the page no longer has is dropped on write.
      const stale = Object.keys(known).length > units.head.length + units.body.length;
      return { source, units, known, missing, stale };
    })
    .filter((job) => job.missing.length > 0 || job.stale);

  const limit = Number(flag("limit") ?? jobs.length);
  const todo = jobs.slice(0, limit);
  const characters = todo.reduce((sum, job) => sum + job.missing.reduce((n, unit) => n + unit.length, 0), 0);
  console.log(
    `CMS: ${sources.length} pages, ${jobs.length} need work, doing ${todo.length} (${characters.toLocaleString()} characters to translate)`
  );
  if (DRY_RUN) return;

  let finished = 0;
  let incomplete = 0;
  await pool(todo, CONCURRENCY, async (job) => {
    const { source, units, known, missing } = job;
    const context = `These items are from ${KIND[source.sourceType] ?? "a page"} on omentir.com titled "${source.title}".`;
    let translated = new Map<string, string>();
    try {
      translated = await translateAll(missing, context, `${source.sourceType}/${source.slug}`);
    } catch (error) {
      console.warn(`  ${source.slug}: ${(error as Error).message}`);
    }
    const lookup = (unit: string) => translated.get(unit) ?? known[unit];
    const pick = (list: string[]) =>
      Object.fromEntries(list.map((unit) => [unit, lookup(unit)]).filter((entry) => entry[1]) as Array<[string, string]>);
    const head = pick(units.head);
    const body = pick(units.body);
    const left = missing.length - translated.size;
    if (left > 0) incomplete += 1;
    await sanity.createOrReplace({
      _id: translationId(source),
      _type: "pageTranslation",
      locale: LOCALE,
      sourceType: source.sourceType,
      family: source.family,
      slug: source.slug,
      title: head[source.title] ?? source.title,
      head: JSON.stringify(head),
      body: JSON.stringify(body),
      model,
      translatedAt: new Date().toISOString(),
    });
    finished += 1;
    console.log(
      `[${finished}/${todo.length}] ${source.sourceType} ${source.family ? `${source.family}/` : ""}${source.slug}: ${translated.size}/${missing.length} units${left > 0 ? ` (${left} left in English)` : ""}`
    );
  });
  console.log(`CMS done: ${finished} pages written, ${incomplete} with text left in English for the next run.`);
}

/** Checks the translations already stored for CMS pages, and stores the
 *  corrections. */
async function reviewCms() {
  const sources = await loadSources();
  const stored = await sanity.fetch<Array<{ _id: string; head?: string; body?: string }>>(
    `*[_type == "pageTranslation" && locale == $locale]{ _id, head, body }`,
    { locale: LOCALE }
  );
  const existing = new Map(stored.map((doc) => [doc._id, doc]));
  let jobs = sources.filter((source) => existing.has(translationId(source)));
  const sample = Number(flag("sample") ?? 0);
  if (sample > 0) jobs = jobs.map((job) => [Math.random(), job] as const).sort((a, b) => a[0] - b[0]).slice(0, sample).map(([, job]) => job);
  console.log(`CMS review: ${jobs.length} translated pages to check with ${reviewModel}${DRY_RUN ? " (changing nothing)" : ""}`);
  let finished = 0;
  await pool(jobs, CONCURRENCY, async (source) => {
    const doc = existing.get(translationId(source))!;
    const head = parseTranslationMap(doc.head) as Record<string, string>;
    const body = parseTranslationMap(doc.body) as Record<string, string>;
    const context = `These items are from ${KIND[source.sourceType] ?? "a page"} on omentir.com titled "${source.title}".`;
    const where = `${source.sourceType}/${source.family ? `${source.family}/` : ""}${source.slug}`;
    const fixes = await reviewAll([...Object.entries(head), ...Object.entries(body)], context, where);
    if (fixes.size > 0 && !DRY_RUN) {
      const fixed = (map: Record<string, string>) =>
        Object.fromEntries(Object.entries(map).map(([english, zh]) => [english, fixes.get(english)?.zh ?? zh]));
      const nextHead = fixed(head);
      await sanity
        .patch(doc._id)
        .set({
          head: JSON.stringify(nextHead),
          body: JSON.stringify(fixed(body)),
          title: nextHead[source.title] ?? source.title,
          reviewModel,
          reviewedAt: new Date().toISOString(),
        })
        .commit();
    }
    finished += 1;
    if (fixes.size > 0 || finished % 50 === 0) console.log(`[${finished}/${jobs.length}] ${where}: ${fixes.size} corrected`);
  });
}

/** Checks the generated tables of site text, and stores the corrections. */
async function reviewUi() {
  const context =
    "These items are short pieces of the omentir.com marketing site: headings, button labels, menu items, sentences of page copy, and the text inside sample screens of the product.";
  for (const file of [UI_TABLE_FILE, CLIENT_TABLE_FILE]) {
    const table = readTable(file);
    const pairs = Object.entries(table);
    const groups: Array<Array<[string, string]>> = [];
    for (let index = 0; index < pairs.length; index += 120) groups.push(pairs.slice(index, index + 120));
    let corrected = 0;
    await pool(groups, CONCURRENCY, async (group) => {
      for (const [english, fix] of await reviewAll(group, context, path.basename(file))) {
        table[english] = fix.zh;
        corrected += 1;
      }
    });
    if (corrected > 0 && !DRY_RUN) writeTable(file, table);
    console.log(`Site text review: ${path.basename(file)}, ${pairs.length} lines, ${corrected} corrected`);
  }
}

// ------------------------------------------- a check done outside the script

type ExportIndex = {
  pairs: Array<{ en: string; zh: string; docs: string[] }>;
  docs: Record<string, { where: string; title: string }>;
};

/** Writes the stored CMS translations to files for a reviewer to read: the
 *  instructions, numbered chunks of English beside Chinese, and an index that
 *  says which pages each pair belongs to. A pair that many pages share is
 *  listed once. */
async function reviewExport(dir: string) {
  const sources = await loadSources();
  const stored = await sanity.fetch<Array<{ _id: string; head?: string; body?: string; reviewModel?: string }>>(
    `*[_type == "pageTranslation" && locale == $locale]{ _id, head, body, reviewModel }`,
    { locale: LOCALE }
  );
  const existing = new Map(stored.map((doc) => [doc._id, doc]));
  const done = flag("skip-reviewed-by");
  const index: ExportIndex = { pairs: [], docs: {} };
  const seen = new Map<string, number>();
  const chunks: string[][] = [[]];
  // About 30,000 tokens a chunk: a token is near four Latin letters or one
  // Chinese character.
  const BUDGET = 30000;
  let size = 0;
  for (const source of sources) {
    const doc = existing.get(translationId(source));
    if (!doc || (done && doc.reviewModel === done)) continue;
    const where = `${source.sourceType}/${source.family ? `${source.family}/` : ""}${source.slug}`;
    index.docs[doc._id] = { where, title: source.title };
    const lines: string[] = [];
    let cost = 0;
    for (const [en, zh] of Object.entries(parseTranslationMap(doc.head, doc.body) as Record<string, string>)) {
      if (en === zh && !/\s/.test(en.trim())) continue;
      const key = `${en}\u0000${zh}`;
      const known = seen.get(key);
      if (known !== undefined) {
        index.pairs[known]!.docs.push(doc._id);
        continue;
      }
      const id = index.pairs.push({ en, zh, docs: [doc._id] }) - 1;
      seen.set(key, id);
      const lost = lostFacts(en, zh);
      lines.push(JSON.stringify(lost.length ? { id, en, zh, check: `missing from the Chinese: ${lost.join(", ")}` } : { id, en, zh }));
      cost += en.length / 4 + zh.length;
    }
    if (lines.length === 0) continue;
    if (size > 0 && size + cost > BUDGET) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1)!.push(JSON.stringify({ page: where, kind: KIND[source.sourceType] ?? "a page", title: source.title }), ...lines);
    size += cost;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "rules.md"), `${REVIEW_SYSTEM}\n`);
  writeFileSync(path.join(dir, "index.json"), JSON.stringify(index));
  chunks.forEach((lines, number) => {
    if (lines.length) writeFileSync(path.join(dir, `chunk-${String(number + 1).padStart(3, "0")}.jsonl`), `${lines.join("\n")}\n`);
  });
  console.log(
    `Review export: ${index.pairs.length.toLocaleString()} pairs from ${Object.keys(index.docs).length} pages in ${chunks.filter((lines) => lines.length).length} chunks, in ${dir}`
  );
}

/** Stores the corrections a reviewer left beside the exported chunks. Each
 *  one passes the same tests as a correction from the model, and is only
 *  applied where the stored Chinese is still the text the reviewer read. */
async function reviewApply(dir: string) {
  const index = JSON.parse(readFileSync(path.join(dir, "index.json"), "utf8")) as ExportIndex;
  const names = readdirSync(dir);
  const chunks = names.filter((name) => /^chunk-\d+\.jsonl$/.test(name));
  const byDoc = new Map<string, Array<{ en: string; before: string; zh: string; issue: string }>>();
  let reviewed = 0;
  let refused = 0;
  for (const chunk of chunks) {
    const file = path.join(dir, chunk.replace(".jsonl", ".fixes.json"));
    if (!existsSync(file)) continue;
    let fixes: Array<{ id: number; issue?: string; zh?: string }>;
    try {
      fixes = JSON.parse(readFileSync(file, "utf8"));
      if (!Array.isArray(fixes)) throw new Error("not a list");
    } catch (error) {
      console.warn(`  ${path.basename(file)} cannot be read (${(error as Error).message}). Its chunk counts as not reviewed.`);
      continue;
    }
    reviewed += 1;
    for (const fix of fixes) {
      const pair = index.pairs[fix.id];
      const zh = tidy(String(fix.zh ?? ""));
      if (!pair || zh === pair.zh) continue;
      if (!whole(pair.zh, zh) || !acceptable(pair.en, zh) || lostFacts(pair.en, zh).length > lostFacts(pair.en, pair.zh).length) {
        refused += 1;
        continue;
      }
      for (const id of pair.docs) {
        byDoc.set(id, [...(byDoc.get(id) ?? []), { en: pair.en, before: pair.zh, zh, issue: String(fix.issue ?? "") }]);
      }
    }
  }
  const stored = await sanity.fetch<Array<{ _id: string; head?: string; body?: string }>>(
    `*[_type == "pageTranslation" && _id in $ids]{ _id, head, body }`,
    { ids: [...byDoc.keys()] }
  );
  let corrected = 0;
  let pages = 0;
  await pool(stored, CONCURRENCY, async (doc) => {
    const head = parseTranslationMap(doc.head) as Record<string, string>;
    const body = parseTranslationMap(doc.body) as Record<string, string>;
    const meta = index.docs[doc._id]!;
    const applied: Array<{ en: string; before: string; zh: string; issue: string }> = [];
    for (const fix of byDoc.get(doc._id) ?? []) {
      let hit = false;
      for (const map of [head, body]) {
        if (map[fix.en] === fix.before) {
          map[fix.en] = fix.zh;
          hit = true;
        }
      }
      if (hit) applied.push(fix);
    }
    if (applied.length === 0) return;
    if (!DRY_RUN) {
      await sanity
        .patch(doc._id)
        .set({
          head: JSON.stringify(head),
          body: JSON.stringify(body),
          title: head[meta.title] ?? meta.title,
          reviewModel: flag("reviewer") ?? "by hand",
          reviewedAt: new Date().toISOString(),
        })
        .commit();
      mkdirSync(path.dirname(REVIEW_LOG), { recursive: true });
      for (const fix of applied) {
        appendFileSync(REVIEW_LOG, `${JSON.stringify({ where: meta.where, issue: fix.issue, english: fix.en, before: fix.before, after: fix.zh })}\n`);
      }
    }
    corrected += applied.length;
    pages += 1;
  });
  console.log(
    `Review apply: ${reviewed} of ${chunks.length} chunks reviewed, ${corrected} corrections ${DRY_RUN ? "would be " : ""}stored on ${pages} pages, ${refused} refused.`
  );
}

// ------------------------------------------------------------ text in code

/** Asks the dev server for every /zh page once, so it lists text that is new. */
async function crawl(origin: string) {
  const paths = ["", "/pricing", ...Object.keys(ZH_ROUTES).filter((route) => !route.includes("[")).map((route) => `/${route}`)];
  // The CMS kinds share their templates, so a few pages of each show all the
  // template's own wording (headings, labels, the notes around a prompt).
  const slugs = await sanity.fetch<Record<string, Array<string | null>>>(
    `{
      "features": *[_type == "seoPage" && family == "features"].slug.current,
      "comparisons": *[_type == "seoPage" && family == "comparisons"].slug.current,
      "integrations": *[_type == "seoPage" && family == "integrations"].slug.current,
      "use-cases": *[_type == "seoPage" && family == "use-cases"].slug.current,
      "alternatives": *[_type == "seoPage" && family == "alternatives"].slug.current,
      "blogs": *[_type == "blogPost"].slug.current,
      "help": *[_type == "helpArticle"].slug.current,
      "": *[_type == "guide"].slug.current
    }`
  );
  const SAMPLES = 8;
  for (const [section, all] of Object.entries(slugs)) {
    const list = all.filter((slug): slug is string => Boolean(slug)).sort();
    const step = Math.max(1, Math.floor(list.length / SAMPLES));
    for (let index = 0; index < list.length && index < step * SAMPLES; index += step) {
      paths.push(`${section ? `/${section}` : ""}/${list[index]}`);
    }
  }
  await pool(paths, 4, async (page) => {
    const response = await fetch(`${origin}/zh${page}`, { redirect: "manual" });
    if (response.status !== 200) console.warn(`  /zh${page} answered ${response.status}`);
    await response.arrayBuffer();
  });
  console.log(`Crawled ${paths.length} pages on ${origin}.`);
}

/** The missing-text list: what server renders asked for, and what client
 *  components asked for. */
function readMissing() {
  const server = new Set<string>();
  const client = new Set<string>();
  if (!existsSync(ZH_MISSING_FILE)) return { server, client };
  for (const line of readFileSync(ZH_MISSING_FILE, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as { text?: unknown; kind?: unknown };
      // A line collected before a rule changed may no longer count as wording.
      if (typeof entry.text !== "string" || !isWording(entry.text.trim())) continue;
      (entry.kind === "client" ? client : server).add(entry.text);
    } catch {
      // A half-written line is skipped.
    }
  }
  return { server, client };
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name) ? [full] : [];
  });
}

/** The wording written in the files that translate themselves in a browser
 *  (they carry CLIENT_PRAGMA): text between tags and quoted phrases. It takes
 *  more than is shown, which only costs an unused entry. */
function clientSourceText() {
  const found = new Set<string>();
  const keep = (raw: string) => {
    const text = raw.replace(/\s+/g, " ").trim();
    if (text.length < 2 || text.length > 400 || /[{}<>=;`\\]/.test(text) || !isWording(text)) return;
    // A phrase, or one capitalised word such as a button label.
    if (/^[A-Z0-9"'$(]/.test(text) && (/\s/.test(text) || /^[A-Z][a-z]+[.?!]?$/.test(text))) found.add(text);
  };
  for (const file of sourceFiles(APP_DIR)) {
    const source = readFileSync(file, "utf8");
    if (!source.includes(CLIENT_PRAGMA)) continue;
    const code = source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
    for (const match of code.matchAll(/>([^<>{}]+)</g)) keep(match[1]!);
    for (const match of code.matchAll(/"((?:[^"\\\n]|\\.)+)"/g)) keep(match[1]!);
  }
  return found;
}

function readTable(file: string): Record<string, string> {
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
}

function writeTable(file: string, table: Record<string, string>) {
  const sorted = Object.fromEntries(Object.entries(table).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(file, `${JSON.stringify(sorted, null, 2)}\n`);
}

async function translateUi() {
  const origin = flag("crawl");
  if (origin) await crawl(origin.replace(/\/$/, ""));
  const serverTable = readTable(UI_TABLE_FILE);
  const clientTable = readTable(CLIENT_TABLE_FILE);
  const missing = readMissing();
  const clientWanted = new Set([...missing.client, ...clientSourceText()]);
  // Text a server render already had translated is reused, not asked again.
  for (const text of clientWanted) {
    if (!(text in clientTable) && !(text in ZH) && text in serverTable) clientTable[text] = serverTable[text]!;
  }
  const clientTodo = [...clientWanted].filter((text) => !(text in clientTable) && !(text in ZH));
  const serverTodo = [...missing.server].filter(
    (text) => !(text in serverTable) && !(text in clientTable) && !(text in ZH) && !clientWanted.has(text)
  );
  const todo = [...clientTodo, ...serverTodo];
  console.log(
    `Site text: ${todo.length} lines with no Chinese yet (${Object.keys(serverTable).length} server and ${Object.keys(clientTable).length} client lines already translated).`
  );
  if (DRY_RUN) return;

  const context =
    "These items are short pieces of the omentir.com marketing site: headings, button labels, menu items, sentences of page copy, and the text inside sample screens of the product (a LinkedIn inbox, a list of leads, a chat with an AI agent). Keep labels short. A label that is one or two words stays one short Chinese phrase.";
  const translated = new Map<string, string>();
  const groups: string[][] = [];
  for (let index = 0; index < todo.length; index += 200) groups.push(todo.slice(index, index + 200));
  await pool(groups, CONCURRENCY, async (group) => {
    for (const [english, zh] of await translateAll(group, context, "site text")) translated.set(english, zh);
  });
  for (const text of clientTodo) if (translated.has(text)) clientTable[text] = translated.get(text)!;
  for (const text of serverTodo) if (translated.has(text)) serverTable[text] = translated.get(text)!;
  writeTable(UI_TABLE_FILE, serverTable);
  writeTable(CLIENT_TABLE_FILE, clientTable);
  const left = todo.length - translated.size;
  console.log(
    `Site text done: ${Object.keys(serverTable).length} server lines, ${Object.keys(clientTable).length} client lines${left ? `, ${left} failed and stay English` : ""}.`
  );
}

// ------------------------------------------------------------------- main

if (REVIEW_EXPORT) await reviewExport(REVIEW_EXPORT);
else if (REVIEW_APPLY) await reviewApply(REVIEW_APPLY);
else if (REVIEW) {
  if (ONLY !== "ui") await reviewCms();
  if (ONLY !== "cms") await reviewUi();
} else {
  if (ONLY !== "ui") await translateCms();
  if (ONLY !== "cms") await translateUi();
}
if (usage.requests > 0) {
  console.log(
    `Model ${model}: ${usage.requests} requests, ${usage.input.toLocaleString()} input tokens, ${usage.output.toLocaleString()} output tokens.`
  );
}
if (reviewUsage.requests > 0) {
  console.log(
    `Check with ${reviewModel}: ${reviewUsage.checked.toLocaleString()} translations compared with their English, ${reviewUsage.corrected} corrected, ${reviewUsage.unresolved} corrections refused (${reviewUsage.requests} requests, ${reviewUsage.input.toLocaleString()} input tokens, ${reviewUsage.output.toLocaleString()} output tokens). Changes are listed in ${path.relative(process.cwd(), REVIEW_LOG)}.`
  );
}
