import type { CSSProperties } from "react";
import HeroCta from "./hero-cta";
import HomeReelLine from "./home-reel-line";
import HomeScrollStops from "./home-scroll-stops";
import { LogoGlyph } from "./logo-mark";
import type { SiteLocale, Translate } from "./site-locale";
import { siteT } from "./site-messages";

/** The pinned scroll story at the top of the homepage: photo hero, four
 *  outbound chores, one statement, then the wordmark and what Omentir does.
 *  HomeScrollActs sets `data-step` on each act and `--p` on the elements
 *  marked `data-nx-p` (the ones whose CSS reads it); the layout and motion
 *  live in the "Homepage story" block of globals.css. The mock cards
 *  are decoration and hidden from assistive tech. */

const PROBLEMS: Array<[lead: string, rest: string]> = [
  ["Looking for buyers,", "one profile at a time?"],
  ["Typing the same opener", "for the fortieth time?"],
  ["Follow-ups you meant", "to send last week?"],
  ["A real reply, buried", "under everything else?"],
];

/** The statement fades in one piece at a time: a word in English. Chinese has
 *  no spaces, so it is cut by hand where a line may break. */
const WHY: Record<SiteLocale, string[]> = {
  en: "You should be talking to buyers. Omentir does the part before that.".split(" "),
  zh: ["你的时间", "该花在", "和买家沟通上。", "在那之前的事，", "交给 Omentir。"],
};

const NOTES = ["leads found", "invites sent", "follow-ups sent", "call booked"];

/** A scroll stop where the act is `p` of the way through: HomeScrollStops
 *  settles the page on the next stop after each scroll gesture. */
function Stop({ p }: { p: number }) {
  return <i className="nx-stop" style={{ top: `calc((100% - 100svh) * ${p})` }} aria-hidden="true" />;
}

/** A stock photo from public/home-mock as an avatar circle's background. */
const face = (file: string): CSSProperties => ({ backgroundImage: `url(/home-mock/${file}.jpg)` });

function SearchScene({ t }: { t: Translate }) {
  return (
    <div className="nx-prop">
      <div className="nx-card nx-win nx-win-b1" />
      <div className="nx-card nx-win nx-win-b2" />
      <div className="nx-card nx-win" data-reel-start="">
        <div className="nx-tabs">
          {Array.from({ length: 9 }, (_, i) => (
            <i key={i} className={i === 3 ? "on" : undefined} />
          ))}
        </div>
        <div className="nx-bar">
          <b>People search: head of growth, fintech</b>
        </div>
        <div className="nx-rows">
          <div>
            <u style={face("priya-nair")} />
            <span>
              <b>Priya Shah</b>Head of Growth, fintech
            </span>
            <strong>
              2nd<small>312 mutual</small>
            </strong>
          </div>
          <div>
            <u style={face("chris-pell")} />
            <span>
              <b>Marcus Lee</b>VP Sales, SaaS
            </span>
            <strong>
              3rd<small>no mutual</small>
            </strong>
          </div>
          <div>
            <u style={face("elena-voss")} />
            <span>
              <b>Ana Costa</b>Founder, devtools
            </span>
            <strong>
              2nd<small>18 mutual</small>
            </strong>
          </div>
        </div>
      </div>
      <p className="nx-hand" style={{ right: -6, top: -46 }}>
        {t("which of these would buy?")}
      </p>
    </div>
  );
}

function OpenerScene({ t }: { t: Translate }) {
  return (
    <div className="nx-prop">
      <div className="nx-card nx-chat">
        <p className="me">Hi Priya, I came across your profile and wanted to reach out.</p>
        <p className="me">Hi Marcus, I came across your profile and wanted to reach out.</p>
        <p className="me">Hi Ana, I came across your profile and wanted to reach out.</p>
        <p className="ai">
          <b>Seen</b>
          <i />
        </p>
      </div>
      <p className="nx-hand" style={{ left: -14, top: -44 }}>
        {t("copy, paste, again")}
      </p>
    </div>
  );
}

function FollowUpScene({ t }: { t: Translate }) {
  return (
    <div className="nx-prop">
      <div className="nx-card nx-list">
        <p>
          <span>
            <u style={face("priya-nair")} />
            Priya Shah
          </span>
          <span className="no">No reply, 9 days</span>
        </p>
        <p>
          <span>
            <u style={face("chris-pell")} />
            Marcus Lee
          </span>
          <span className="no">No reply, 12 days</span>
        </p>
        <p>
          <span>
            <u style={face("elena-voss")} />
            Ana Costa
          </span>
          <span className="no">No reply, 6 days</span>
        </p>
        <p>
          <span>
            <u style={face("james-okonkwo")} />
            James Okonkwo
          </span>
          <span className="no">No reply, 15 days</span>
        </p>
      </div>
      <div className="nx-card nx-blank">
        <b>To do</b>
        <p>
          Follow up <span>.....</span>
        </p>
        <p>
          Follow up <span>.....</span>
        </p>
      </div>
      <p className="nx-hand" style={{ left: 8, top: -44 }}>
        {t("meant to do this Tuesday")}
      </p>
    </div>
  );
}

function InboxScene({ t }: { t: Translate }) {
  return (
    <div className="nx-prop nx-prop-phone">
      <div className="nx-phone">
        <div className="nx-isl" />
        <div className="nx-scr">
          <div className="nx-phead">
            Messages <small>27 unread</small>
          </div>
          <div className="nx-fav">
            <u style={face("latticeway")} />
            <span>
              Weekly digest<small>12 posts you may have missed</small>
            </span>
          </div>
          <div className="nx-fav">
            <u style={face("amina-rahman")} />
            <span>
              Recruiter<small>An exciting opportunity for you</small>
            </span>
          </div>
          <div className="nx-fav nx-fav-hit">
            <u style={face("priya-nair")} />
            <span>
              Priya Shah<small>Sounds useful. Free Thursday?</small>
            </span>
          </div>
          <div className="nx-fav">
            <u style={face("noah-berg")} />
            <span>
              Webinar invite<small>Join 400 other leaders live</small>
            </span>
          </div>
          <div className="nx-fav">
            <u style={face("you")} />
            <span>
              Sponsored<small>Grow your pipeline 10x</small>
            </span>
          </div>
        </div>
      </div>
      <i className="nx-ring" style={{ left: -8, top: 208, width: 252, height: 68 }} />
      <p className="nx-hand" style={{ left: 244, top: 190 }}>
        {t("almost missed this")}
      </p>
    </div>
  );
}

export default function HomeStory({ locale = "en" }: { locale?: SiteLocale }) {
  const t = siteT(locale);
  const why = WHY[locale];
  return (
    <>
      <HomeScrollStops />
      <section
        id="nx-hero"
        data-nx-act=""
        data-nx-steps={4}
        data-step="0"
        className="nx-act nx-hero"
      >
        {/* The second line is fully in from 0.43. */}
        <Stop p={0.6} />
        <div className="nx-pin">
          <div className="nx-frame">
            <div className="nx-sky" data-nx-p="">
              <i className="nx-cloud nx-cloud-1" />
              <i className="nx-cloud nx-cloud-2" />
              <i className="nx-cloud nx-cloud-3" />
              <i className="nx-cloud nx-cloud-4" />
            </div>
            <div className="nx-grain" />
            <div className="nx-title nx-title-1" data-nx-p="">
              <h1>
                <span>{t("Omentir will find you customers")}</span> <span>{t("or you pay nothing.")}</span>
              </h1>
              <div className="nx-hero-cta">
                <HeroCta />
              </div>
            </div>
            <p className="nx-title nx-title-2" data-nx-p="">
              {t("Your next customer is already on LinkedIn.")}
            </p>
            <a href="#nx-problems" className="nx-down" data-nx-p="">
              {t("Scroll")}
              <svg viewBox="0 0 14 14" aria-hidden="true">
                <path d="M3 5l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </a>
          </div>
        </div>
      </section>

      <section
        id="nx-problems"
        data-nx-act=""
        data-nx-steps={PROBLEMS.length}
        data-step="0"
        className="nx-act nx-problems"
      >
        {/* Each scene is centered on screen halfway through its step. */}
        {PROBLEMS.map(([lead], i) => (
          <Stop key={lead} p={(i + 0.5) / PROBLEMS.length} />
        ))}
        <div className="nx-pin">
          <div className="nx-stage">
            <div className="nx-say">
              {PROBLEMS.map(([lead, rest]) => (
                <h2 key={lead}>
                  {t(lead)} <em>{t(rest)}</em>
                </h2>
              ))}
              <div className="nx-ticks" aria-hidden="true">
                {PROBLEMS.map(([lead]) => (
                  <i key={lead} />
                ))}
              </div>
            </div>
            <div className="nx-reel" aria-hidden="true">
              <div className="nx-strip" data-nx-p="">
                <HomeReelLine />
                <div className="nx-scene">
                  <SearchScene t={t} />
                </div>
                <div className="nx-scene">
                  <OpenerScene t={t} />
                </div>
                <div className="nx-scene">
                  <FollowUpScene t={t} />
                </div>
                <div className="nx-scene">
                  <InboxScene t={t} />
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section data-nx-act="" className="nx-act nx-why-act">
        <div className="nx-pin">
          <p className="nx-why" style={{ "--n": why.length } as CSSProperties}>
            {why.map((word, i) => (
              <span key={i} data-nx-p="" style={{ "--i": i } as CSSProperties}>
                {word}
              </span>
            ))}
          </p>
        </div>
      </section>

      <section data-nx-act="" data-nx-steps={4} data-step="0" className="nx-act nx-brand">
        <div className="nx-pin">
          <div className="nx-frame nx-above">
            <p className="nx-intro">{t("So we built")}</p>
            <div className="nx-markwrap" aria-hidden="true">
              <span className="nx-mark">
                Omentir
                <LogoGlyph className="nx-mark-glyph" />
              </span>
            </div>
            <div className="nx-claim">
              {/* One idea per line, so it can be read at a glance. */}
              <p>{t("Omentir finds people who fit your buyer profile.")}</p>
              {/* The non-breaking space keeps "your" with the rest of the
                  highlight when a phone wraps the line. */}
              {locale === "zh" ? (
                <p>
                  它用<mark>你自己的 LinkedIn 账号</mark>发出邀请。
                </p>
              ) : (
                <p>
                  It connects from <mark>your&nbsp;own LinkedIn account</mark>.
                </p>
              )}
              <p>{t("It follows up when they go quiet.")}</p>
              <p>{t("When someone wants to talk, you book the call.")}</p>
            </div>
            {NOTES.map((note, i) => (
              <span key={note} className={`nx-note nx-note-${i + 1}`} aria-hidden="true">
                {t(note)}
              </span>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}
