"use client";

import { useEffect } from "react";

/** Drives the homepage's pinned scroll sections. For each `[data-nx-act]` it
 *  tracks how far the viewport has moved through it (0 to 1) and writes that
 *  as `--p` on the elements inside it marked `data-nx-p`: the ones whose CSS
 *  reads it. `--p` is registered in globals.css and does not inherit, so a
 *  write restyles those elements and not the whole section.
 *  The written value follows the scroll position on a spring instead of
 *  copying it. A mouse wheel moves the page a hundred pixels at a time, and
 *  copied straight, each notch shows as a jump in every fade and slide.
 *  An act that declares `data-nx-steps` also gets a `data-step` index;
 *  globals.css does the rest.
 *  An act with `data-nx-burst="<p>"` has `data-burst` while it is at or past
 *  that point, so an effect can run to its end on its own instead of
 *  following the scroll. Its value is "go" when the visitor scrolled into it
 *  and empty when the page loaded already past it, so CSS can play the
 *  effect only in the first case. Scrolling back above the point removes it.
 *  Steps and bursts read the scroll position itself, not the spring.
 *  Each `[data-nx-reveal]` gets `data-in` once its top passes 80% of the
 *  viewport, which starts its build-in animation (it stays on after that). */

/** Spring stiffness, per second. The written value trails a steady scroll by
 *  2 / PULL seconds and settles about a quarter second after it stops. */
const PULL = 18;

type Act = {
  el: HTMLElement;
  marks: HTMLElement[];
  steps: number;
  burstAt: number | null;
  /** Where the scroll position puts it. */
  goal: number;
  /** The value on show, and how fast it is moving (per second). */
  at: number;
  speed: number;
  written: string;
};

export default function HomeScrollActs() {
  useEffect(() => {
    const acts = Array.from(document.querySelectorAll<HTMLElement>("[data-nx-act]"), (el): Act => ({
      el,
      marks: Array.from(el.querySelectorAll<HTMLElement>("[data-nx-p]")),
      steps: Number(el.dataset.nxSteps ?? 0),
      burstAt: el.dataset.nxBurst ? Number(el.dataset.nxBurst) : null,
      goal: 0,
      at: 0,
      speed: 0,
      written: "",
    }));
    const reveals = Array.from(document.querySelectorAll<HTMLElement>("[data-nx-reveal]"));
    let pending: number | null = null;
    // False only for the first pass, which reads where the page loaded.
    let loaded = false;
    // The page scrolled or resized since the last frame.
    let moved = true;
    // When the last frame ran; 0 while nothing is moving.
    let last = 0;

    /** Where the page is now. Every read comes before the first write: a
     *  write between two reads makes the browser restyle for each read. */
    const measure = () => {
      const viewport = window.innerHeight;
      const rects = acts.map((act) => act.el.getBoundingClientRect());
      const due = reveals.filter(
        (el) => !el.hasAttribute("data-in") && el.getBoundingClientRect().top < viewport * 0.8,
      );
      acts.forEach((act, i) => {
        const span = rects[i].height - viewport;
        const p = span > 0 ? Math.min(1, Math.max(0, -rects[i].top / span)) : 0;
        act.goal = p;
        if (act.steps > 0) {
          const step = String(Math.min(act.steps - 1, Math.floor(p * act.steps)));
          if (act.el.dataset.step !== step) act.el.dataset.step = step;
        }
        if (act.burstAt !== null) {
          const on = p >= act.burstAt;
          if (on && !act.el.hasAttribute("data-burst")) act.el.setAttribute("data-burst", loaded ? "go" : "");
          else if (!on) act.el.removeAttribute("data-burst");
        }
      });
      for (const el of due) el.setAttribute("data-in", "");
    };

    const run = (now: number) => {
      pending = null;
      if (moved) {
        moved = false;
        measure();
      }
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60;
      let moving = false;
      for (const act of acts) {
        if (!loaded) {
          act.at = act.goal;
        } else if (act.at !== act.goal || act.speed !== 0) {
          // One exact step of a critically damped spring: it closes on the
          // goal without overshooting and without a jump in speed.
          const gap = act.at - act.goal;
          const decay = Math.exp(-PULL * dt);
          const push = (act.speed + PULL * gap) * dt;
          act.at = act.goal + (gap + push) * decay;
          act.speed = (act.speed - PULL * push) * decay;
          if (Math.abs(act.at - act.goal) < 0.00002 && Math.abs(act.speed) < 0.0005) {
            act.at = act.goal;
            act.speed = 0;
          } else {
            moving = true;
          }
        }
        const value = act.at.toFixed(5);
        if (value !== act.written) {
          act.written = value;
          for (const el of act.marks) el.style.setProperty("--p", value);
        }
      }
      loaded = true;
      last = moving ? now : 0;
      if (moving) pending = window.requestAnimationFrame(run);
    };
    const schedule = () => {
      moved = true;
      if (pending === null) pending = window.requestAnimationFrame(run);
    };

    run(performance.now());
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    return () => {
      if (pending !== null) window.cancelAnimationFrame(pending);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, []);

  return null;
}
