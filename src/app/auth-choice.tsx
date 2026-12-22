"use client";

import Link from "next/link";
import type { useClerk } from "@clerk/nextjs";
import { FormEvent, useEffect, useState } from "react";
import { authPath, STATS_HOST } from "@/lib/auth-return";
import { AuthFormError, authErrorMessage, INVALID_CREDENTIALS } from "@/lib/clerk-errors";
import { AuthField, AuthHeading, AuthLoadingLabel, AUTH_TAGLINE, AuthSwitchLine, GoogleMark } from "./auth-ui";

/**
 * Clerk bot-protection host. Only mount after hydration so clerk-js does not
 * call into @clerk/ui while Next/Turbopack is still hydrating (that race logs
 * "Component renderer did not mount within 10s"). Must exist by the time
 * signUp.create / signIn.create run. Render it inside those forms.
 */
function ClerkCaptcha() {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => setMounted(true));
    return () => window.cancelAnimationFrame(frame);
  }, []);

  if (!mounted) return null;

  return (
    <div
      id="clerk-captcha"
      data-cl-theme="dark"
      data-cl-size="flexible"
      className="mx-auto w-full empty:hidden"
    />
  );
}

type ClerkFactor = {
  strategy?: string;
  emailAddressId?: string;
  email_address_id?: string;
  phoneNumberId?: string;
  phone_number_id?: string;
};

type ClerkSignInCodeStrategy = "email_code" | "phone_code" | "totp" | "backup_code";

type ClerkSignInResult = {
  status: string | null;
  createdSessionId: string | null;
  supportedFirstFactors?: ClerkFactor[] | null;
  supportedSecondFactors?: ClerkFactor[] | null;
};

type ClerkBrowser = {
  loaded?: boolean;
  handleRedirectCallback: ReturnType<typeof useClerk>["handleRedirectCallback"];
  client?: {
    signIn: {
      status?: string | null;
      authenticateWithRedirect: (params: {
        strategy: "oauth_google";
        redirectUrl: string;
        redirectUrlComplete: string;
      }) => Promise<void>;
      create: (
        params:
          | { strategy: "password"; identifier: string; password: string }
          | { strategy: "reset_password_email_code"; identifier: string },
      ) => Promise<ClerkSignInResult>;
      prepareFirstFactor: (params: {
        strategy: "email_code";
        emailAddressId: string;
      }) => Promise<ClerkSignInResult>;
      prepareSecondFactor: (
        params:
          | { strategy: "email_code"; emailAddressId: string }
          | { strategy: "phone_code"; phoneNumberId: string },
      ) => Promise<ClerkSignInResult>;
      attemptFirstFactor: (
        params:
          | { strategy: "email_code"; code: string }
          | { strategy: "reset_password_email_code"; code: string },
      ) => Promise<ClerkSignInResult>;
      resetPassword: (params: {
        password: string;
        signOutOfOtherSessions: boolean;
      }) => Promise<ClerkSignInResult>;
      attemptSecondFactor: (params: {
        strategy: ClerkSignInCodeStrategy;
        code: string;
      }) => Promise<ClerkSignInResult>;
    };
    signUp: {
      authenticateWithRedirect: (params: {
        strategy: "oauth_google";
        redirectUrl: string;
        redirectUrlComplete: string;
      }) => Promise<void>;
      create: (params: {
        firstName: string;
        lastName: string;
        emailAddress: string;
        password: string;
      }) => Promise<{
        status: string | null;
        createdSessionId: string | null;
        unverifiedFields: string[];
      }>;
      prepareEmailAddressVerification: (params: {
        strategy: "email_code";
      }) => Promise<unknown>;
      attemptEmailAddressVerification: (params: {
        code: string;
      }) => Promise<{
        status: string | null;
        createdSessionId: string | null;
      }>;
    };
  };
  status?: string;
  setActive?: (params: { session: string }) => Promise<void>;
};

type LoadedClerkBrowser = ClerkBrowser & {
  client: NonNullable<ClerkBrowser["client"]>;
  setActive: NonNullable<ClerkBrowser["setActive"]>;
};

declare global {
  interface Window {
    Clerk?: ClerkBrowser;
  }
}

type AuthChoiceProps = {
  primary: "login" | "signup";
  returnTo: string;
  next?: string;
};

const CLERK_LOAD_TIMEOUT_MS = 15_000;

/**
 * ClerkProvider injects window.Clerk from the async clerk-js script, then runs
 * clerk.load() with its own options. Wait for that load to finish. Never call
 * clerk.load() here: a second, option-less load while the provider's is in
 * flight re-initializes Clerk and can leave clerk.client unset. Each failure
 * throws its own message so a report says which step broke.
 */
export async function getLoadedClerk(
  timeoutMs = CLERK_LOAD_TIMEOUT_MS,
): Promise<LoadedClerkBrowser> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const clerk = window.Clerk;
    if (clerk?.status === "error") {
      throw new AuthFormError("Sign in failed to start. Refresh the page and try again.");
    }
    if (clerk?.loaded && clerk.client && clerk.setActive) {
      return clerk as LoadedClerkBrowser;
    }
    await new Promise((resolve) => window.setTimeout(resolve, 50));
  }
  throw new AuthFormError(
    window.Clerk
      ? "Sign in is taking too long to start. Check your connection and refresh the page."
      : "Sign in could not load. An ad blocker or network filter may be blocking it. Refresh the page or try another network.",
  );
}

const SESSION_ACTIVATE_TIMEOUT_MS = 15_000;

/**
 * Navigate only after Clerk has set the session. setActive's own redirectUrl
 * navigates just before the session is set, and an early fallback redirect
 * could land on a protected page with no session cookie and bounce back to
 * /login on slow connections.
 */
async function activateSession(
  clerk: LoadedClerkBrowser,
  session: string,
  redirectUrl: string,
) {
  let timer = 0;
  try {
    await Promise.race([
      clerk.setActive({ session }),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(
          () => reject(new AuthFormError("Sign in is taking too long. Check your connection and try again.")),
          SESSION_ACTIVATE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    window.clearTimeout(timer);
  }
  window.location.replace(redirectUrl);
}

function emailAddressIdFromFactor(factor: ClerkFactor | undefined) {
  return factor?.emailAddressId || factor?.email_address_id || "";
}

function phoneNumberIdFromFactor(factor: ClerkFactor | undefined) {
  return factor?.phoneNumberId || factor?.phone_number_id || "";
}

function isCompleteSignIn(
  result: ClerkSignInResult,
): result is ClerkSignInResult & { status: "complete"; createdSessionId: string } {
  return result.status === "complete" && Boolean(result.createdSessionId);
}

/**
 * Forgot-password reset. Returns the new session id, or null if Clerk did not
 * finish. A reset is how someone locks out whoever has their account, so it
 * must end every other session. Passing the password straight into
 * attemptFirstFactor (the old flow) left other browsers signed in.
 */
export async function resetPasswordEverywhere(
  signIn: Pick<LoadedClerkBrowser["client"]["signIn"], "attemptFirstFactor" | "resetPassword" | "status">,
  code: string,
  password: string,
) {
  // A rejected new password leaves the code verified. Do not spend it twice.
  if (signIn.status !== "needs_new_password") {
    const verified = await signIn.attemptFirstFactor({ strategy: "reset_password_email_code", code });
    if (verified.status !== "needs_new_password") return null;
  }

  const result = await signIn.resetPassword({ password, signOutOfOtherSessions: true });
  return isCompleteSignIn(result) ? result.createdSessionId : null;
}

type SignIn = LoadedClerkBrowser["client"]["signIn"];
type FormMode = "default" | "reset-request" | "reset-verify" | "signup-code" | "signin-first" | "signin-second";

export async function signInWithPassword(signIn: Pick<SignIn, "create">, email: string, password: string) {
  // The password is already attempted in create. Retrying it as a first factor
  // can count a second failed attempt or surface "invalid strategy".
  const result = await signIn.create({ strategy: "password", identifier: email.trim(), password });
  if (result.status === "needs_first_factor" && result.supportedFirstFactors?.some((f) => f.strategy === "password")) {
    throw new AuthFormError(INVALID_CREDENTIALS);
  }
  return result;
}

export async function prepareSignInCode(
  signIn: Pick<SignIn, "prepareFirstFactor" | "prepareSecondFactor">,
  result: ClerkSignInResult,
): Promise<ClerkSignInCodeStrategy> {
  if (result.status === "needs_first_factor") {
    const emailAddressId = emailAddressIdFromFactor(result.supportedFirstFactors?.find((f) => f.strategy === "email_code"));
    if (emailAddressId) {
      await signIn.prepareFirstFactor({ strategy: "email_code", emailAddressId });
      return "email_code";
    }
  }
  if (result.status === "needs_second_factor" || result.status === "needs_client_trust") {
    const factors = result.supportedSecondFactors ?? [];
    const emailAddressId = emailAddressIdFromFactor(factors.find((f) => f.strategy === "email_code"));
    if (emailAddressId) {
      await signIn.prepareSecondFactor({ strategy: "email_code", emailAddressId });
      return "email_code";
    }
    const phoneNumberId = phoneNumberIdFromFactor(factors.find((f) => f.strategy === "phone_code"));
    if (phoneNumberId) {
      await signIn.prepareSecondFactor({ strategy: "phone_code", phoneNumberId });
      return "phone_code";
    }
    if (factors.some((f) => f.strategy === "totp")) return "totp";
    if (factors.some((f) => f.strategy === "backup_code")) return "backup_code";
  }
  if (result.status === "needs_new_password") {
    throw new AuthFormError("Use Forgot password to set a new password before logging in.");
  }
  throw new AuthFormError("We couldn't verify your account. Try logging in with Google.");
}

const codeInstructions = {
  email_code: "Enter the code we sent to your email.",
  phone_code: "Enter the code we sent to your phone.",
  totp: "Enter the code from your authenticator app.",
  backup_code: "Enter one of your unused backup codes.",
};

export default function AuthChoice({ primary, returnTo, next }: AuthChoiceProps) {
  const [error, setError] = useState("");
  const [pending, setPending] = useState<"email" | "google" | "redirect" | null>(null);
  const [mode, setMode] = useState<FormMode>("default");
  const [strategy, setStrategy] = useState<ClerkSignInCodeStrategy>("email_code");
  const [email, setEmail] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const isSignup = primary === "signup";
  const disabled = pending !== null;

  useEffect(() => {
    // Going back from Google can restore the disabled buttons from memory.
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) setPending(null);
    };
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, []);

  function showStep(step: FormMode) {
    setError("");
    setShowPassword(false);
    setMode(step);
    setPending(null);
  }

  async function handleGoogle() {
    if (disabled) return;
    setError("");
    setPending("google");
    try {
      const { client } = await getLoadedClerk();
      const flow = isSignup ? client.signUp : client.signIn;
      await flow.authenticateWithRedirect({
        strategy: "oauth_google",
        redirectUrl: authPath("/sso-callback", next),
        redirectUrlComplete: returnTo,
      });
    } catch (err) {
      setError(authErrorMessage(err, "google"));
      setPending(null);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const data = new FormData(event.currentTarget);
    const identifier = String(data.get("email") || "").trim();
    const password = String(data.get("password") || "");
    const code = String(data.get("code") || "").trim();
    setError("");
    setPending("email");
    let step: Parameters<typeof authErrorMessage>[1] = "code";

    try {
      const clerk = await getLoadedClerk();
      const { signIn, signUp } = clerk.client;
      let result: ClerkSignInResult;

      if (mode === "reset-request") {
        step = "reset";
        await signIn.create({ strategy: "reset_password_email_code", identifier });
        showStep("reset-verify");
        return;
      }
      if (mode === "reset-verify") {
        step = "reset";
        const session = await resetPasswordEverywhere(signIn, code, password);
        if (!session) throw new AuthFormError("We couldn't reset your password. Try requesting a new code.");
        result = { status: "complete", createdSessionId: session };
      } else if (mode === "signup-code") {
        result = await signUp.attemptEmailAddressVerification({ code });
      } else if (mode === "signin-first") {
        result = await signIn.attemptFirstFactor({ strategy: "email_code", code });
      } else if (mode === "signin-second") {
        result = await signIn.attemptSecondFactor({ strategy, code });
      } else if (isSignup) {
        step = "signup";
        const signup = await signUp.create({
          firstName: String(data.get("firstName") || "").trim(),
          lastName: String(data.get("lastName") || "").trim(),
          emailAddress: identifier,
          password,
        });
        if (!isCompleteSignIn(signup) && signup.unverifiedFields.includes("email_address")) {
          step = "code";
          await signUp.prepareEmailAddressVerification({ strategy: "email_code" });
          showStep("signup-code");
          return;
        }
        result = signup;
      } else {
        step = "password";
        result = await signInWithPassword(signIn, identifier, password);
      }

      if (isCompleteSignIn(result)) {
        setPending("redirect");
        await activateSession(clerk, result.createdSessionId, returnTo);
        return;
      }
      if (isSignup) throw new AuthFormError("We couldn't finish creating your account. Please try again.");

      step = "code";
      const factor = await prepareSignInCode(signIn, result);
      setStrategy(factor);
      showStep(result.status === "needs_first_factor" ? "signin-first" : "signin-second");
    } catch (err) {
      setError(authErrorMessage(err, step));
      setPending(null);
    }
  }

  const initial = mode === "default";
  const resetting = mode === "reset-request" || mode === "reset-verify";
  const verifying = !initial && !resetting;
  const codeStrategy = mode === "signin-second" ? strategy : "email_code";
  const stats = returnTo.startsWith(`https://${STATS_HOST}/`) || returnTo.split("?")[0] === "/stats";
  const heading = resetting ? "Reset your password"
    : verifying ? codeStrategy === "email_code" ? "Check your email" : "Verify your identity"
    : isSignup ? "Create your account" : "Log in to Omentir";
  const subtitle = mode === "reset-request" ? "Enter the email on your account."
    : mode === "reset-verify" ? "Enter the code from your inbox and choose a new password."
    : verifying ? codeInstructions[codeStrategy]
    : stats ? "You'll return to Omentir Stats when you're done."
    : isSignup ? AUTH_TAGLINE : undefined;
  const submitLabel = mode === "reset-request" ? "Send reset code"
    : mode === "reset-verify" ? "Reset password"
    : verifying ? "Verify code"
    : isSignup ? "Create account" : "Log in";
  const loadingLabel = pending === "redirect" ? stats ? "Opening Stats" : "Finishing up"
    : mode === "reset-request" ? "Sending code"
    : mode === "reset-verify" ? "Resetting password"
    : verifying ? "Checking code"
    : isSignup ? "Creating account" : "Logging in";

  return (
    <div className="w-full">
      <AuthHeading title={heading} subtitle={subtitle} />

      <form
        key={mode}
        method="post"
        onSubmit={handleSubmit}
        onInput={() => { if (error) setError(""); }}
        className="ph-no-capture grid gap-4"
        data-private
      >
        {initial && isSignup ? (
          <div className="grid grid-cols-2 gap-3">
            <AuthField
              label="First name"
              name="firstName"
              type="text"
              autoComplete="given-name"
              placeholder="First name"
              required
              readOnly={disabled}
            />
            <AuthField
              label="Last name"
              name="lastName"
              type="text"
              autoComplete="family-name"
              placeholder="Last name"
              readOnly={disabled}
            />
          </div>
        ) : null}

        {initial || mode === "reset-request" ? (
          <AuthField
            label="Email"
            name="email"
            type="email"
            autoComplete={isSignup ? "email" : "username"}
            placeholder="Your email address"
            required
            readOnly={disabled}
            value={email}
            onChange={(event) => setEmail(event.currentTarget.value)}
          />
        ) : (
          <AuthField
            label={codeStrategy === "backup_code" ? "Backup code" : "Verification code"}
            name="code"
            type="text"
            inputMode={codeStrategy === "backup_code" ? "text" : "numeric"}
            autoComplete="one-time-code"
            placeholder="Enter code"
            required
            autoFocus
            readOnly={disabled}
          />
        )}

        {initial || mode === "reset-verify" ? (
          <div className="relative grid gap-1.5">
            <AuthField
              label={mode === "reset-verify" ? "New password" : "Password"}
              name="password"
              type={showPassword ? "text" : "password"}
              autoComplete={isSignup || resetting ? "new-password" : "current-password"}
              placeholder={isSignup || resetting ? "Min 8 characters" : "Your password"}
              minLength={isSignup || resetting ? 8 : undefined}
              required
              readOnly={disabled}
            />
            <button
              type="button"
              className="auth-link absolute right-0 -top-1 min-h-6"
              aria-label={showPassword ? "Hide password" : "Show password"}
              disabled={disabled}
              onClick={() => setShowPassword((shown) => !shown)}
            >
              {showPassword ? "Hide" : "Show"}
            </button>
            {initial && !isSignup ? (
              <button
                type="button"
                onClick={() => showStep("reset-request")}
                disabled={disabled}
                className="auth-link min-h-6 justify-self-end"
              >
                Forgot password?
              </button>
            ) : null}
          </div>
        ) : null}

        {error ? <p role="alert" className="auth-error">{error}</p> : null}
        {initial || mode === "reset-request" ? <ClerkCaptcha /> : null}

        <button type="submit" disabled={disabled} className={isSignup ? "auth-btn auth-btn-signup" : "auth-btn"}>
          {pending === "email" || pending === "redirect" ? <AuthLoadingLabel text={loadingLabel} /> : submitLabel}
        </button>
        {!initial ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => showStep("default")}
            className="auth-link justify-self-start text-[13px]"
          >
            {isSignup ? "Back to signup" : "Back to login"}
          </button>
        ) : null}
      </form>

      {initial ? (
        <>
          <div className="auth-or" role="separator">
            <span>or</span>
          </div>
          <button
            type="button"
            onClick={handleGoogle}
            disabled={disabled}
            className="auth-social gap-2.5"
          >
            {pending === "google" ? <AuthLoadingLabel text="Opening Google" /> : (
              <>
                <GoogleMark />
                Continue with Google
              </>
            )}
          </button>

          <AuthSwitchLine>
            {isSignup ? "Already have an account? " : "Don't have an account? "}
            <Link
              href={authPath(isSignup ? "/login" : "/signup", next)}
              className="auth-link auth-switch-link"
              aria-disabled={disabled}
              onClick={(event) => { if (disabled) event.preventDefault(); }}
            >
              {isSignup ? "Log in" : "Sign up"} <span aria-hidden="true">&rarr;</span>
            </Link>
          </AuthSwitchLine>
        </>
      ) : null}
    </div>
  );
}
