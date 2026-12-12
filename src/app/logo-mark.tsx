type LogoMarkProps = {
  className?: string;
};

/**
 * Bare logo glyph. Inherits color via `currentColor`, so it adapts to whatever
 * text color it sits on — dark in light mode, light in dark mode.
 * No circle/square/plate behind the mark — only the SVG.
 */
export function LogoGlyph({ className = "h-full w-full" }: LogoMarkProps) {
  // Four spokes drawn explicitly (no shared <use id>) so multiple LogoMarks
  // on one page never clash on duplicate SVG ids during SSR/hydration.
  const spoke = (rotation: number) => (
    <g key={rotation} transform={`rotate(${rotation})`}>
      <rect x="-7" y="-90" width="14" height="180" rx="2" />
    </g>
  );
  return (
    <svg
      viewBox="0 0 200 200"
      fill="currentColor"
      aria-hidden="true"
      overflow="visible"
      className={`block shrink-0 select-none ${className}`}
    >
      <g transform="translate(100 100) rotate(22.5)">
        {spoke(0)}
        {spoke(45)}
        {spoke(90)}
        {spoke(135)}
      </g>
      {/* Christmas hat on the top two spoke tips. Seasonal: delete this <g> after the holidays. */}
      <g transform="rotate(10 100 24) translate(100 26) scale(1.3) translate(-100 -26)">
        <path
          d="M 56 26 Q 74 -38 126 -46 Q 162 -50 174 -10 Q 152 -30 134 -20 Q 140 2 146 26 Z"
          fill="#d6312f"
        />
        <rect x="46" y="14" width="108" height="24" rx="12" fill="#f4f6fa" />
        <circle cx="174" cy="-8" r="13" fill="#f4f6fa" />
      </g>
    </svg>
  );
}

/** Product mark used in headers, sidebars, auth — bare SVG, no placeholder. */
export default function LogoMark({ className = "h-8 w-8" }: LogoMarkProps) {
  return <LogoGlyph className={className} />;
}
