"use client";

import Image from "next/image";
import type { ReactNode } from "react";
import { useState } from "react";
import LogoMark from "./logo-mark";

const FACE_SRC: Record<string, string> = {
  You: "/home-mock/you.jpg",
  "Priya Nair": "/home-mock/priya-nair.jpg",
  "James Okonkwo": "/home-mock/james-okonkwo.jpg",
  "Elena Voss": "/home-mock/elena-voss.jpg",
  "Chris Pell": "/home-mock/chris-pell.jpg",
  "Amina Rahman": "/home-mock/amina-rahman.jpg",
  "Noah Berg": "/home-mock/noah-berg.jpg",
  Latticeway: "/home-mock/latticeway.jpg",
};

const NAV = [
  { id: "overview", label: "Overview" },
  { id: "agents", label: "AI Agents" },
  { id: "messages", label: "Messages" },
  { id: "leads", label: "Leads" },
] as const;

const FILTERS = ["VP Sales", "Head of Growth", "B2B SaaS", "United States"] as const;

type ChatEvent =
  | { kind: "sys"; text: string; focusOnly?: boolean }
  | { kind: "you"; text: string; when?: string }
  | { kind: "them"; text: string; when?: string };

type Thread = {
  name: string;
  title: string;
  preview: string;
  time: string;
  booked?: boolean;
  interested?: boolean;
  log: ChatEvent[];
};

const THREADS: Thread[] = [
  {
    name: "Elena Voss",
    title: "VP Sales",
    preview: "Yes, booked Thursday 11am PT.",
    time: "2m",
    log: [
      { kind: "sys", text: "Invite sent Monday 8:04am", focusOnly: true },
      { kind: "sys", text: "Connection request accepted" },
      {
        kind: "you",
        text: "Hi, saw you're hiring AEs. Will the new reps be building their own pipeline too?",
        when: "Tue 9:12am",
      },
      {
        kind: "them",
        text: "Yes, for now. We don't have SDR coverage yet.",
        when: "Wed 4:18pm",
      },
      { kind: "sys", text: "Follow-up sent after 3 days" },
      {
        kind: "you",
        text: "That's the gap I'm working on at Harborline. Want to see how we find buyers on LinkedIn without adding an SDR team?",
        when: "Fri 9:02am",
      },
      {
        kind: "them",
        text: "Yes, that'd be useful. Thursday morning?",
        when: "Fri 11:41am",
      },
      {
        kind: "you",
        text: "Thursday works. Here's my calendar: calendly.com/you/20min",
        when: "Fri 11:58am",
      },
      {
        kind: "them",
        text: "Yes, booked Thursday 11am PT.",
        when: "Fri 12:06pm",
      },
    ],
  },
  {
    name: "Priya Nair",
    title: "Head of Growth",
    preview: "You: Harborline just opened an AE seat.",
    time: "1h",
    log: [
      { kind: "sys", text: "Connection request accepted" },
      {
        kind: "you",
        text: "Harborline just opened an AE seat. Who owns filling it?",
      },
    ],
  },
  {
    name: "Dana Whitfield",
    title: "VP Revenue",
    preview: "Interested. What does setup look like?",
    time: "2h",
    interested: true,
    log: [
      { kind: "sys", text: "Connection request accepted" },
      {
        kind: "you",
        text: "Saw the AE roles. Do new reps have to build pipeline themselves right now?",
      },
      { kind: "them", text: "Interested. What does setup look like?" },
    ],
  },
  {
    name: "Noah Berg",
    title: "CRO",
    preview: "Next quarter is tight on new tools.",
    time: "3h",
    log: [
      { kind: "sys", text: "Connection request accepted" },
      {
        kind: "you",
        text: "If AE hires are expected to find their own meetings, that's the part we help with.",
      },
      { kind: "them", text: "Next quarter is tight on new tools." },
    ],
  },
  {
    name: "James Okonkwo",
    title: "Founder",
    preview: "Connection request sent",
    time: "1d",
    log: [{ kind: "sys", text: "Connection request sent" }],
  },
  {
    name: "Marco Silva",
    title: "Sales Director",
    preview: "Follow-up scheduled for Monday",
    time: "2d",
    log: [
      { kind: "sys", text: "Connection request accepted" },
      {
        kind: "you",
        text: "Curious how new AEs get their first meetings in the first 90 days.",
      },
      { kind: "sys", text: "Follow-up scheduled for Monday" },
    ],
  },
];

function initials(name: string) {
  return name
    .split(" ")
    .filter(Boolean)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

function Face({ name, size = "md" }: { name: string; size?: "sm" | "md" }) {
  const src = FACE_SRC[name];
  return (
    <span className={`home-mock-face is-${size}`}>
      {src ? (
        <Image src={src} alt="" width={size === "sm" ? 28 : 36} height={size === "sm" ? 28 : 36} />
      ) : (
        initials(name)
      )}
    </span>
  );
}

function LinkedInMark() {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src="/linkedin-in-mark.svg" alt="" className="home-mock-in" />
  );
}

function FitRing({ score, low = false }: { score: number; low?: boolean }) {
  return (
    <span className={`home-mock-ring${low ? " is-low" : ""}`}>
      <svg viewBox="0 0 36 36" aria-hidden="true">
        <circle cx="18" cy="18" r="15.9" />
        <circle cx="18" cy="18" r="15.9" strokeDasharray={`${score} 100`} />
      </svg>
      <b>{score}</b>
    </span>
  );
}

function Shell({
  page,
  title,
  action,
  search,
  compact,
  live,
  children,
}: {
  page: "overview" | "agents" | "messages" | "leads" | "product";
  title: string;
  action?: string;
  search?: string;
  compact?: boolean;
  live?: boolean;
  children: ReactNode;
}) {
  const active = page === "product" ? "" : page;
  return (
    <div className={`home-mock-app${compact ? " is-compact" : ""}${live ? " is-live" : ""}`}>
      {compact ? null : (
        <aside className="home-mock-rail">
          <p className="home-mock-brand">
            <LogoMark className="h-4 w-4" />
            Omentir
          </p>
          <ul>
            {NAV.map((item) => (
              <li key={item.id} className={item.id === active ? "is-on" : undefined}>
                {item.label}
              </li>
            ))}
          </ul>
          <p className={page === "product" ? "is-on" : undefined}>Workspace</p>
        </aside>
      )}
      <div className="home-mock-stage">
        <header className="home-mock-top">
          <h3>{title}</h3>
          {search ? <p className="home-mock-search">{search}</p> : null}
          {action ? <span className="home-mock-btn">{action}</span> : null}
        </header>
        {children}
      </div>
    </div>
  );
}

export function MockProductScreen() {
  return (
    <Shell page="product" title="Workspace" action="Save changes">
      <div className="home-mock-product">
        <div className="home-mock-fields">
          <label>
            <span>Company Name</span>
            <b>Harborline</b>
          </label>
          <label>
            <span>Website</span>
            <b>harborline.com</b>
          </label>
          <label>
            <span>Industry</span>
            <b>Software Development &amp; SaaS</b>
          </label>
          <label>
            <span>Company Size</span>
            <b>11 - 50 employees</b>
          </label>
          <label className="is-wide">
            <span>Company Description</span>
            <b>We help VP Sales fill AE pipeline from LinkedIn without an SDR team.</b>
          </label>
          <label className="is-wide">
            <span>Pain Points</span>
            <b>AE seats open, no SDR team, outbound lives in the founder&apos;s LinkedIn.</b>
          </label>
          <label className="is-wide">
            <span>Demo booking link</span>
            <b>calendly.com/you/20min</b>
          </label>
          <div className="home-mock-connected">
            <Face name="You" size="sm" />
            <span>
              <strong>
                Your LinkedIn
                <LinkedInMark />
              </strong>
              Invites and messages go out as you
            </span>
            <em>Connected</em>
          </div>
        </div>
        <aside className="home-mock-target">
          <p className="home-mock-kicker">Who you want</p>
          <ul className="home-mock-chips">
            {FILTERS.map((chip) => (
              <li key={chip}>{chip}</li>
            ))}
          </ul>
          <p className="home-mock-kicker">How people score against it</p>
          <ul className="home-mock-preview">
            <li>
              <Face name="Priya Nair" />
              <span>
                <strong>
                  Priya Nair
                  <LinkedInMark />
                </strong>
                Head of Growth
              </span>
              <FitRing score={94} />
            </li>
            <li>
              <Face name="Elena Voss" />
              <span>
                <strong>
                  Elena Voss
                  <LinkedInMark />
                </strong>
                VP Sales
              </span>
              <FitRing score={88} />
            </li>
            <li className="is-dim">
              <Face name="Chris Pell" />
              <span>
                <strong>Chris Pell</strong>
                Sales intern
              </span>
              <FitRing score={41} low />
            </li>
          </ul>
        </aside>
      </div>
    </Shell>
  );
}

type PhoneView = "list" | "detail";

/** Phones show the list and the detail one at a time; this returns to the list. */
function BackButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="home-mock-back" onClick={onClick}>
      <svg viewBox="0 0 12 12" aria-hidden="true">
        <path
          d="M7.5 2.5 4 6l3.5 3.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      {label}
    </button>
  );
}

function ChatLog({ thread, focus }: { thread: Thread; focus: boolean }) {
  return (
    <div className="home-mock-log">
      <div className="home-mock-log-stack">
        {thread.log.map((event, index) => {
          if (event.kind === "sys") {
            if (event.focusOnly && !focus) return null;
            return (
              <p key={index} className="home-mock-sys">
                {event.text}
              </p>
            );
          }
          const you = event.kind === "you";
          return (
            <div key={index} className={`home-mock-line${you ? " is-you" : " is-them"}`}>
              {you ? null : <Face name={thread.name} size="sm" />}
              {you && focus && event.when ? (
                <time className="home-mock-when">{event.when}</time>
              ) : null}
              <p className="home-mock-bubble">{event.text}</p>
              {you ? <Face name="You" size="sm" /> : null}
              {!you && focus && event.when ? (
                <time className="home-mock-when">{event.when}</time>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function InboxBody({
  booked,
  focus,
  tab,
  interactive = false,
}: {
  booked: boolean;
  focus: boolean;
  tab: "All" | "Meetings booked" | "Interested";
  interactive?: boolean;
}) {
  const threads = booked
    ? THREADS.map((thread) =>
        thread.name === "Elena Voss" ? { ...thread, booked: true } : thread,
      )
    : THREADS;
  const [selectedName, setSelectedName] = useState(threads[0].name);
  const selected = threads.find((thread) => thread.name === selectedName) ?? threads[0];
  const [view, setView] = useState<PhoneView>("detail");
  const phoneViews = interactive && !focus;
  const bookedCount = threads.filter((thread) => thread.booked).length;
  const interestedCount = threads.filter((thread) => thread.interested).length;

  return (
    <>
      <div className="home-mock-tabs">
        {(["All", "Meetings booked", "Interested"] as const).map((item) => (
          <span key={item} className={item === tab ? "is-on" : undefined}>
            {item}
            <b>
              {item === "All"
                ? threads.length
                : item === "Meetings booked"
                  ? bookedCount
                  : interestedCount}
            </b>
          </span>
        ))}
      </div>
      <div
        className={`home-mock-split is-inbox${focus ? " is-focus" : ""}`}
        data-view={phoneViews ? view : undefined}
      >
        {focus ? null : (
          <div className="home-mock-threadcol">
            <ul className="home-mock-threads">
              {threads.map((thread) => {
                const on = thread.name === selected.name;
                const pick = interactive
                  ? () => {
                      setSelectedName(thread.name);
                      setView("detail");
                    }
                  : undefined;
                return (
                  <li
                    key={thread.name}
                    className={on ? "is-on" : undefined}
                  >
                    {pick ? (
                      <button
                        type="button"
                        className="home-mock-pick"
                        aria-pressed={on}
                        aria-label={`${thread.name}, ${thread.title}${thread.booked ? ", meeting booked" : ""}`}
                        onClick={pick}
                      />
                    ) : null}
                    <Face name={thread.name} />
                    <span>
                      <strong>
                        {thread.name}
                        {thread.booked ? <em>Meeting booked</em> : null}
                      </strong>
                      {thread.title}
                      <small>{thread.preview}</small>
                    </span>
                    <time>{thread.time}</time>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        <div className="home-mock-chat">
          <header>
            {phoneViews ? <BackButton label="Inbox" onClick={() => setView("list")} /> : null}
            <Face name={selected.name} />
            <div>
              <strong>
                {selected.name}
                <LinkedInMark />
                {selected.booked ? <em>Meeting booked</em> : null}
              </strong>
              <p>{selected.title}</p>
            </div>
          </header>
          <ChatLog key={selected.name} thread={selected} focus={focus} />
          <p className="home-mock-composer">Write a message</p>
        </div>
      </div>
    </>
  );
}

export function MockInboxScreen({
  booked = false,
  compact = false,
  focus = false,
  interactive = false,
}: {
  booked?: boolean;
  compact?: boolean;
  focus?: boolean;
  interactive?: boolean;
}) {
  return (
    <Shell
      page="messages"
      title="Messages"
      search={focus ? undefined : "Search conversations"}
      compact={compact}
      live={interactive}
    >
      <InboxBody booked={booked} focus={focus} tab="All" interactive={interactive} />
    </Shell>
  );
}

export function MockStealScreen({ compact = false }: { compact?: boolean }) {
  return (
    <Shell page="leads" title="Leads" action="Add leads" compact={compact}>
      <div className="home-mock-tabs">
        <span>All contacts</span>
        <span className="is-on">Latticeway commenters</span>
      </div>
      <div className="home-mock-split is-steal">
        <article className="home-mock-post">
          <p className="home-mock-kicker">Competitor post</p>
          <header>
            <Face name="Latticeway" />
            <span>
              <strong>Latticeway</strong>
              Company page
            </span>
          </header>
          <p>
            We just shipped the new AE onboarding track. Ramp still takes too long. What are you
            using for the first 10 hires?
          </p>
          <ul>
            <li className="is-on">
              <Face name="Elena Voss" size="sm" />
              <span>
                <strong>Elena Voss</strong>
                We are hiring AEs and the ramp is the hard part.
              </span>
            </li>
            <li>
              <Face name="Noah Berg" size="sm" />
              <span>
                <strong>Noah Berg</strong>
                Same bottleneck. Pipeline is the constraint.
              </span>
            </li>
            <li>
              <Face name="Amina Rahman" size="sm" />
              <span>
                <strong>Amina Rahman</strong>
                Same here. Ramp is the slow part for us too.
              </span>
            </li>
          </ul>
        </article>
        <div className="home-mock-detail is-fill">
          <div className="home-mock-person">
            <Face name="Elena Voss" />
            <div>
              <strong>
                Elena Voss
                <LinkedInMark />
              </strong>
              <p>VP Sales</p>
            </div>
            <FitRing score={88} />
          </div>
          <p className="home-mock-note">
            <strong>Post:</strong> We just shipped the new AE onboarding track. Ramp still takes too
            long.
          </p>
          <p className="home-mock-note">
            <strong>Their comment:</strong> We are hiring AEs and the ramp is the hard part.
          </p>
          <div className="home-mock-sect">
            <div className="home-mock-draft">
              <span>Draft, from your LinkedIn</span>
              Saw your comment on Latticeway&apos;s onboarding post. Open to 20 minutes?
            </div>
            <div className="home-mock-actions">
              <span className="home-mock-btn">Approve and send</span>
              <span className="home-mock-btn is-ghost">Edit draft</span>
            </div>
          </div>
        </div>
      </div>
    </Shell>
  );
}
