"use client";

import { FormEvent, useState } from "react";
import { AuthField, AuthHeading, AuthLoadingLabel, AUTH_TAGLINE } from "./auth-ui";
import { safeReturnPath } from "@/lib/safe-return-path";

export default function LocalLoginForm({
  returnTo = "/overview",
  passwordRequired = true,
}: {
  returnTo?: string;
  passwordRequired?: boolean;
}) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (loading) return;
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/local-auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) {
        window.location.replace(safeReturnPath(returnTo));
        return;
      }
      const result = (await response.json().catch(() => null)) as { error?: string } | null;
      setError(result?.error || "Could not sign in.");
    } catch {
      setError("Check your connection and try again.");
    }
    setLoading(false);
  }

  return (
    <div className="w-full">
      <AuthHeading
        title={passwordRequired ? "Sign in to this instance" : "Welcome to Omentir"}
        subtitle={
          passwordRequired
            ? "Use the password configured by the instance operator."
            : AUTH_TAGLINE
        }
      />
      <form method="post" onSubmit={submit} className="grid gap-4">
        {passwordRequired ? (
          <AuthField
            label="Password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.currentTarget.value)}
            required
            autoFocus
            autoComplete="current-password"
          />
        ) : null}
        {error ? <p className="auth-error" role="alert">{error}</p> : null}
        <button type="submit" disabled={loading} className="auth-btn">
          {loading ? <AuthLoadingLabel text="Opening" /> : passwordRequired ? "Continue" : "Continue to dashboard"}
        </button>
      </form>
    </div>
  );
}
