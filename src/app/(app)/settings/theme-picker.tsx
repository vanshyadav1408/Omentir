import { flushSync } from "react-dom";
import { APP_THEMES, DEFAULT_APP_THEME, type AppTheme } from "@/lib/app-theme";
import { useAppTheme } from "../app-theme-shell";

function ThemePreview({ id }: { id: AppTheme }) {
  return (
    <span
      aria-hidden="true"
      data-theme-preview={id}
      className="flex h-20 gap-2 bg-[var(--site-bg)] p-2 text-[var(--site-primary)] sm:h-24 sm:gap-3 sm:p-3"
    >
      <span className="flex w-1/4 flex-col gap-2 pt-1">
        <span className="ml-1 flex items-center gap-1">
          <span className="size-2 rounded-full bg-current" />
          <span className="h-1 w-1/2 rounded-full bg-[var(--site-text)] opacity-70" />
        </span>
        <span className="rounded bg-[var(--app-nav-active-bg)] p-1">
          <span className="block h-1 w-3/4 rounded-full bg-current" />
        </span>
        <span className="ml-1 h-1 w-1/2 rounded-full bg-[var(--site-text-2)] opacity-40" />
        <span className="ml-1 h-1 w-2/3 rounded-full bg-[var(--site-text-2)] opacity-40" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-2 rounded-lg bg-[var(--app-panel-bg)] p-2">
        <span className="flex items-center justify-between">
          <span className="h-1.5 w-1/3 rounded-full bg-[var(--site-text)] opacity-80" />
          <span className="h-2 w-1/4 rounded-full bg-current" />
        </span>
        <span className="min-h-0 flex-1 rounded bg-[var(--site-card)] px-2 pt-1">
          <svg className="h-full w-full" viewBox="0 0 140 36" preserveAspectRatio="none">
            <path d="M0 29 18 21 33 24 54 12 70 18 90 9 107 14 130 3 140 5V36H0Z" fill="currentColor" opacity=".12" />
            <path d="M0 29 18 21 33 24 54 12 70 18 90 9 107 14 130 3 140 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
          </svg>
        </span>
      </span>
    </span>
  );
}

export default function ThemePicker() {
  const { theme, selectTheme, saving } = useAppTheme();

  function changeTheme(id: AppTheme, event: React.ChangeEvent<HTMLInputElement>) {
    if (
      !document.startViewTransition ||
      !CSS.supports("selector(:active-view-transition-type(theme))") ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      selectTheme(id);
      return;
    }

    const click = event.nativeEvent;
    const pointer = click instanceof MouseEvent && click.detail > 0;
    const card = event.currentTarget.getBoundingClientRect();
    const x = pointer ? click.clientX : card.left + card.width / 2;
    const y = pointer ? click.clientY : card.top + card.height / 2;
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));

    const transition = document.startViewTransition(() => {
      // Capture only the old palette so the live picker still accepts clicks.
      transition.types.add("theme");
      flushSync(() => selectTheme(id));
    });
    void transition.ready.then(() => {
      const origin = `${x}px ${y}px`;
      document.documentElement.animate(
        { opacity: [1, 1], "--theme-origin": [origin, origin], "--theme-radius": ["0px", `${radius + 1}px`] },
        { duration: 450, easing: "ease-in-out", pseudoElement: "::view-transition" },
      );
    }, () => {
      // Another selection can skip this transition before it starts.
    });
  }

  return (
    <fieldset className="min-w-0">
      <legend className="sr-only">Color theme</legend>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 xl:grid-cols-5">
        {APP_THEMES.map(({ id, name }) => (
          <label key={id} className="relative">
            <input
              className="peer absolute inset-0 size-full cursor-pointer scroll-m-2 opacity-0"
              type="radio"
              name="appTheme"
              value={id}
              checked={theme === id}
              onChange={(event) => changeTheme(id, event)}
            />
            <span className="block overflow-hidden rounded-xl border border-[var(--site-border)] bg-[var(--site-card)] transition-colors peer-hover:border-[var(--site-text-3)] peer-checked:border-[var(--site-primary)] peer-checked:ring-1 peer-checked:ring-[var(--site-primary)] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-4 peer-focus-visible:outline-[var(--site-primary)]">
              <ThemePreview id={id} />
              <span className="flex items-center gap-1 px-2 py-2.5 text-[13px] font-medium sm:gap-1.5 sm:px-3">
                {name}
                {id === DEFAULT_APP_THEME && (
                  <span className="text-xs font-normal text-[var(--site-text-2)]">Default</span>
                )}
                <span
                  aria-hidden="true"
                  className={`ml-auto grid size-4 shrink-0 place-items-center rounded-full ${
                    theme === id
                      ? "bg-[var(--site-primary)] text-[var(--site-on-primary)]"
                      : "border border-[var(--site-text-3)]"
                  }`}
                >
                  {theme === id && <span className="material-symbols-outlined ms-size-16">check</span>}
                </span>
              </span>
            </span>
          </label>
        ))}
      </div>
      <p role="status" className="mt-4 text-xs text-[var(--site-text-2)]">
        {saving ? "Saving theme..." : null}
      </p>
    </fieldset>
  );
}
