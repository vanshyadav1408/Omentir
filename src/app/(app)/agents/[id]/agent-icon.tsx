const paths = {
  setup: "M3 6h10m4 0h4M3 12h3m4 0h11M3 18h12m4 0h2M13 3v6M10 9v6m5 0v6",
  back: "M20 12H4m7-7-7 7 7 7",
  forward: "M4 12h16m-7-7 7 7-7 7",
  chevron: "m9 18 6-6-6-6",
  search: "M19 10.75a8.25 8.25 0 1 1-16.5 0 8.25 8.25 0 0 1 16.5 0Zm-2.4 5.85L22 22",
  connect: "M15 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M12.5 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM19 8v6m-3-3h6",
  message: "M21.5 2.5 14 21a.7.7 0 0 1-1.35-.05L10 14l-7-2.7A.7.7 0 0 1 3 10l18.5-7.5ZM10 14 21.5 2.5",
  replies: "M4 3h11a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H7l-5 4V5a2 2 0 0 1 2-2Zm17 5v13l-4-3h-7",
  clock: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 6v6l4 2",
};

export function AgentIcon({ name }: { name: keyof typeof paths }) {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}
