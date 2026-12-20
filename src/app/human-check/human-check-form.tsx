"use client";

import { useCallback, useEffect, useState } from "react";
import { AuthHeading, AuthLoadingLabel } from "../auth-ui";
import { useTurnstile } from "../use-turnstile";

const FAILED = "We could not confirm this browser. Try again.";

export default function HumanCheckForm({ next }: { next: string }) {
  const { containerRef: turnstileRef, getToken: getTurnstileToken } = useTurnstile();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);

  /** Resolves true once the server has set the pass cookie. */
  const passCheck = useCallback(async () => {
    try {
      const token = await getTurnstileToken();
      const response = await fetch("/api/human-check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      return response.ok;
    } catch {
      return false;
    }
  }, [getTurnstileToken]);

  const finish = useCallback(
    (passed: boolean) => {
      if (passed) {
        window.location.replace(next);
        return;
      }
      setError(FAILED);
      setBusy(false);
    },
    [next],
  );

  useEffect(() => {
    let cancelled = false;
    passCheck().then((passed) => {
      if (!cancelled) finish(passed);
    });
    return () => {
      cancelled = true;
    };
  }, [passCheck, finish]);

  return (
    <div>
      <AuthHeading
        title="Checking your browser"
        subtitle="This takes a few seconds and only happens once."
      />
      <div ref={turnstileRef} className="empty:hidden" />
      {busy ? (
        <p className="auth-muted mt-4 text-[15px]">
          <AuthLoadingLabel text="Checking" />
        </p>
      ) : null}
      {error ? (
        <div className="mt-4">
          <p className="text-[15px] text-[var(--site-text)]" role="alert">
            {error}
          </p>
          <button
            type="button"
            onClick={() => {
              setError("");
              setBusy(true);
              void passCheck().then(finish);
            }}
            className="site-btn site-btn-primary mt-4 w-full"
          >
            Try again
          </button>
        </div>
      ) : null}
    </div>
  );
}
