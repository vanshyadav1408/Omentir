import { safeReturnPath } from "./safe-return-path";

export const STATS_HOST = "stats.omentir.com";
const statsKeys = ["view", "period", "interval", "offset", "filters"];

function statsSearch(get: (key: string) => string | null | undefined) {
  const query = new URLSearchParams();
  for (const key of statsKeys) {
    const value = get(key);
    if (value) query.set(key, value);
  }
  return query.size ? `?${query}` : "";
}

// "stats" is a fixed destination. Never accept a host or an absolute URL from next.
export function authReturnUrl(next: string | null | undefined, fallback: string) {
  if (next === "stats" || next?.startsWith("stats?")) {
    const query = new URLSearchParams(next.slice("stats".length));
    return `https://${STATS_HOST}/${statsSearch((key) => query.get(key))}`;
  }
  return safeReturnPath(next, fallback);
}

export function authPath(path: "/login" | "/signup" | "/sso-callback", next?: string | null) {
  return next && authReturnUrl(next, "") ? `${path}?next=${encodeURIComponent(next)}` : path;
}

export function statsLoginUrl(hosted: boolean, params: Record<string, string | string[] | undefined>) {
  const search = statsSearch((key) => {
    const value = params[key];
    return Array.isArray(value) ? value[0] : value;
  });
  const next = (hosted ? "stats" : "/stats") + search;
  return (hosted ? "https://omentir.com" : "") + authPath("/login", next);
}
