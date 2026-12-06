"use client";

import { useEffect, useRef, useState } from "react";

/** The line that winds through the homepage problem scenes, drawn as you
 *  scroll (stroke-dashoffset in globals.css). It leaves the right edge of
 *  the first scene's card (`[data-reel-start]` on the strip) and ends behind
 *  the phone in the last one. The path is authored in a 100 x 400 box (x
 *  across the reel, y down its four scenes) and rescaled to the SVG's real
 *  pixel size: a stretched viewBox makes browsers place the dash wrongly. */
const REST = "S 20 110, 14 160 S 92 190, 88 250 S 10 290, 16 340 S 30 350, 50 342";

type Box = { w: number; h: number; x: number; y: number };

function measure(svg: SVGSVGElement): Box | null {
  const box = svg.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return null;
  const card = svg.parentElement?.querySelector("[data-reel-start]")?.getBoundingClientRect();
  // Start a few pixels inside the card's right edge, so the line comes out
  // from under it, level with its middle.
  const x = card ? card.right - 6 - box.left : box.width * 0.8;
  const y = card ? card.top + card.height / 2 - box.top : box.height * 0.125;
  return { w: box.width, h: box.height, x: (x / box.width) * 100, y: (y / box.height) * 400 };
}

export default function HomeReelLine() {
  const ref = useRef<SVGSVGElement>(null);
  const [box, setBox] = useState<Box>({ w: 100, h: 400, x: 80, y: 50 });

  useEffect(() => {
    const svg = ref.current;
    if (!svg) return;
    const update = () => {
      const next = measure(svg);
      if (next) setBox(next);
    };
    const observer = new ResizeObserver(update);
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);

  const { w, h, x, y } = box;
  // Out to the right, then down the right side into the second scene.
  const path = `M ${x} ${y} C ${x + 12} ${y}, 96 ${y + 12}, 94 ${y + 30} ${REST}`;
  const d = path.replace(
    /(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g,
    (_, px: string, py: string) => `${((Number(px) * w) / 100).toFixed(1)} ${((Number(py) * h) / 400).toFixed(1)}`,
  );

  return (
    <svg ref={ref} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
      <path data-nx-p="" pathLength={1} d={d} />
    </svg>
  );
}
