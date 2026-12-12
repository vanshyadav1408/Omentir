import type { CSSProperties } from "react";

// Seasonal: light snowfall on every marketing page. Delete this file, its CSS
// (.nx-snow in globals.css) and the <SiteSnow /> in marketing-shell.tsx after the holidays.

// Fixed pseudo-random values so server and client render the same flakes.
const FLAKE_COUNT = 60;
const rand = (seed: number) => {
  const x = Math.sin(seed * 9301 + 49297) * 233280;
  // Rounded so tiny float differences between JS engines never change the markup.
  return Math.round((x - Math.floor(x)) * 1000) / 1000;
};

const flakes = Array.from({ length: FLAKE_COUNT }, (_, i) => ({
  x: Math.round(rand(i + 1) * 1000) / 10,
  size: Math.round((2 + rand(i + 101) * 3) * 10) / 10,
  opacity: Math.round((0.25 + rand(i + 201) * 0.45) * 100) / 100,
  duration: Math.round(14 + rand(i + 301) * 14),
  delay: -Math.round(rand(i + 401) * 28),
  drift: Math.round((rand(i + 501) - 0.5) * 80),
}));

export default function SiteSnow() {
  return (
    <div className="nx-snow" aria-hidden="true">
      {flakes.map((f, i) => (
        <i
          key={i}
          style={
            {
              left: `${f.x}%`,
              width: `${f.size}px`,
              height: `${f.size}px`,
              opacity: f.opacity,
              animationDuration: `${f.duration}s`,
              animationDelay: `${f.delay}s`,
              "--drift": `${f.drift}px`,
            } as CSSProperties
          }
        />
      ))}
    </div>
  );
}
