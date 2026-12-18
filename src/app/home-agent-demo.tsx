/** @jsxImportSource @/lib/i18n-jsx/client */
"use client";

import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { IntegrationMark } from "./integrations/integration-logo";
import { useSiteLocale } from "./site-locale-context";

/** The self-playing chat on the homepage: someone asks their AI assistant
 *  for something, the assistant calls an Omentir MCP tool, the result comes
 *  back, and they ask a follow-up. One scene per assistant; it loops while on
 *  screen and a tab click jumps to that scene. Tool names are the real ones
 *  from src/lib/agent-tools.ts and each answer only says what that tool does.
 *
 *  A scene opens on that assistant's empty chat. Each ask is typed into the
 *  box at the bottom and sending it starts the exchange. The chat is taller
 *  than its window, so it scrolls up when the follow-up is sent, like a real
 *  one. The line under the open tab fills over the scene, so you can see the
 *  next assistant coming. Each chat wears its own app's dark look (colors,
 *  type, the shape of the sent message and of the message box), keyed off
 *  `data-app` on the window.
 *
 *  Server HTML holds scene one finished, scrolled to its end, so the section
 *  reads fine before (or without) JavaScript. Every scene stays in the DOM,
 *  stacked in one grid cell. Styled by the "Homepage agent demo" block in
 *  globals.css, which reads `data-state` on a scene and `data-phase` on each
 *  of its exchanges. */

type Turn = {
  ask: string;
  tool: string;
  say: string;
  quote?: [label: string, text: string];
  rows?: Array<[label: string, value: string]>;
};

type Scene = {
  /** Logo slug in integration-logo.tsx. */
  slug: string;
  name: string;
  /** The words that app shows in its empty message box. */
  hint: string;
  turns: Turn[];
};

const SCENES: Scene[] = [
  {
    slug: "claude",
    name: "Claude",
    hint: "How can I help you today?",
    turns: [
      {
        ask: "Find heads of growth at fintech startups and start outreach.",
        tool: "omentir_create_agent",
        say: "Agent created. It is finding leads now.",
        rows: [
          ["Target", "Head of Growth, fintech"],
          ["Sends from", "Your LinkedIn account"],
          ["Daily limit", "10 invites"],
        ],
      },
      {
        ask: "Raise the daily limit to 15 invites.",
        tool: "omentir_update_settings",
        say: "Done. Omentir now sends up to 15 invites a day.",
        rows: [["Daily invites", "15"]],
      },
    ],
  },
  {
    slug: "chatgpt",
    name: "ChatGPT",
    hint: "Ask anything",
    turns: [
      {
        ask: "Did Priya Shah reply?",
        tool: "omentir_list_inbox",
        say: "Yes. She replied this morning.",
        quote: ["Priya Shah", "This looks useful. What does it cost?"],
      },
      {
        ask: "Tell her $49 a month and offer Thursday.",
        tool: "omentir_reply_to_lead",
        say: "Sent to Priya on LinkedIn. It counts toward today's message limit.",
        quote: ["Your reply", "It is $49 a month for one LinkedIn account. Are you free Thursday for a quick call?"],
      },
    ],
  },
  {
    slug: "cursor",
    name: "Cursor",
    hint: "Plan, search, build anything",
    turns: [
      {
        ask: "Pause the fintech agent while I am away.",
        tool: "omentir_pause_agent",
        say: "Paused. It will not find leads or send anything until you resume it.",
        rows: [["Fintech growth leads", "Paused"]],
      },
      {
        ask: "I am back. Resume it.",
        tool: "omentir_resume_agent",
        say: "Resumed. It is finding leads again and the paused outreach is back on.",
        rows: [["Fintech growth leads", "Active"]],
      },
    ],
  },
  {
    slug: "grok",
    name: "Grok",
    hint: "What do you want to know?",
    turns: [
      {
        ask: "How did outreach go this week?",
        tool: "omentir_get_stats",
        say: "Here are the last 7 days.",
        rows: [
          ["Invites sent", "42"],
          ["Messages sent", "31"],
          ["Replies", "6"],
        ],
      },
      {
        ask: "What goes out next?",
        tool: "omentir_list_scheduled_actions",
        say: "Two sends are planned for today.",
        rows: [
          ["Invite to Dana Kim", "2:10 PM"],
          ["Follow-up to Marcus Lee", "3:40 PM"],
        ],
      },
    ],
  },
  {
    slug: "codex",
    name: "Codex",
    hint: "Ask Codex to do anything",
    turns: [
      {
        ask: "Which leads replied and sound interested?",
        tool: "omentir_list_conversations",
        say: "Two leads replied and sound interested.",
        rows: [
          ["Priya Shah", "Asked about pricing"],
          ["Marcus Lee", "Wants a call next week"],
        ],
      },
      {
        ask: "Add the profiles in webinar.csv to my webinar agent.",
        tool: "omentir_import_csv_leads",
        say: "Imported 38 LinkedIn profiles. Outreach to them stays within your daily limits.",
        rows: [["Webinar follow-up", "38 leads added"]],
      },
    ],
  },
];

/** type: the ask is being written in the box. sent: it lands in the chat as
 *  a bubble. call: the tool line spins. done: the answer is in. out: the
 *  scene fades (after its last exchange only). */
type Phase = "type" | "sent" | "call" | "done" | "out";
/** `turn` is the exchange being played. `run` counts scene starts; run 0 is
 *  the finished frame the server sends. */
type Frame = { scene: number; turn: number; phase: Phase; typed: number; run: number };

const start = (scene: number, run: number): Frame => ({ scene, turn: 0, phase: "type", typed: 0, run });
const finished = (scenes: Scene[], scene: number): Frame => {
  const turn = scenes[scene].turns.length - 1;
  return { scene, turn, phase: "done", typed: scenes[scene].turns[turn].ask.length, run: 0 };
};

/** The wait after a key (ms): longer after a space or the end of a sentence,
 *  so the typing has a rhythm. A Chinese character is a whole word's worth of
 *  typing, so it takes longer than a letter. */
const keyDelay = (key: string) =>
  key === " " ? 46 : ".,?，。？".includes(key) ? 160 : key >= "\u3400" && key <= "\u9fff" ? 80 : 22;

/** The frame after this one, and how long to wait for it (ms). */
function advance(scenes: Scene[], frame: Frame): [next: Frame, delay: number] {
  const { turns } = scenes[frame.scene];
  switch (frame.phase) {
    case "type": {
      const { ask } = turns[frame.turn];
      if (frame.typed === ask.length) return [{ ...frame, phase: "sent" }, 420];
      // Before the first key: a look at the empty chat, or a breath after
      // the last answer.
      const first = frame.turn === 0 ? 900 : 500;
      return [{ ...frame, typed: frame.typed + 1 }, frame.typed === 0 ? first : keyDelay(ask[frame.typed - 1])];
    }
    case "sent":
      return [{ ...frame, phase: "call" }, 520];
    case "call":
      return [{ ...frame, phase: "done" }, 1200];
    case "done":
      // Time to read the answer, then the follow-up or the next assistant.
      return frame.turn < turns.length - 1
        ? [{ ...frame, turn: frame.turn + 1, phase: "type", typed: 0 }, 2400]
        : [{ ...frame, phase: "out" }, 3600];
    case "out":
      return [start((frame.scene + 1) % scenes.length, frame.run + 1), 360];
  }
}

/** How long each scene runs from first frame to last (ms): the time the
 *  line under its tab takes to fill. */
const sceneTimes = (scenes: Scene[]) =>
  scenes.map((_, scene) => {
    let total = 0;
    for (let frame = start(scene, 0); ; ) {
      const [next, delay] = advance(scenes, frame);
      total += delay;
      if (frame.phase === "out") return total;
      frame = next;
    }
  });

/** The pieces an answer comes in. English arrives a word at a time. Chinese
 *  has no spaces to split on, so it arrives two characters at a time, with a
 *  run of Latin letters or digits ("Omentir", "15") kept whole. The split is
 *  a fixed rule so the server and the browser cut the sentence the same way. */
const answerPieces = (say: string, spaced: boolean) =>
  spaced ? say.split(" ") : (say.match(/[\u3400-\u9fff]{1,2}[，。、：？！]*|[^\u3400-\u9fff]+/g) ?? [say]);

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export default function HomeAgentDemo() {
  const ref = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  // The asks are typed a character at a time and the answers arrive in
  // pieces, so both are needed in the page's language before they are cut.
  // The rest of a scene is plain text and is translated where it is shown.
  const { locale, t } = useSiteLocale();
  const scenes = useMemo(
    () =>
      locale === "en"
        ? SCENES
        : SCENES.map((scene) => ({
            ...scene,
            turns: scene.turns.map((turn) => ({ ...turn, ask: t(turn.ask), say: t(turn.say) })),
          })),
    [locale, t],
  );
  const sceneMs = useMemo(() => sceneTimes(scenes), [scenes]);
  const [frame, setFrame] = useState<Frame>(() => finished(scenes, 0));
  const [playing, setPlaying] = useState(false);

  // Play only while the window is on screen. Each time it comes into view
  // the scene starts over (scene one the first time), so the visitor never
  // lands in the middle of an exchange.
  useEffect(() => {
    const node = ref.current;
    if (!node || reducedMotion()) return;
    let started = false;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          const first = !started;
          started = true;
          setFrame((now) => start(first ? 0 : now.scene, now.run + 1));
        }
        setPlaying(entry.isIntersecting);
      },
      { threshold: 0.35 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!playing) return;
    const [next, delay] = advance(scenes, frame);
    const timer = window.setTimeout(() => setFrame(next), delay);
    return () => window.clearTimeout(timer);
  }, [frame, playing, scenes]);

  // Scroll the chat: keep the exchange on show at the bottom of the window.
  // While a follow-up is typed the view stays on the answer before it, and
  // it moves up when the follow-up is sent. CSS rests a chat scrolled to its
  // end, so this pulls it down from there by the distance still to go. The
  // sizes come from the layout, so it is measured again when the window
  // changes width.
  const shown = frame.phase === "type" ? frame.turn - 1 : frame.turn;
  useEffect(() => {
    const view = body.current;
    const thread = view?.querySelectorAll<HTMLElement>(".nx-agent-thread")[frame.scene];
    if (!view || !thread) return;
    const place = () => {
      const step = thread.children[shown] as HTMLElement | undefined;
      const end = Math.max(0, thread.offsetHeight - view.clientHeight);
      // The last exchange rests at the very end; an earlier one gets a
      // little room under it.
      const to = !step
        ? 0
        : step.nextElementSibling
          ? Math.max(0, step.offsetTop + step.offsetHeight + 20 - view.clientHeight)
          : end;
      thread.style.transform = `translateY(${end - Math.min(to, end)}px)`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(view);
    return () => observer.disconnect();
  }, [frame.scene, shown]);

  const open = scenes[frame.scene];
  const ask = open.turns[frame.turn].ask;
  const typing = frame.phase === "type";

  return (
    <div className="nx-agent-wrap">
      <div ref={ref} className="nx-card nx-agent" data-app={open.slug} data-playing={playing ? "" : undefined}>
        <div className="nx-agent-tabs">
          {scenes.map((scene, i) => (
            <button
              key={scene.slug}
              type="button"
              aria-pressed={i === frame.scene}
              onClick={() => setFrame((now) => (reducedMotion() ? finished(scenes, i) : start(i, now.run + 1)))}
            >
              {i === frame.scene && frame.run > 0 ? (
                <i key={frame.run} style={{ animationDuration: `${sceneMs[i]}ms` }} />
              ) : null}
              {/* The name labels the tab, so the logo is decoration. */}
              <span className="nx-agent-mark" aria-hidden="true">
                <IntegrationMark slug={scene.slug} />
              </span>
              <span>{scene.name}</span>
            </button>
          ))}
        </div>
        <div ref={body} className="nx-agent-body">
          {scenes.map((scene, i) => {
            const on = i === frame.scene;
            const state = !on ? undefined : frame.phase === "out" ? "out" : typing && frame.turn === 0 ? "new" : "chat";
            return (
              <div key={scene.slug} className="nx-agent-scene" data-state={state} aria-hidden={on ? undefined : true}>
                {/* The assistant's empty chat, on show while the first ask
                    is typed. */}
                <div className="nx-agent-new" aria-hidden="true">
                  <span className="nx-agent-mark">
                    <IntegrationMark slug={scene.slug} />
                  </span>
                  <b>{scene.name}</b>
                  <small>
                    <i />
                    Omentir connected
                  </small>
                </div>
                <div className="nx-agent-thread">
                  {scene.turns.map((turn, t) => {
                    // Exchanges already played stay finished; later ones wait
                    // hidden, in place.
                    const phase = !on || t > frame.turn ? undefined : t < frame.turn || frame.phase === "out" ? "done" : frame.phase;
                    const words = answerPieces(turn.say, locale === "en");
                    return (
                      <div key={turn.tool} className="nx-agent-step" data-phase={phase}>
                        <p className="nx-demo-me nx-agent-ask">{turn.ask}</p>
                        <div className="nx-agent-turn">
                          <div className="nx-agent-answer">
                            <p className="nx-agent-tool">
                              <i />
                              <span>Omentir</span>
                              <code>{turn.tool}</code>
                            </p>
                            {/* The answer comes in a word at a time, then its
                                card or rows. */}
                            <div className="nx-agent-reply" style={{ "--words": words.length } as CSSProperties}>
                              <p>
                                {words.map((word, n) => (
                                  <span key={n} style={{ "--w": n } as CSSProperties}>
                                    {word}
                                    {locale === "en" ? " " : null}
                                  </span>
                                ))}
                              </p>
                              {turn.quote ? (
                                <div className="nx-demo-draft">
                                  <small>{turn.quote[0]}</small>
                                  <p>{turn.quote[1]}</p>
                                </div>
                              ) : null}
                              {turn.rows ? (
                                <ul className="nx-demo-rows">
                                  {turn.rows.map(([label, value], n) => (
                                    <li key={label} style={{ "--i": n } as CSSProperties}>
                                      <span>{label}</span>
                                      <span>{value}</span>
                                    </li>
                                  ))}
                                </ul>
                              ) : null}
                            </div>
                          </div>
                          {/* Claude signs its latest answer with its mark;
                              the other apps show none (CSS). */}
                          <span className="nx-agent-mark nx-agent-who" aria-hidden="true">
                            <IntegrationMark slug={scene.slug} />
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
        {/* The message box. It only mirrors the ask while it is typed; the
            ask itself is the bubble in the chat above. */}
        <div className="nx-agent-compose" data-phase={frame.phase} aria-hidden="true">
          <p className="nx-agent-input">
            <span>
              {typing ? ask.slice(0, frame.typed) : null}
              {typing ? <i /> : null}
              {typing && frame.typed > 0 ? null : <em>{open.hint}</em>}
            </span>
          </p>
          <span className="nx-agent-send" data-on={typing && frame.typed > 0 ? "" : undefined}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
        </div>
      </div>
    </div>
  );
}
