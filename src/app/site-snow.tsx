import type { CSSProperties } from "react";

// Seasonal: snowfall on every marketing page, with a gust of ice now and then.
// Delete this file, its CSS (.nx-snow in globals.css) and the <SiteSnow /> in
// marketing-shell.tsx after the holidays.

// Fixed pseudo-random values so server and client render the same flakes.
const rand = (seed: number) => {
  const x = Math.sin(seed * 9301 + 49297) * 233280;
  // Rounded so tiny float differences between JS engines never change the markup.
  return Math.round((x - Math.floor(x)) * 1000) / 1000;
};
const between = (seed: number, [min, max]: readonly [number, number]) =>
  Math.round((min + rand(seed) * (max - min)) * 10) / 10;

// Three depths of snow. Far flakes are small, dim and slow. Near ones are big,
// soft and fast, and the wind carries them further across the screen.
// `gust` and `flurry` are the wind's top speed, in vmax a second, in the strong
// gust and the light one.
const LAYERS = [
  { name: "far", count: 33, size: [1.8, 3], opacity: [0.3, 0.55], fall: [22, 32], sway: [3, 8], gust: 6.5, flurry: 3.5 },
  { name: "mid", count: 18, size: [3.5, 6], opacity: [0.55, 0.9], fall: [13, 19], sway: [8, 18], gust: 8, flurry: 3.5 },
  { name: "near", count: 9, size: [8, 14], opacity: [0.35, 0.6], fall: [7.5, 10.5], sway: [14, 30], gust: 10.5, flurry: 4.5 },
] as const;

// The wind (nx-snow-wind in globals.css) slides each depth one full tile,
// 100vmax, every 80 seconds. A gust covers 5.5 seconds' worth of its top speed
// and a flurry 3.75, so the calm drift is whatever is left of the tile.
const calmSpeed = (gust: number, flurry: number) =>
  Math.round(((100 - gust * 5.5 - flurry * 3.75) / 80) * 1000) / 1000;

const layers = LAYERS.map((layer, l) => ({
  name: layer.name,
  style: {
    "--calm": `${calmSpeed(layer.gust, layer.flurry)}vmax`,
    "--gust": `${layer.gust}vmax`,
    "--flurry": `${layer.flurry}vmax`,
  } as CSSProperties,
  flakes: Array.from({ length: layer.count }, (_, i) => {
    const seed = l * 1000 + i;
    const fall = between(seed + 301, layer.fall);
    return {
      left: `${between(seed + 1, [0, 100])}%`,
      opacity: Math.round(between(seed + 201, layer.opacity) * 100) / 100,
      "--s": `${between(seed + 101, layer.size)}px`,
      "--t": `${fall}s`,
      "--d": `${-between(seed + 401, [0, fall])}s`,
      "--sway": `${between(seed + 501, layer.sway)}px`,
    } as CSSProperties;
  }),
}));

// Ice needles that streak across only while a gust blows.
const streaks = Array.from({ length: 18 }, (_, i) => {
  const time = between(i + 5301, [0.7, 1.5]);
  return {
    top: `${between(i + 5001, [0, 100])}%`,
    opacity: between(i + 5201, [0.3, 0.8]),
    "--l": `${Math.round(between(i + 5101, [16, 64]))}px`,
    "--t": `${time}s`,
    "--d": `${-between(i + 5401, [0, time])}s`,
  } as CSSProperties;
});

export default function SiteSnow() {
  return (
    <div className="nx-snow" aria-hidden="true">
      {layers.map((layer) => (
        <div key={layer.name} className={`nx-snow-wind nx-snow-${layer.name}`} style={layer.style}>
          {layer.flakes.map((style, i) => (
            <i key={i} style={style} />
          ))}
        </div>
      ))}
      <div className="nx-snow-ice">
        {streaks.map((style, i) => (
          <i key={i} style={style} />
        ))}
      </div>
      <div className="nx-snow-frost" />
    </div>
  );
}
