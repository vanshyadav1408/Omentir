"use client";

import { useState, useTransition, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import { unwrapAction, type ActionFailure } from "@/lib/action-result";
import { isNextNavigationError, useToast, userFacingError } from "@/app/toast";
import { TextField } from "@/app/ui/text-field";
import { clearSidebarResourceCache } from "@/app/use-sidebar-resource";

export type TeamPanelData = {
  role: "owner" | "member";
  ownerEmail?: string;
  members: Array<{ userId: string; email: string; createdAt: string }>;
  invites: Array<{ id: string; email: string; expiresAt: string }>;
  // Only on an AppSumo license. Monthly plans have no cap.
  seats?: { used: number; limit: number };
  teammatesNeedOwnPlan: boolean;
  currentUserId: string;
};

type InviteResult = { email: string; link: string; emailed: boolean };

export type TeamPanelActions = {
  invite: (email: string) => Promise<InviteResult | ActionFailure>;
  revokeInvite: (inviteId: string) => Promise<void | ActionFailure>;
  remove: (memberUserId: string) => Promise<void | ActionFailure>;
  leave: () => Promise<void | ActionFailure>;
};

function shortDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function inviteLink(inviteId: string) {
  return `${window.location.origin}/invite/${inviteId}`;
}

function Row({
  title,
  detail,
  children,
}: {
  title: string;
  detail: string;
  children?: React.ReactNode;
}) {
  return (
    <li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <p className="truncate text-sm font-medium text-[var(--md-sys-color-on-surface)]">{title}</p>
        <p className="mt-0.5 text-[13px] text-[var(--md-sys-color-on-surface-variant)]">{detail}</p>
      </div>
      {children ? <div className="flex shrink-0 items-center gap-2">{children}</div> : null}
    </li>
  );
}

export default function TeamPanel({
  team,
  actions,
}: {
  team: TeamPanelData;
  actions: TeamPanelActions;
}) {
  const router = useRouter();
  const { showError, showSuccess } = useToast();
  const [email, setEmail] = useState("");
  const [lastInvite, setLastInvite] = useState<InviteResult | null>(null);
  const [confirming, setConfirming] = useState("");
  const [pending, startTransition] = useTransition();
  const owner = team.role === "owner";
  const full = team.seats ? team.seats.used >= team.seats.limit : false;

  function run(task: () => Promise<void>, failure: string) {
    startTransition(async () => {
      try {
        await task();
        router.refresh();
      } catch (error) {
        if (isNextNavigationError(error)) {
          clearSidebarResourceCache();
          return;
        }
        showError(userFacingError(error, failure));
      }
    });
  }

  function sendInvite() {
    const address = email.trim();
    if (!address || pending) return;
    run(async () => {
      const result = unwrapAction(await actions.invite(address));
      setLastInvite(result);
      setEmail("");
      if (result.emailed) showSuccess(`Invite sent to ${result.email}.`);
    }, "Could not send the invite.");
  }

  async function copy(link: string) {
    try {
      await navigator.clipboard.writeText(link);
      showSuccess("Invite link copied.");
    } catch {
      showError("Could not copy. Select the link and copy it yourself.");
    }
  }

  // The panel sits inside the Workspace form: Enter must not save the form.
  function onEmailKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter") return;
    event.preventDefault();
    sendInvite();
  }

  return (
    <div className="flex flex-col gap-6">
      {owner ? (
        <div className="m3-card m3-card-outlined flex flex-col gap-3 p-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="min-w-0 flex-1">
              <TextField
                label="Email"
                // Not type="email": an invalid address here would block
                // Save on the Workspace form this panel sits in.
                type="text"
                inputMode="email"
                autoComplete="off"
                placeholder="teammate@company.com"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                onKeyDown={onEmailKeyDown}
                disabled={full}
              />
            </div>
            <button
              type="button"
              onClick={sendInvite}
              disabled={pending || full || !email.trim()}
              className="m3-btn m3-btn-filled h-9 shrink-0 px-3 text-xs disabled:cursor-not-allowed disabled:opacity-60"
            >
              {pending ? "Sending..." : "Send invite"}
            </button>
          </div>
          <p className="text-[13px] leading-5 text-[var(--md-sys-color-on-surface-variant)]">
            {team.seats
              ? `${team.seats.used} of ${team.seats.limit} team seats used across your workspaces, including you. `
              : team.teammatesNeedOwnPlan
                ? "Each teammate needs their own Omentir plan to work here. "
                : ""}
            Teammates can use the LinkedIn accounts connected to your workspaces and read their
            messages. They can&apos;t see billing, connect AI assistants, or delete the workspace.
          </p>
          {lastInvite ? (
            <div className="rounded-md bg-[var(--md-sys-color-surface-container)] p-3 text-[13px] leading-5">
              <p className="text-[var(--md-sys-color-on-surface)]">
                {lastInvite.emailed
                  ? `We emailed the invite to ${lastInvite.email}. You can also send them this link:`
                  : `The email to ${lastInvite.email} did not go out. Send them this link yourself:`}
              </p>
              <div className="mt-2 flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate text-[12px] text-[var(--md-sys-color-on-surface-variant)]">
                  {lastInvite.link}
                </code>
                <button
                  type="button"
                  onClick={() => copy(lastInvite.link)}
                  className="m3-btn m3-btn-outlined h-8 shrink-0 px-2.5 text-xs"
                >
                  Copy link
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <p className="text-[13px] leading-5 text-[var(--md-sys-color-on-surface-variant)]">
          You were invited to this workspace. Its owner decides who is in it.
        </p>
      )}

      <ul className="divide-y divide-[var(--md-sys-color-outline-variant)]">
        <Row
          title={owner ? "You" : team.ownerEmail || "Workspace owner"}
          detail="Owner"
        />
        {team.members.map((member) => {
          const self = member.userId === team.currentUserId;
          return (
            <Row
              key={member.userId}
              title={self ? `${member.email} (you)` : member.email}
              detail={`Joined ${shortDate(member.createdAt)}`}
            >
              {owner ? (
                confirming === member.userId ? (
                  <>
                    <button
                      type="button"
                      onClick={() => setConfirming("")}
                      className="m3-btn m3-btn-outlined h-8 px-2.5 text-xs"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() =>
                        run(async () => {
                          unwrapAction(await actions.remove(member.userId));
                          setConfirming("");
                        }, "Could not remove this teammate.")
                      }
                      className="m3-btn m3-btn-filled h-8 px-2.5 text-xs disabled:opacity-60"
                    >
                      Remove
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirming(member.userId)}
                    className="m3-btn m3-btn-outlined h-8 px-2.5 text-xs"
                  >
                    Remove
                  </button>
                )
              ) : self ? (
                <button
                  type="button"
                  disabled={pending}
                  onClick={() =>
                    run(async () => {
                      unwrapAction(await actions.leave());
                    }, "Could not leave this workspace.")
                  }
                  className="m3-btn m3-btn-outlined h-8 px-2.5 text-xs disabled:opacity-60"
                >
                  Leave workspace
                </button>
              ) : null}
            </Row>
          );
        })}
        {owner
          ? team.invites.map((invite) => (
              <Row
                key={invite.id}
                title={invite.email}
                detail={`Invited, link works until ${shortDate(invite.expiresAt)}`}
              >
                <button
                  type="button"
                  onClick={() => copy(inviteLink(invite.id))}
                  className="m3-btn m3-btn-outlined h-8 px-2.5 text-xs"
                >
                  Copy link
                </button>
                <button
                  type="button"
                  disabled={pending}
                  onClick={() =>
                    run(async () => {
                      unwrapAction(await actions.revokeInvite(invite.id));
                    }, "Could not cancel this invite.")
                  }
                  className="m3-btn m3-btn-outlined h-8 px-2.5 text-xs disabled:opacity-60"
                >
                  Cancel invite
                </button>
              </Row>
            ))
          : null}
      </ul>
    </div>
  );
}
