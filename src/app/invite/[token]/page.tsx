import Link from "next/link";
import { acceptWorkspaceInviteAction } from "@/app/actions";
import AuthShell, { AuthLegalFooter } from "@/app/auth-shell";
import { AuthHeading, AuthSwitchLine } from "@/app/auth-ui";
import { createPageMetadata } from "@/app/seo";
import { currentUser } from "@/lib/server/auth";
import { authOrSignedOut } from "@/lib/server/clerk-session";
import { findWorkspace, getWorkspace, ownerWorkspaceForBilling } from "@/lib/server/data";
import { hasActiveSubscription } from "@/lib/server/subscription";
import { findWorkspaceInvite } from "@/lib/server/workspace-team";
import { workspaceDisplayName } from "@/lib/workspace-ownership";
import { inviteIsOpen, normalizeTeamEmail, teammatesNeedOwnPlan } from "@/lib/workspace-team";

export const metadata = createPageMetadata({
  title: "Workspace invite - Omentir",
  description: "Join a workspace you were invited to on Omentir.",
  path: "/invite",
  noIndex: true,
});

export const dynamic = "force-dynamic";

const ERRORS: Record<string, string> = {
  invalid: "This invite no longer works. Ask the person who sent it for a new one.",
  expired: "This invite has expired. Ask the person who sent it for a new one.",
  wrong_email: "You are signed in with a different address than the one invited.",
  owner: "You own this workspace, so there is nothing to join.",
};

function first(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function Problem({ title, message }: { title: string; message: string }) {
  return (
    <AuthShell marketing footer={<AuthLegalFooter />}>
      <AuthHeading title={title} subtitle={message} />
      <AuthSwitchLine>
        <Link href="/overview" className="auth-link auth-switch-link">
          Go to Omentir
        </Link>
      </AuthSwitchLine>
    </AuthShell>
  );
}

export default async function WorkspaceInvitePage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ error?: string | string[] }>;
}) {
  const [{ token }, query] = await Promise.all([params, searchParams]);
  const error = ERRORS[first(query.error) || ""];
  const invite = await findWorkspaceInvite(token);
  const workspace = invite ? await findWorkspace(invite.workspaceId) : null;
  if (!invite || !workspace || invite.status === "revoked") {
    return <Problem title="Invite not found" message={ERRORS.invalid} />;
  }

  const name = workspaceDisplayName(workspace);
  const { userId } = await authOrSignedOut();
  const returnTo = encodeURIComponent(`/invite/${token}`);
  const accepted = invite.status === "accepted";
  if (accepted && invite.acceptedByUserId !== userId) {
    return <Problem title="Invite already used" message={ERRORS.invalid} />;
  }
  if (!accepted && !inviteIsOpen(invite)) {
    return <Problem title="Invite expired" message={ERRORS.expired} />;
  }

  const owner = await ownerWorkspaceForBilling(workspace);
  const needsOwnPlan = teammatesNeedOwnPlan(owner.billing);

  if (!userId) {
    return (
      <AuthShell marketing footer={<AuthLegalFooter />}>
        <AuthHeading
          title={`Join ${name} on Omentir`}
          subtitle={`This invite is for ${invite.email}. Create an Omentir account with that address, or log in if you already have one.`}
        />
        {error ? <p className="auth-error mb-4">{error}</p> : null}
        <div className="grid gap-3">
          <Link href={`/signup?next=${returnTo}`} className="auth-btn auth-btn-signup">
            Create account
          </Link>
          <Link href={`/login?next=${returnTo}`} className="auth-btn">
            Log in
          </Link>
        </div>
      </AuthShell>
    );
  }

  if ((workspace.ownerId || workspace.id) === userId) {
    return <Problem title={`You own ${name}`} message={ERRORS.owner} />;
  }

  const user = await currentUser();
  const addresses = (user?.emailAddresses ?? []).map((item) => normalizeTeamEmail(item.emailAddress));
  const signedInAs = user?.primaryEmailAddress?.emailAddress || addresses[0] || "another address";
  if (!accepted && !addresses.includes(invite.email)) {
    return (
      <AuthShell marketing footer={<AuthLegalFooter />}>
        <AuthHeading
          title="Wrong account"
          subtitle={`This invite is for ${invite.email}, but you are signed in as ${signedInAs}. Log out, then open the invite link again and sign in as ${invite.email}.`}
        />
        {/* A route handler that signs out: <Link> could prefetch it. */}
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
        <a href="/logout" className="auth-btn">
          Log out
        </a>
      </AuthShell>
    );
  }

  const ownPlanMissing = needsOwnPlan && !hasActiveSubscription(await getWorkspace(userId));
  return (
    <AuthShell marketing footer={<AuthLegalFooter />}>
      <AuthHeading
        title={accepted ? `You are in ${name}` : `Join ${name}`}
        subtitle={
          accepted
            ? "Open the workspace to see its agents, leads and messages."
            : `You'll join as ${invite.email}. You can see and work on its agents, leads and LinkedIn messages. Billing and settings for the whole workspace stay with its owner.`
        }
      />
      {error ? <p className="auth-error mb-4">{error}</p> : null}
      {ownPlanMissing ? (
        <p className="auth-muted mb-4 text-[13px] leading-snug">
          You need your own Omentir plan to work in this workspace. After you join, you can pick
          one.
        </p>
      ) : null}
      <form action={acceptWorkspaceInviteAction}>
        <input type="hidden" name="token" value={token} />
        <button type="submit" className="auth-btn auth-btn-signup">
          {accepted ? "Open workspace" : "Join workspace"}
        </button>
      </form>
    </AuthShell>
  );
}
