import { authOrSignedOut } from "@/lib/server/clerk-session";
import { redirect } from "next/navigation";
import AuthChoice from "../auth-choice";
import AuthShell, { AuthLegalFooter } from "../auth-shell";
import { createPageMetadata } from "../seo";
import { isLocalMode, isLocalPasswordRequired } from "@/lib/runtime-mode";
import { safeReturnPath } from "@/lib/safe-return-path";
import { authReturnUrl } from "@/lib/auth-return";
import LocalLoginForm from "../local-login-form";

export const metadata = createPageMetadata({
  title: "Login - Omentir",
  description: "Log in to your Omentir account.",
  path: "/login",
  noIndex: true,
});

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const [{ userId }, params] = await Promise.all([authOrSignedOut(), searchParams]);
  // `next` carries flows that need sign-in first (e.g. OAuth consent for an AI
  // app) back to where they started, in both hosted and local mode.
  const next = Array.isArray(params.next) ? params.next[0] : params.next;
  const returnTo = isLocalMode() ? safeReturnPath(next) : authReturnUrl(next, "/overview");
  if (userId) redirect(returnTo);
  if (isLocalMode()) {
    // Self-hosted: no marketing site to link to, so the plain shell.
    return (
      <AuthShell footer={<AuthLegalFooter />}>
        <LocalLoginForm
          returnTo={returnTo}
          passwordRequired={isLocalPasswordRequired()}
        />
      </AuthShell>
    );
  }
  return (
    <AuthShell marketing footer={<AuthLegalFooter />}>
      <AuthChoice primary="login" returnTo={returnTo} next={next} />
    </AuthShell>
  );
}
