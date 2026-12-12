"use client";

import { useCallback, useEffect, useState, useTransition, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { unwrapAction, type ActionFailure } from "@/lib/action-result";
import { userFacingError, useToast } from "@/app/toast";
import { useBodyScrollLock } from "@/app/use-body-scroll-lock";
import { clearSidebarResourceCache } from "@/app/use-sidebar-resource";
import { clearStoredResources } from "@/app/sidebar-resource-store";
import { TextField } from "@/app/ui/text-field";

const ACCOUNT_CONFIRM_WORD = "DELETE";

type Dialog = "data" | "account" | null;

function ConfirmDialog({
  id,
  title,
  children,
  confirmLabel,
  requiredText,
  pending,
  error,
  onClose,
  onConfirm,
}: {
  id: string;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  requiredText?: string;
  pending: boolean;
  error: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const [typed, setTyped] = useState("");
  const confirmed = !requiredText || typed.trim() === requiredText;

  return createPortal(
    <div
      className="app-compact m3-dialog-scrim m3-dialog-scrim--compact-mobile z-[220]"
      role="presentation"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        className="m3-dialog-surface m3-dialog-surface--compact-mobile"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id={id} className="m3-dialog-title">
          {title}
        </h2>
        <div className="m3-dialog-body space-y-2">{children}</div>
        {requiredText ? (
          <div className="mt-4">
            <TextField
              label={`Type ${requiredText} to confirm`}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              autoComplete="off"
            />
          </div>
        ) : null}
        {error ? (
          <p className="mt-3 text-sm text-[var(--md-sys-color-error)]" role="alert">
            {error}
          </p>
        ) : null}
        <div className="m3-dialog-actions">
          <button
            type="button"
            onClick={onClose}
            disabled={pending}
            className="m3-dialog-btn m3-dialog-btn--text"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={pending || !confirmed}
            aria-busy={pending}
            className="m3-dialog-btn m3-dialog-btn--destructive"
          >
            {pending ? <span className="m3-dialog-btn__spinner" aria-hidden /> : null}
            {pending ? "Deleting..." : confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function DeleteCard({
  title,
  description,
  buttonLabel,
  disabled,
  onClick,
}: {
  title: string;
  description: ReactNode;
  buttonLabel: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <div className="m3-card m3-card-outlined flex flex-col gap-4 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <p className="text-sm font-semibold text-[var(--md-sys-color-on-surface)]">{title}</p>
        <div className="mt-1 text-[13px] leading-5 text-[var(--md-sys-color-on-surface-variant)]">
          {description}
        </div>
      </div>
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        className="inline-flex h-10 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-full border border-[var(--md-sys-color-error)] bg-transparent px-4 text-sm font-semibold text-[var(--md-sys-color-error)] transition hover:bg-[var(--md-sys-color-error-container)] hover:text-[var(--md-sys-color-on-error-container)] disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-[var(--md-sys-color-error)]"
      >
        {buttonLabel}
      </button>
    </div>
  );
}

export default function DataControlsPanel({
  deleteLinkedInDataAction,
  deleteAccountAction,
  onLinkedInDataDeleted,
  showAccountDeletion,
  subscriptionStillRenews,
  hasAppSumoLicense,
}: {
  deleteLinkedInDataAction: () => Promise<void | ActionFailure>;
  deleteAccountAction: () => Promise<void | ActionFailure>;
  onLinkedInDataDeleted: () => void;
  // Self-hosted Omentir has no login to delete.
  showAccountDeletion: boolean;
  subscriptionStillRenews: boolean;
  hasAppSumoLicense: boolean;
}) {
  const [dialog, setDialog] = useState<Dialog>(null);
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();
  const { showSuccess } = useToast();
  useBodyScrollLock(dialog !== null);

  const close = useCallback(() => {
    if (pending) return;
    setDialog(null);
    setError("");
  }, [pending]);

  useEffect(() => {
    if (!dialog) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [dialog, close]);

  const open = (next: Exclude<Dialog, null>) => {
    setError("");
    setDialog(next);
  };

  const deleteLinkedInData = () => {
    setError("");
    startTransition(async () => {
      try {
        unwrapAction(await deleteLinkedInDataAction());
        clearSidebarResourceCache();
        onLinkedInDataDeleted();
        setDialog(null);
        showSuccess("Your LinkedIn data is deleted.");
      } catch (err) {
        setError(userFacingError(err, "Could not delete your LinkedIn data. Try again."));
      }
    });
  };

  const deleteAccount = () => {
    setError("");
    startTransition(async () => {
      try {
        unwrapAction(await deleteAccountAction());
        await clearStoredResources();
        // The login is gone. /logout clears the session cookies and goes home.
        window.location.assign("/logout");
      } catch (err) {
        setError(userFacingError(err, "Could not delete your account. Try again."));
      }
    });
  };

  return (
    <>
      <p className="mb-6 rounded-lg bg-[var(--md-sys-color-surface-container)] p-4 text-[13px] leading-5 text-[var(--md-sys-color-on-surface-variant)]">
        When your plan ends, your LinkedIn account stays connected for 7 days in case you
        come back. After that, Omentir disconnects it and deletes the saved LinkedIn
        session. Omentir does not delete your leads, campaigns or messages on its own. They
        stay until you delete a workspace or your account.
      </p>

      <div className="space-y-3">
        <DeleteCard
          title="Delete my data"
          description="Disconnects your LinkedIn accounts and deletes what Omentir stored about them. Your Omentir account, workspaces, leads and messages stay."
          buttonLabel="Delete my data"
          onClick={() => open("data")}
        />
        {showAccountDeletion ? (
          <DeleteCard
            title="Delete my Omentir account"
            description={
              subscriptionStillRenews
                ? "You still have an active Whop subscription. Cancel it in the Subscription tab. Once the paid period ends, you can delete your account here."
                : "Deletes your login and every workspace you own, with all their agents, leads, campaigns and messages."
            }
            buttonLabel="Delete my Omentir account"
            disabled={subscriptionStillRenews}
            onClick={() => open("account")}
          />
        ) : null}
      </div>

      {dialog === "data" && typeof document !== "undefined" ? (
        <ConfirmDialog
          id="delete-linkedin-data-title"
          title="Delete your LinkedIn data?"
          confirmLabel="Delete my data"
          pending={pending}
          error={error}
          onClose={close}
          onConfirm={deleteLinkedInData}
        >
          <p>
            Omentir disconnects every LinkedIn account on this login and deletes the name,
            photo and ID it stored for each, plus the saved LinkedIn session.
          </p>
          <p>
            Agents and campaigns that send from these accounts stop until you connect
            LinkedIn again. Your Omentir account, workspaces, leads and messages stay.
          </p>
          <p>You can&apos;t undo this.</p>
        </ConfirmDialog>
      ) : null}

      {dialog === "account" && typeof document !== "undefined" ? (
        <ConfirmDialog
          id="delete-account-title"
          title="Delete your Omentir account?"
          confirmLabel="Delete my account"
          requiredText={ACCOUNT_CONFIRM_WORD}
          pending={pending}
          error={error}
          onClose={close}
          onConfirm={deleteAccount}
        >
          <p>
            This deletes your login and every workspace you own: agents, leads, campaigns,
            messages and connected LinkedIn accounts. You will be signed out.
          </p>
          {hasAppSumoLicense ? (
            <p>Your AppSumo license belongs to this account, so you lose it too.</p>
          ) : null}
          <p>
            This does not remove your product analytics history. Email hi@omentir.com and we
            will delete it.
          </p>
          <p>You can&apos;t undo this.</p>
        </ConfirmDialog>
      ) : null}
    </>
  );
}
