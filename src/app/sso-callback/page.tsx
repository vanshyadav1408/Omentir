"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { authPath, authReturnUrl } from "@/lib/auth-return";
import { authErrorMessage } from "@/lib/clerk-errors";
import { AuthHeading, AuthLoadingLabel } from "../auth-ui";
import { getLoadedClerk } from "../auth-choice";

/**
 * OAuth return URL. Handle the redirect with the Clerk JS API only, no
 * prebuilt UI host, so Turbopack / slow networks never hit the
 * "[Clerk UI] Component renderer did not mount within 10s" path that
 * AuthenticateWithRedirectCallback can still touch when captcha/tasks load.
 */
export default function SsoCallbackPage() {
  const next = useSearchParams().get("next");
  const started = useRef(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (error) return;
    const timer = window.setTimeout(() => {
      setError("Sign-in is taking too long. Check your connection and try again.");
    }, 20_000);
    let canceled = false;
    // Use the browser SDK directly. The React wrapper swallows callback
    // rejections, leaving a canceled Google sign-in on the loading screen.
    void getLoadedClerk().then(async (clerk) => {
      if (canceled || started.current) return;
      started.current = true;
      const returnTo = authReturnUrl(next, "");
      await clerk.handleRedirectCallback({
        signInUrl: authPath("/login", next),
        signUpUrl: authPath("/signup", next),
        signInFallbackRedirectUrl: "/overview",
        signUpFallbackRedirectUrl: "/onboarding",
        ...(returnTo && { signInForceRedirectUrl: returnTo, signUpForceRedirectUrl: returnTo }),
      });
    }).catch((err: unknown) => {
      if (!canceled) setError(authErrorMessage(err, "google"));
    });
    return () => {
      canceled = true;
      window.clearTimeout(timer);
    };
  }, [error, next]);

  return (
    <div className="w-full">
      {error ? (
        <>
          <AuthHeading title="Could not complete sign-in" subtitle={error} />
          <Link href={authPath("/login", next)} className="auth-btn">
            Back to login
          </Link>
        </>
      ) : (
        <AuthLoadingLabel text="Finishing Google sign-in" />
      )}
    </div>
  );
}
