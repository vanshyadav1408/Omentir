"use client";

import { useCallback, useEffect, useState } from "react";
import { useTurnstile } from "../use-turnstile";

export default function HumanCheckForm({ next }: { next: string }) {
  const { containerRef: turnstileRef, getToken: getTurnstileToken } = useTurnstile({
    visible: true,
  });
  const [failed, setFailed] = useState(false);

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
      if (passed) window.location.replace(next);
      else setFailed(true);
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
      <h1 className="text-[2.5rem] font-medium leading-tight text-[var(--site-text)]">omentir.com</h1>
      <h2 className="mt-2 text-2xl leading-snug text-[var(--site-text)]">
        {failed ? "We could not confirm this browser." : "Verifying you are human. This may take a few seconds."}
      </h2>
      <div ref={turnstileRef} className="mt-8 min-h-[65px]" />
      {failed ? (
        <button
          type="button"
          onClick={() => {
            setFailed(false);
            void passCheck().then(finish);
          }}
          className="site-btn site-btn-primary mt-6"
        >
          Try again
        </button>
      ) : null}
      <p className="mt-8 text-base text-[var(--site-text-2)]">
        omentir.com needs to review the security of your connection before proceeding.
      </p>
    </div>
  );
}
