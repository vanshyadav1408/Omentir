"use client";

import Link from "next/link";
import { useState } from "react";
import { TextField } from "@/app/ui/text-field";
import { WorkspaceAvatar } from "@/app/workspace-switcher";
import { linkedInSource, sameLinkedInPage, type CompetitorPage } from "@/lib/competitor-pages";

// First step of a Steal Customers agent: competitors are found for the user,
// who only ticks the ones to watch. Adding a link by hand is the fallback for
// a company the search missed.
export default function CompetitorPicker({
  competitors,
  selected,
  loading,
  lookupError,
  stepError,
  onToggle,
  onAdd,
  onSearch,
}: {
  competitors: CompetitorPage[];
  selected: string[];
  loading: boolean;
  lookupError: string;
  stepError: string;
  onToggle: (url: string) => void;
  onAdd: (item: CompetitorPage) => void;
  onSearch: () => void;
}) {
  const [link, setLink] = useState("");
  const [linkError, setLinkError] = useState("");

  function addLink() {
    if (!link.trim()) return;
    const source = linkedInSource(link);
    if (!source) {
      setLinkError("Use a LinkedIn company or profile link, like linkedin.com/company/acme.");
      return;
    }
    const listed = competitors.find((item) => sameLinkedInPage(item.url, source.url));
    if (!listed) onAdd(source);
    else if (!selected.includes(listed.url)) onToggle(listed.url);
    setLink("");
    setLinkError("");
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2
            style={{ fontFamily: "var(--font-varta)" }}
            className="text-[20px] font-semibold tracking-tight text-zinc-950"
          >
            Pick your competitors
          </h2>
          <p className="mt-1 text-[14px] font-medium text-zinc-700">
            Omentir reads the comments on their LinkedIn posts and messages the people likely to buy
            from you.
          </p>
          {stepError ? (
            <p role="alert" className="mt-2 text-[12px] font-light text-red-600">{stepError}</p>
          ) : null}
        </div>
        {!loading ? (
          <button
            type="button"
            onClick={onSearch}
            style={{ fontFamily: "var(--font-varta)" }}
            className="m3-btn m3-btn-outlined h-8 shrink-0 self-start sm:self-center"
          >
            <span className="translate-y-px">{competitors.length ? "Find more" : "Search again"}</span>
          </button>
        ) : null}
      </div>

      {competitors.length ? (
        <ul className="grid gap-2 sm:grid-cols-2">
          {competitors.map((item) => {
            const on = selected.includes(item.url);
            const details = [
              item.website,
              item.followers ? `${item.followers.toLocaleString("en-US")} followers` : "",
            ].filter(Boolean);
            return (
              <li
                key={item.url}
                className={`flex min-w-0 items-center gap-2 rounded-lg border pr-3 transition ${
                  on
                    ? "border-[#ba3871] bg-[rgba(186,56,113,0.08)]"
                    : "border-[var(--md-sys-color-outline-variant)] hover:border-[#ba3871]"
                }`}
              >
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-3 pl-3">
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={() => onToggle(item.url)}
                    className="shrink-0"
                  />
                  <WorkspaceAvatar name={item.name} faviconUrl={item.logoUrl} size={32} />
                  <span className="min-w-0">
                    <span className="block truncate text-[14px] font-semibold text-[var(--md-sys-color-on-surface)]">
                      {item.name}
                    </span>
                    <span className="block truncate text-[12px] text-[var(--md-sys-color-on-surface-variant)]">
                      {details.join(" · ") || item.url.replace(/^https?:\/\/(?:www\.)?/i, "")}
                    </span>
                  </span>
                </label>
                <a
                  href={/^https?:\/\//i.test(item.url) ? item.url : `https://${item.url}`}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`View ${item.name} on LinkedIn`}
                  className="shrink-0 text-[12px] font-medium text-[var(--md-sys-color-on-surface-variant)] underline underline-offset-2 hover:text-[var(--md-sys-color-on-surface)]"
                >
                  View
                </a>
              </li>
            );
          })}
        </ul>
      ) : null}

      {loading ? (
        <p role="status" className="flex items-center gap-2.5 text-[13px] font-medium text-zinc-700">
          <span
            aria-hidden="true"
            className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-[#ba3871] border-t-transparent"
          />
          Finding your competitors on LinkedIn (15 seconds)
        </p>
      ) : null}
      {lookupError ? (
        <p role="alert" className="text-[13px] font-medium text-red-600">{lookupError}</p>
      ) : null}

      <div>
        <div className="flex items-end gap-2">
          <TextField
            className="min-w-0 flex-1"
            label="Missing one? Add its LinkedIn link"
            value={link}
            onChange={(event) => {
              setLink(event.target.value);
              setLinkError("");
            }}
            // A link left in the box would otherwise be dropped by Continue.
            onBlur={addLink}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              addLink();
            }}
            placeholder="linkedin.com/company/acme"
          />
          <button
            type="button"
            onClick={addLink}
            disabled={!link.trim()}
            className="m3-btn m3-btn-outlined shrink-0 px-4 text-sm disabled:cursor-not-allowed disabled:opacity-60"
          >
            Add
          </button>
        </div>
        {/* Under the row, so the message does not push the button off the field. */}
        {linkError ? (
          <p role="alert" className="mt-2 text-[12px] font-light text-red-600">{linkError}</p>
        ) : null}
      </div>

      <p className="text-[12px] font-medium leading-5 text-zinc-600">
        We suggest competitors, and decide who is likely to buy, from your product details in{" "}
        <Link
          href="/workspace"
          className="font-semibold text-zinc-900 underline decoration-zinc-400 underline-offset-2 hover:text-zinc-950"
        >
          Workspace
        </Link>
        .
      </p>
    </div>
  );
}
