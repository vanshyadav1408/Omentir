"use client";

import { useEffect } from "react";

/** Makes the top of the homepage move one slide per gesture. A quick flick of
 *  the wheel or trackpad used to fly past the hero's second line and the
 *  problem scenes before anyone read them. From the top of the page down to
 *  the last `.nx-stop` (home-story.tsx), a wheel gesture, a swipe or a
 *  scrolling key glides to the next stop instead. Wheel input is swallowed
 *  during the glide, and after it while it still looks like the flick's
 *  dying momentum: a pause or a harder push counts as a new gesture at once.
 *  After SETTLE_MS a steady stream (no longer shrinking) counts too, and
 *  after SETTLE_MAX_MS anything does, because a trackpad can send wheel
 *  events nonstop, and waiting for them to pause froze the page. Past the last
 *  stop the page scrolls freely again. Native scroll snapping cannot do this:
 *  proximity lets a flick pass, and mandatory pins the page in place when the
 *  stops are more than a screen apart. */

/** How long one glide takes. */
const GLIDE_MS = 750;
/** After a glide lands, wheel input that is still shrinking (momentum) is
 *  swallowed for at least this long, and anything for at most the second. */
const SETTLE_MS = 600;
const SETTLE_MAX_MS = 2000;
/** A pause between wheel events this long starts a new gesture. */
const GAP_MS = 120;
/** Wheel or swipe travel needed before a gesture counts. */
const MIN_TRAVEL = 24;

const KEYS: Record<string, 1 | -1> = { ArrowDown: 1, PageDown: 1, " ": 1, ArrowUp: -1, PageUp: -1 };

const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

export default function HomeScrollStops() {
  useEffect(() => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    let stops: number[] = [];
    const measure = () => {
      stops = [
        0,
        ...Array.from(
          document.querySelectorAll<HTMLElement>(".nx-stop"),
          (el) => Math.round(el.getBoundingClientRect().top + window.scrollY),
        ),
      ].sort((a, b) => a - b);
    };
    measure();

    let gliding = false;
    /** After a glide, momentum is swallowed until a new gesture or this time. */
    let settling = false;
    let settledAt = 0;
    let lastAt = 0;
    let lastAbs = 0;
    /** Wheel events in a row that did not shrink. */
    let flatRun = 0;
    let travel = 0;
    let frame: number | null = null;

    /** Whether a scroll from here in `dir` belongs to the stepped part. */
    const inStory = (dir: number) => {
      const y = window.scrollY;
      const last = stops[stops.length - 1] ?? 0;
      return dir > 0 ? y < last - 2 : y > 2 && y <= last + 2;
    };

    const glide = (dir: number) => {
      const y = window.scrollY;
      const target = dir > 0 ? stops.find((s) => s > y + 2) : [...stops].reverse().find((s) => s < y - 2);
      if (target === undefined) return;
      gliding = true;
      travel = 0;
      if (reduce.matches) {
        window.scrollTo(0, target);
        gliding = false;
        settling = true;
        settledAt = performance.now();
        return;
      }
      const start = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - start) / GLIDE_MS);
        window.scrollTo(0, y + (target - y) * ease(t));
        if (t < 1) frame = window.requestAnimationFrame(step);
        else {
          frame = null;
          gliding = false;
          settling = true;
          settledAt = now;
        }
      };
      frame = window.requestAnimationFrame(step);
    };

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
      const dir = Math.sign(e.deltaY);
      if (!dir) return;
      const now = performance.now();
      const abs = Math.abs(e.deltaY);
      // Momentum only shrinks; a pause or a harder push is the visitor again.
      const fresh = now - lastAt > GAP_MS || abs > lastAbs * 1.2 + 2;
      flatRun = abs >= lastAbs ? flatRun + 1 : 0;
      lastAt = now;
      lastAbs = abs;
      const since = now - settledAt;
      const momentum = since < SETTLE_MS || (since < SETTLE_MAX_MS && (abs < 10 || flatRun < 4));
      // The momentum of the flick that started a glide, including one that
      // just landed on the last stop.
      if (gliding || (settling && !fresh && momentum)) {
        e.preventDefault();
        return;
      }
      settling = false;
      if (!inStory(dir)) {
        travel = 0;
        return;
      }
      e.preventDefault();
      if (Math.sign(travel) !== dir) travel = 0;
      travel += e.deltaY;
      if (Math.abs(travel) >= MIN_TRAVEL) glide(dir);
    };

    let touchY: number | null = null;
    const onTouchStart = (e: TouchEvent) => {
      touchY = e.touches.length === 1 ? e.touches[0].clientY : null;
    };
    const onTouchMove = (e: TouchEvent) => {
      if (touchY === null) return;
      const dir = Math.sign(touchY - e.touches[0].clientY);
      if (dir && inStory(dir) && e.cancelable) e.preventDefault();
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (touchY === null) return;
      const moved = touchY - e.changedTouches[0].clientY;
      touchY = null;
      const dir = Math.sign(moved);
      if (Math.abs(moved) >= MIN_TRAVEL && inStory(dir) && !gliding) glide(dir);
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, button, a, [contenteditable]")) return;
      const base = KEYS[e.key];
      if (!base) return;
      const dir = e.key === " " && e.shiftKey ? -1 : base;
      if (!inStory(dir)) return;
      e.preventDefault();
      if (!gliding) glide(dir);
    };

    window.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("touchend", onTouchEnd, { passive: true });
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", measure, { passive: true });
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", measure);
    };
  }, []);

  return null;
}
