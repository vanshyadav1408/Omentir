"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import { AuthHeading, AuthLoadingLabel, AuthPasswordField } from "@/app/auth-ui";

type Method = "email" | "sms" | "authenticator" | "app" | "code";

type ConnectResult = {
  ok?: boolean;
  needsVerification?: boolean;
  loginId?: string;
  method?: Method;
  hint?: string;
  error?: string;
  restart?: boolean;
  // LinkedIn would not let the server sign in (a puzzle, or a refused
  // request); the browser session step is the way left.
  fallback?: boolean;
};

type Step =
  | { kind: "credentials" }
  | { kind: "verify"; loginId: string; method: Method; hint?: string }
  | { kind: "session" };

const FAILED = "Could not connect LinkedIn. Please try again.";

const VERIFY_COPY: Record<Method, { title: string; body: string }> = {
  email: { title: "Check your email", body: "LinkedIn sent a verification code to the email on your account." },
  sms: { title: "Check your phone", body: "LinkedIn sent a verification code to the phone number on your account." },
  authenticator: { title: "Enter your authenticator code", body: "Open your authenticator app and enter the code for LinkedIn." },
  code: { title: "Enter the verification code", body: "LinkedIn sent you a verification code." },
  app: { title: "Approve in the LinkedIn app", body: "LinkedIn sent a sign-in request to the LinkedIn app on your phone. Approve it, then continue." },
};

const inputClass =
  "h-11 w-full rounded-full border border-[var(--site-border)] bg-transparent px-4 text-[var(--site-text)] outline-none transition-colors placeholder:text-[var(--site-text-3)] focus:border-[var(--site-primary)] disabled:opacity-60";

// Signed out, the connect routes and a self-hosted instance's proxy all say
// just "Unauthorized".
export async function readResult(response: Response): Promise<ConnectResult> {
  if (response.status === 401) return { error: "You are signed out of Omentir. Reload this page and sign in again." };
  return response.json().catch(() => ({ error: FAILED }));
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block min-w-0">
      <span className="auth-label font-medium">{label}</span>
      {children}
    </label>
  );
}

export default function LinkedInConnectForm() {
  const router = useRouter();
  // Password sign-in runs in a real browser on the server, because
  // LinkedIn turns away plain HTTP sign-in requests.
  const [step, setStep] = useState<Step>({ kind: "credentials" });
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [liAt, setLiAt] = useState("");
  const [jsessionId, setJsessionId] = useState("");
  const [sessionOffered, setSessionOffered] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const browser = () => ({
    userAgent: navigator.userAgent,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });

  async function send(url: string, body: unknown) {
    setLoading(true);
    setError("");
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return await readResult(response);
    } catch {
      return { error: FAILED } satisfies ConnectResult;
    }
  }

  function handle(result: ConnectResult) {
    if (result.ok) {
      setPassword("");
      setCode("");
      setLiAt("");
      setJsessionId("");
      router.push("/overview");
      router.refresh();
      return;
    }
    if (result.needsVerification && result.loginId) {
      const method = result.method || "code";
      // A rejected code comes back without LinkedIn's instruction line; keep the one already shown.
      const hint = result.hint || (step.kind === "verify" && step.method === method ? step.hint : undefined);
      setStep({ kind: "verify", loginId: result.loginId, method, ...(hint ? { hint } : {}) });
      setCode("");
    } else if (result.restart) {
      setStep({ kind: "credentials" });
    }
    if (result.fallback) setSessionOffered(true);
    setError(result.error || "");
    setLoading(false);
  }

  async function signIn(event: FormEvent) {
    event.preventDefault();
    if (loading) return;
    const result = await send("/api/connect/linkedin/own/login", {
      email,
      password,
      ...browser(),
    });
    // The password is only needed for this one request.
    if (!result.ok && !result.needsVerification) setPassword("");
    handle(result);
  }

  async function verify(event: FormEvent) {
    event.preventDefault();
    if (loading || step.kind !== "verify") return;
    handle(await send("/api/connect/linkedin/own/verify", {
      loginId: step.loginId,
      method: step.method,
      ...(step.method === "app" ? {} : { code }),
    }));
  }

  async function connectSession(event: FormEvent) {
    event.preventDefault();
    if (loading) return;
    handle(await send("/api/connect/linkedin/own", { liAt, jsessionId, ...browser() }));
  }

  function startOver() {
    setStep({ kind: "credentials" });
    setCode("");
    setError("");
  }

  const errorLine = error ? (
    <p className="rounded-xl border border-[color-mix(in_oklab,var(--google-error)_35%,transparent)] bg-[color-mix(in_oklab,var(--google-error)_10%,transparent)] px-3.5 py-2.5 text-[13px] leading-5 wrap-anywhere text-[var(--google-error)]" role="alert">
      {error}
    </p>
  ) : null;

  const primary = "site-btn site-btn-primary w-full";
  const quietLink = "text-[13px] text-[var(--site-text-2)] underline-offset-4 transition-colors hover:text-[var(--site-text)] hover:underline";

  return (
    <div className="w-full max-w-[440px]">
      <div className="rounded-2xl border border-[var(--site-border)] bg-[var(--site-card)] p-5 sm:p-8">
        <div className={`flex items-center gap-2.5 ${step.kind === "credentials" ? "mb-5 sm:mb-6" : "mb-3"}`}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/linkedin-icon.svg" alt="" width={32} height={32} className="size-7 shrink-0 rounded-[5px] sm:size-8" />
          <AuthHeading
            className="mb-0! text-balance"
            title={step.kind === "verify"
              ? VERIFY_COPY[step.method].title
              : step.kind === "session"
                ? "Connect with a browser session"
                : "Connect LinkedIn"}
          />
        </div>

        {step.kind === "credentials" ? (
          // Posts so that pressing Connect before this script has loaded cannot
          // put the password in the web address.
          <form method="post" onSubmit={signIn} className="ph-no-capture grid gap-4" data-private>
            <Field label="Email or phone">
              <input
                className={inputClass}
                type="text"
                inputMode="email"
                name="linkedin-email"
                value={email}
                onChange={(event) => setEmail(event.currentTarget.value)}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={320}
                required
                disabled={loading}
                autoFocus
              />
            </Field>
            <AuthPasswordField
              label="Password"
              labelClassName="font-medium"
              className={inputClass}
              name="linkedin-password"
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
              autoComplete="off"
              maxLength={1024}
              required
              disabled={loading}
            />
            {errorLine}
            <button type="submit" className={primary} disabled={loading}>
              {loading ? <AuthLoadingLabel text="Signing in" /> : "Connect LinkedIn"}
            </button>
            {sessionOffered ? (
              <button
                type="button"
                className={quietLink}
                onClick={() => {
                  setStep({ kind: "session" });
                  setError("");
                }}
                disabled={loading}
              >
                Use a browser session instead
              </button>
            ) : null}
            <div className="mt-1 grid gap-1.5 border-t border-[var(--site-border)] pt-4 text-pretty text-xs leading-5 text-[var(--site-text-2)] sm:text-[13px]">
              <p>
                Your password is never stored.{" "}
                <Link href="/linkedin-account-safety" className="site-link whitespace-nowrap underline! underline-offset-4">
                  Learn more
                </Link>
              </p>
              <p>Sign in with Google? Set a LinkedIn password first.</p>
            </div>
          </form>
        ) : null}

        {step.kind === "verify" ? (
          <form onSubmit={verify} className="ph-no-capture grid gap-4" data-private>
            <p className="text-sm leading-6 wrap-anywhere text-[var(--site-text-2)]">{step.hint || VERIFY_COPY[step.method].body}</p>
            {step.method === "app" ? null : (
              <Field label="Verification code">
                <input
                  className={`${inputClass} h-12 text-center font-mono text-lg tracking-[0.35em]`}
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={code}
                  onChange={(event) => setCode(event.currentTarget.value.replace(/\s+/g, ""))}
                  maxLength={12}
                  required
                  disabled={loading}
                  autoFocus
                />
              </Field>
            )}
            {errorLine}
            <button type="submit" className={primary} disabled={loading}>
              {loading ? <AuthLoadingLabel text="Checking" /> : step.method === "app" ? "I approved it" : "Verify and connect"}
            </button>
            <button type="button" className={quietLink} onClick={startOver} disabled={loading}>
              Start again
            </button>
          </form>
        ) : null}

        {step.kind === "session" ? (
          <form onSubmit={connectSession} className="ph-no-capture grid gap-4" data-private>
            <p className="text-sm leading-6 text-[var(--site-text-2)]">
              Sign in to linkedin.com in this browser. Then open the browser&apos;s developer tools, go to Application, Cookies,
              https://www.linkedin.com, and copy these two values.
            </p>
            <Field label="li_at">
              <input
                className={`${inputClass} font-mono text-[13px]`}
                type="text"
                name="linkedin-li-at"
                value={liAt}
                onChange={(event) => setLiAt(event.currentTarget.value.trim())}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={8192}
                required
                disabled={loading}
                autoFocus
              />
            </Field>
            <Field label="JSESSIONID">
              <input
                className={`${inputClass} font-mono text-[13px]`}
                type="text"
                name="linkedin-jsessionid"
                value={jsessionId}
                onChange={(event) => setJsessionId(event.currentTarget.value.trim())}
                placeholder="ajax:1234567890"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={1024}
                required
                disabled={loading}
              />
            </Field>
            {errorLine}
            <button type="submit" className={primary} disabled={loading}>
              {loading ? <AuthLoadingLabel text="Checking session" /> : "Connect LinkedIn"}
            </button>
            <p className="text-pretty text-[13px] leading-5 text-[var(--site-text-2)]">
              Omentir encrypts both values and never shows them again. They become the same session a password sign-in
              creates.
            </p>
            <button type="button" className={quietLink} onClick={startOver} disabled={loading}>
              Back to password sign-in
            </button>
          </form>
        ) : null}
      </div>
      <div className="mt-4 text-center">
        <Link href="/overview" className={quietLink}>Back to overview</Link>
      </div>
    </div>
  );
}
