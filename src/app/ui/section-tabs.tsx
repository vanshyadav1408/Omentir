"use client";

import Link from "next/link";

/** Opens a section whose layout is already on screen, so only the URL has to change. */
export function openSection(href: string) {
  if (window.location.pathname !== href) window.history.pushState(null, "", href + window.location.hash);
}

/** Tab row where every tab has its own URL. */
export function SectionTabs({
  basePath,
  sections,
  active,
}: {
  basePath: string;
  sections: ReadonlyArray<readonly [string, string]>;
  active: string;
}) {
  return (
    <div className="flex items-center gap-6 overflow-x-auto border-b border-zinc-200 pt-4 md:pt-0">
      {sections.map(([slug, label]) => {
        const href = slug ? `${basePath}/${slug}` : basePath;
        return (
          <Link
            key={slug}
            href={href}
            prefetch={false}
            onNavigate={(event) => {
              event.preventDefault();
              openSection(href);
            }}
            aria-current={active === label ? "page" : undefined}
            className="app-tab rounded-none leading-none"
          >
            {label}
          </Link>
        );
      })}
    </div>
  );
}
