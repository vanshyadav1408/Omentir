/**
 * True for a POST to /login, /signup or /connect/linkedin that the proxy
 * answers with a redirect back to the page. The browser sends one by itself
 * when someone submits the form before the page's script has loaded.
 *
 * Server actions are left out. They POST to the page they run on, and Clerk
 * awaits one inside setActive. Redirecting it leaves login and signup waiting
 * on a session that never starts, so the form never returns the visitor to
 * `next` (an AppSumo buyer never got back to Attach license without a reload).
 * Next marks every server action request with a Next-Action header.
 */
export function isAuthPagePostToRedirect(method: string, pathname: string, headers: Headers) {
  if (method !== "POST" || headers.has("next-action")) return false;
  return pathname.startsWith("/login") || pathname.startsWith("/signup") || pathname === "/connect/linkedin";
}
