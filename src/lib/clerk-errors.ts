export function isClerkSessionKeyMismatch(error: unknown) {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";

  return (
    message.includes("jwk-kid-mismatch") ||
    message.includes("Handshake token verification failed") ||
    message.includes("Unable to find a signing key in JWKS")
  );
}

// Only errors written by the form itself are safe to display verbatim.
export class AuthFormError extends Error {}

export const INVALID_CREDENTIALS = "Incorrect email or password. Try again, reset your password, or use Google.";

export function authErrorMessage(error: unknown, step: "password" | "signup" | "code" | "reset" | "google") {
  if (error instanceof AuthFormError) return error.message;
  const response = error as { errors?: unknown[]; status?: number } | null;
  const detail = (response?.errors?.[0] ?? error) as { code?: string; message?: string } | null;
  const code = String(detail?.code || "");
  const message = typeof error === "string" ? error : detail?.message || "";

  if (response?.status === 429 || code === "too_many_requests" || code === "signup_rate_limit_exceeded") {
    return "Too many attempts. Wait a few minutes and try again.";
  }
  if (code === "user_locked") return "Your account is temporarily locked. Try again later.";
  if (code === "form_password_incorrect" || code === "form_identifier_not_found" ||
      code === "strategy_for_user_invalid" || code === "verification_strategy_invalid" ||
      /strategy|wrong password|incorrect password|invalid password/i.test(message)) {
    if (step === "password") return INVALID_CREDENTIALS;
    if (step === "reset") return "We couldn't reset your password. Check your email address or sign in with Google.";
    if (step === "code") return "We couldn't verify that code. Start again to get a new one.";
  }
  if (code === "form_identifier_exists") return "That email is already in use. Log in instead.";
  if (code === "form_identifier_invalid" || code === "form_param_format_invalid") return "Enter a valid email address.";
  if (code === "form_password_pwned") return step === "password"
    ? "This password appeared in a data breach. Reset it to log in."
    : "This password appeared in a data breach. Choose a different one.";
  if (code === "form_password_length_too_short") return "Use at least 8 characters for your password.";
  if (code.startsWith("form_password_")) return "Choose a stronger password and try again.";
  if (code === "form_code_incorrect" || code === "verification_failed") return "Incorrect code. Check it and try again.";
  if (code === "verification_expired") return "That code expired. Start again to get a new one.";
  if (code === "captcha_invalid") return "Complete the security check and try again.";
  if (code === "oauth_access_denied") return "Google sign-in was canceled. Try again when you're ready.";
  if (/network|failed to fetch|load failed/i.test(message)) return "Check your connection and try again.";
  if (step === "google") return "Google sign-in didn't finish. Try again or use your email.";
  if (step === "signup") return "We couldn't create your account. Check your details and try again.";
  return "We couldn't complete this step. Please try again.";
}
