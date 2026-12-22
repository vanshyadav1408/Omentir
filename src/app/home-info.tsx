import type { CSSProperties, ReactNode } from "react";
import Link from "next/link";
import HomeAgentDemo from "./home-agent-demo";
import { SlideStops } from "./home-scroll-acts";
import { IntegrationMark } from "./integrations/integration-logo";
import { PROOF_STATS } from "./proof-data";
import type { SiteLocale } from "./site-locale";
import { siteT } from "./site-messages";

/** Homepage sections below the scroll story, built as centered slides.
 *  Features and results are pinned acts: HomeScrollActs sets `data-step` and
 *  one slide shows per step. Features is laid out like the problem scenes:
 *  text on the left, sample cards on a scroll reel on the right. The steps and tools slides build in once their
 *  list scrolls into view (`data-nx-reveal` gets `data-in`). Between them
 *  the agents slide plays a chat by itself (HomeAgentDemo). Each feature
 *  slide shows a small sample card, the way nextrip.cc pairs a request with
 *  its result rows. Styled by the "Homepage slides" block in globals.css. */

type Row = [label: string, meta: ReactNode, value: ReactNode];

function Rows({ rows }: { rows: Row[] }) {
  return (
    <ul className="nx-demo-rows">
      {rows.map(([label, meta, value]) => (
        <li key={label}>
          <span>{label}</span>
          {meta ? <span className="nx-demo-meta">{meta}</span> : null}
          <span>{value}</span>
        </li>
      ))}
    </ul>
  );
}

function Bar({ pct }: { pct: number }) {
  return (
    <span className="nx-demo-bar">
      <i style={{ width: `${pct}%` }} />
    </span>
  );
}

/** Card header: what the card shows on the left, one fact on the right. */
function Head({ label, fact }: { label: string; fact: ReactNode }) {
  return (
    <p className="nx-demo-head">
      <span>{label}</span>
      <span>{fact}</span>
    </p>
  );
}

/** Position on a 24-hour bar, as a percentage. */
const atHour = (hour: number) => `${(hour / 24) * 100}%`;


// `demo` is a function, not a ready element: an element built here would be
// created once when this file loads, before any page is asked for, so it
// could not be put in the page's language (src/app/site-zh-render.ts).
const FEATURES: Array<{ title: string; note: string; href: string; demo: () => ReactNode }> = [
  {
    title: "Lead groups and scoring",
    note: "See why each lead fits",
    href: "/features/lead-groups-and-scoring",
    demo: () => (
      <>
        <Head label="High-intent SaaS leaders" fact="Best fit first" />
        <Rows
          rows={[
            ["Maya Chen", <Bar key="m" pct={94} />, "94"],
            ["Daniel Ortiz", <Bar key="d" pct={88} />, "88"],
            ["Aisha Karim", <Bar key="a" pct={81} />, "81"],
          ]}
        />
      </>
    ),
  },
  {
    title: "Campaigns and send windows",
    note: "Sent in each lead's time zone",
    href: "/features/campaigns-and-send-windows",
    demo: () => (
      <>
        <Head label="Send window" fact="Lead's local time" />
        <div className="nx-demo-week">
          {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day, i) => (
            <i key={day} className={i < 5 ? "on" : undefined}>
              {day}
            </i>
          ))}
        </div>
        <div className="nx-demo-day">
          <span style={{ left: atHour(9), width: atHour(8) }} />
        </div>
        <p className="nx-demo-scale">
          <span>0:00</span>
          <span style={{ left: atHour(9) }}>9:00</span>
          <span style={{ left: atHour(17) }}>17:00</span>
          <span>24:00</span>
        </p>
      </>
    ),
  },
  {
    title: "LinkedIn account safety",
    note: "Daily caps you set",
    href: "/features/linkedin-account-safety",
    demo: () => (
      <>
        <Head label="Today" fact={<span className="nx-demo-ok">Account health good</span>} />
        <Rows
          rows={[
            ["Invites", <Bar key="i" pct={60} />, "6 of 10"],
            ["Messages", <Bar key="m" pct={60} />, "12 of 20"],
          ]}
        />
      </>
    ),
  },
  {
    title: "Reply drafts",
    note: "A draft for every reply",
    href: "/features/reply-drafts",
    demo: () => (
      <>
        <p className="nx-demo-in">How does pricing work for a team of three?</p>
        <div className="nx-demo-draft">
          <small>Draft</small>
          <p>Happy to explain. Want to grab 15 minutes this week?</p>
          <span className="nx-demo-acts">
            <b>Approve</b>
          </span>
        </div>
      </>
    ),
  },
  {
    title: "Agent API and MCP",
    note: "Run it from Claude, ChatGPT or Cursor",
    href: "/features/agent-api-and-mcp",
    demo: () => (
      <>
        <Head label="In Claude" fact="Omentir MCP" />
        <p className="nx-demo-me">Any new LinkedIn replies today?</p>
        <Rows
          rows={[
            ["Priya Shah", "Asked about pricing", "10:42"],
            ["Marcus Lee", "Free next Tuesday", "9:15"],
          ]}
        />
      </>
    ),
  },
  {
    title: "Open source self-hosting",
    note: "MIT licensed, on your server",
    href: "/features/open-source-self-hosting",
    demo: () => (
      <>
        <Head label="Self-host" fact="MIT license" />
        <pre className="nx-demo-term">
          <span>
            <i>$</i> git clone github.com/vanshyadav1408/Omentir
          </span>
          <span>
            <i>$</i> cp .env.example .env
          </span>
          <span>
            <i>$</i> docker compose up --build -d
          </span>
        </pre>
      </>
    ),
  },
];

const STEPS: Array<[who: string, title: string, note: string, icon: string]> = [
  ["Omentir", "Find", "People who fit your buyer profile", "M24 14a10 10 0 1 1-20 0 10 10 0 1 1 20 0Zm-3 7 7 7M9 20q5-6 10 0m-2-8a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z"],
  ["Omentir", "Connect", "Invites from your own account", "M3 14 29 4 19 29l-5-10L3 14Zm11 5L29 4"],
  ["Omentir", "Message", "Follow-ups when they go quiet", "M9 5h14a6 6 0 0 1 6 6v7a6 6 0 0 1-6 6h-9l-8 5v-6q-3-2-3-5v-7a6 6 0 0 1 6-6Zm1 8h12m-12 5h7"],
  ["You", "Book", "You take the call", "M8 6h16a4 4 0 0 1 4 4v14a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4V10a4 4 0 0 1 4-4Zm2-3v6m12-6v6M4 13h24m-17 7 3 3 7-6"],
];

/** [logo slug in integration-logo.tsx, label]. */
const TOOLS: Array<[slug: string, label: string]> = [
  ["claude", "Claude"],
  ["chatgpt", "ChatGPT"],
  ["cursor", "Cursor"],
  ["claude-code", "Claude Code"],
  ["codex", "Codex"],
  ["grok", "Grok"],
  ["openclaw", "OpenClaw"],
  ["mcp", "MCP"],
  ["rest-api", "REST API"],
];

function Arrow() {
  return (
    <svg viewBox="0 0 12 12" aria-hidden="true">
      <path d="M3 9l6-6M4 3h5v5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Ticks({ count }: { count: number }) {
  return (
    <div className="nx-ticks" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <i key={i} />
      ))}
    </div>
  );
}

export default function HomeInfo({ locale = "en" }: { locale?: SiteLocale }) {
  const t = siteT(locale);
  return (
    <>
      <section
        id="features"
        aria-labelledby="nx-features-heading"
        data-nx-act=""
        data-nx-steps={FEATURES.length}
        data-step="0"
        className="nx-act nx-deck"
        style={{ "--n": FEATURES.length } as CSSProperties}
      >
        <SlideStops count={FEATURES.length} />
        <div className="nx-pin">
          <div className="nx-stage">
            <div className="nx-deck-say">
              <h2 id="nx-features-heading">
                {t("One place for your")} <em>{t("whole LinkedIn pipeline")}</em>
              </h2>
              <ol className="nx-swap">
                {FEATURES.map((feature) => (
                  <li key={feature.href}>
                    <h3>{t(feature.title)}</h3>
                    <p className="nx-deck-note">{t(feature.note)}</p>
                    <p className="nx-also">
                      <Link href={feature.href}>
                        {t("Learn more")}
                        <span className="sr-only">
                          {" "}
                          {t("about")} {t(feature.title)}
                        </span>{" "}
                        <Arrow />
                      </Link>
                    </p>
                  </li>
                ))}
              </ol>
              <Ticks count={FEATURES.length} />
            </div>
            {/* The sample cards ride the same scroll reel as the problem
                scenes above, one card per step. */}
            <div className="nx-reel" aria-hidden="true">
              <div className="nx-strip" data-nx-p="">
                {FEATURES.map((feature) => (
                  <div key={feature.href} className="nx-scene">
                    <div className="nx-card nx-demo">{feature.demo()}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      <section id="how" aria-labelledby="nx-steps-heading" className="nx-slide">
        <h2 id="nx-steps-heading">
          {t("Four steps.")} <em>{t("You only do the last one.")}</em>
        </h2>
        <ol className="nx-flow" data-nx-reveal="">
          {STEPS.map(([who, title, note, icon], i) => (
            <li key={title} style={{ "--i": i } as CSSProperties}>
              <svg viewBox="0 0 32 32" aria-hidden="true">
                <path d={icon} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <small>{t(who)}</small>
              <b>{t(title)}</b>
              <p>{t(note)}</p>
            </li>
          ))}
        </ol>
      </section>

      {/* A chat that plays by itself: an AI assistant running Omentir through
          the MCP server. The page text carries the claim; the window shows it. */}
      <section id="agents" aria-labelledby="nx-agents-heading" className="nx-slide nx-agents">
        <h2 id="nx-agents-heading">
          {t("Run Omentir from Claude or ChatGPT")} <em>{t("without opening the app")}</em>
        </h2>
        <HomeAgentDemo />
        <p className="nx-also">
          <Link href="/features/agent-api-and-mcp">
            {t("Learn more about the Agent API and MCP")} <Arrow />
          </Link>
        </p>
      </section>

      <section aria-labelledby="nx-tools-heading" className="nx-slide">
        <h2 id="nx-tools-heading">
          {t("Connect Omentir to the tools")} <em>{t("you already use")}</em>
        </h2>
        <ul className="nx-wall" data-nx-reveal="">
          {TOOLS.map(([slug, label], i) => (
            <li key={slug} style={{ "--i": i } as CSSProperties}>
              {/* The label names the tool, so the logo is decoration. */}
              <span className="nx-wall-mark" aria-hidden="true">
                <IntegrationMark slug={slug} />
              </span>
              {label}
            </li>
          ))}
        </ul>
        <p className="nx-also">
          <Link href="/integrations">
            {t("View all integrations")} <Arrow />
          </Link>
        </p>
      </section>

      {/* A pinned slide: one number per scroll step, blurring in like the
          problem questions above. */}
      <section
        aria-labelledby="nx-results-heading"
        data-nx-act=""
        data-nx-steps={PROOF_STATS.length}
        data-step="0"
        className="nx-act nx-proof"
      >
        <SlideStops count={PROOF_STATS.length} />
        <div className="nx-pin">
          <i className="nx-stars" aria-hidden="true" />
          <h2 id="nx-results-heading">
            {t("Real customers.")} <em>{t("Real numbers.")}</em>
          </h2>
          <ul className="nx-swap">
            {PROOF_STATS.map((stat) => (
              <li key={stat.label}>
                <strong>{stat.value}</strong>
                <b>{t(stat.label)}</b>
              </li>
            ))}
          </ul>
          <Ticks count={PROOF_STATS.length} />
        </div>
      </section>
    </>
  );
}
