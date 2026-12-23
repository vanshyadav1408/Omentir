"use client";

import { useState } from "react";
import { Skeleton } from "@/app/app-skeletons";
import Spinner from "@/app/ui/spinner";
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
  showHint = true,
  onToggle,
  onAdd,
  onSearch,
}: {
  competitors: CompetitorPage[];
  selected: string[];
  loading: boolean;
  // Steal Customers opens on this step, so it says what the agent does. An
  // Intent Signals agent already ticked the signal by name one step earlier.
  showHint?: boolean;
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
          {showHint ? (
            <p className="mt-1 text-[14px] font-medium text-zinc-700">
              Omentir messages likely buyers who comment on their LinkedIn posts.
            </p>
          ) : null}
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
            {competitors.length ? "Find more" : "Search again"}
          </button>
        ) : null}
      </div>

      {loading ? (
        <p role="status" className="flex items-center gap-3 text-[14px] font-semibold text-[var(--md-sys-color-on-surface)]">
          <Spinner className="h-6 w-6 text-[var(--md-sys-color-primary)]" />
          Finding your competitors (15 seconds)
        </p>
      ) : null}

      {competitors.length || loading ? (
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
          {/* Results land in these spots, so the wait looks like a search. */}
          {loading
            ? Array.from({ length: competitors.length ? 2 : 6 }, (_, index) => (
                <li
                  key={`loading-${index}`}
                  aria-hidden="true"
                  className="flex items-center gap-3 rounded-lg border border-[var(--md-sys-color-outline-variant)] p-3"
                >
                  <Skeleton className="h-8 w-8 shrink-0" />
                  <span className="min-w-0 flex-1">
                    <Skeleton className="h-3.5 w-2/5" />
                    <Skeleton className="mt-2 h-3 w-3/5" />
                  </span>
                </li>
              ))
            : null}
        </ul>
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
            className="m3-btn m3-btn-outlined m3-btn-field shrink-0 disabled:cursor-not-allowed disabled:opacity-60"
          >
            Add
          </button>
        </div>
        {/* Under the row, so the message does not push the button off the field. */}
        {linkError ? (
          <p role="alert" className="mt-2 text-[12px] font-light text-red-600">{linkError}</p>
        ) : null}
      </div>
    </div>
  );
}
