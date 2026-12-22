"use client";

import { useEffect } from "react";

/** Settles the top of the homepage on its slides, the way wisprflow.ai does.
 *  The page scrolls natively: wheel, trackpad, touch and keys are never
 *  intercepted. Once scrolling stops anywhere between the top and the last
 *  `.nx-stop` (home-story.tsx), the page eases to the stop next to the one it
 *  last settled on, in the direction it moved: one slide per gesture, so a
 *  quick flick cannot fly past the hero's second line or the problem scenes.
 *  A link or the Home and End keys jump freely, and the page settles on the
 *  stop nearest where they land. Past the last stop the page scrolls freely. Native scroll snapping cannot
 *  do this: proximity lets a flick pass, and mandatory pins the page in place
 *  when the stops are more than a screen apart. */

/** Scrolling counts as stopped after this long without a scroll event. */
const IDLE_MS = 150;
/** A move smaller than this from the last stop does not count as a step. */
const SLACK = 4;
/** How long a snap takes: short hops quickly, long ones a little slower. */
const snapMs = (distance: number) => Math.min(600, 300 + distance * 0.25);

const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/** Where the page is left alone. On a phone the story is not pinned
 *  (globals.css, "Homepage on phones"), and on any touch screen moving the
 *  page after the finger lifts fights the browser's own momentum scroll. */
const NO_SETTLE = "(max-width: 820px), (max-height: 680px), (pointer: coarse)";

export default function HomeScrollStops() {
  useEffect(() => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    const off = window.matchMedia(NO_SETTLE);
    let stops = [0];
    const measure = () => {
      if (off.matches) return;
      stops = [
        0,
        ...Array.from(
          document.querySelectorAll<HTMLElement>(".nx-stop"),
          (el) => Math.round(el.getBoundingClientRect().top + window.scrollY),
        ),
      ].sort((a, b) => a - b);
    };
    measure();
    const nearest = (y: number) => stops.reduce((a, b) => (Math.abs(b - y) < Math.abs(a - y) ? b : a));

    /** The stop the page last settled on; null once it leaves the stops or
     *  jumps, and then the next settle picks the nearest one. */
    let settled: number | null = window.scrollY <= (stops[stops.length - 1] ?? 0) ? nearest(window.scrollY) : null;
    let idle: number | null = null;
    let frame: number | null = null;
    let touching = false;

    const stop = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = null;
    };

    const snap = () => {
      idle = null;
      if (off.matches || touching || frame !== null) return;
      const y = window.scrollY;
      const last = stops[stops.length - 1] ?? 0;
      if (y > last + SLACK) {
        settled = null;
        return;
      }
      // Reaching the very top is always where the visitor meant to go.
      if (y <= SLACK) {
        settled = 0;
        return;
      }
      const from = settled;
      let target = from ?? nearest(y);
      if (from !== null && y > from + SLACK) target = stops.find((s) => s > from) ?? from;
      else if (from !== null && y < from - SLACK) target = [...stops].reverse().find((s) => s < from) ?? from;
      settled = target;
      if (Math.abs(target - y) < 1) return;
      if (reduce.matches) {
        window.scrollTo(0, target);
        return;
      }
      const start = performance.now();
      const ms = snapMs(Math.abs(target - y));
      const step = (now: number) => {
        const t = Math.min(1, (now - start) / ms);
        window.scrollTo(0, y + (target - y) * ease(t));
        frame = t < 1 ? window.requestAnimationFrame(step) : null;
      };
      frame = window.requestAnimationFrame(step);
    };

    const onScroll = () => {
      if (off.matches) {
        settled = null;
        return;
      }
      if (frame !== null) return;
      if (idle !== null) window.clearTimeout(idle);
      idle = window.setTimeout(snap, IDLE_MS);
    };
    // Any new input from the visitor takes over from a snap in progress.
    const onInput = () => stop();
    const onJump = () => {
      stop();
      settled = null;
    };
    const onKey = (e: KeyboardEvent) => (e.key === "Home" || e.key === "End" ? onJump() : stop());
    const onTouchStart = () => {
      touching = true;
      stop();
    };
    const onTouchEnd = () => {
      touching = false;
      onScroll();
    };
    const onResize = () => {
      if (off.matches) stop();
      measure();
      settled = null;
    };

    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("wheel", onInput, { passive: true });
    window.addEventListener("keydown", onKey);
    window.addEventListener("click", onJump);
    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchend", onTouchEnd, { passive: true });
    window.addEventListener("touchcancel", onTouchEnd, { passive: true });
    window.addEventListener("resize", onResize, { passive: true });
    return () => {
      stop();
      if (idle !== null) window.clearTimeout(idle);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("wheel", onInput);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("click", onJump);
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchEnd);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  return null;
}
