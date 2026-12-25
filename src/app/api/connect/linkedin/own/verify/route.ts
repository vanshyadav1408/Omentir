import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { resolveActiveWorkspace } from "@/lib/server/active-workspace";
import { readJsonBody } from "@/lib/server/request-body";
import { closeLiveBrowserLogin, getLiveBrowserLogin, submitBrowserLinkedInChallenge } from "@/lib/server/linkedin-own/browser-login";
import { connectOwnLinkedInAccount } from "@/lib/server/linkedin-own/connect";
import { LinkedInLoginError, submitLinkedInChallenge } from "@/lib/server/linkedin-own/login";
import {
  deletePendingLogin,
  loadPendingLogin,
  MAX_CODE_ATTEMPTS,
  updatePendingLogin,
} from "@/lib/server/linkedin-own/pending-logins";
import { releaseProxy } from "@/lib/server/linkedin-own/proxy-pool";
import { proxyIdentityOf, serializeCookies } from "@/lib/server/linkedin-own/transport";
import { connectFailureResponse, connectedResponse, guardOwnConnect, json, verificationResponse } from "../guard";

export const dynamic = "force-dynamic";

const inputSchema = z.object({
  loginId: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/),
  code: z.string().trim().max(32).optional(),
  // The check on the person's screen.
  method: z.enum(["email", "sms", "authenticator", "app", "code"]).optional(),
});

const RESTART = { restart: true };

// Step 2: the code LinkedIn sent (or, for app approval, no code once the
// person has approved). Finishes the sign-in started by ../login.
export async function POST(request: NextRequest) {
  const guard = await guardOwnConnect(request, "linkedin-own-verify", 10);
  if (guard instanceof NextResponse) return guard;

  let loginId: string | undefined;
  // A code works once. After LinkedIn took it, only a new sign-in helps.
  let codeUsed = false;
  try {
    const parsed = inputSchema.safeParse(await readJsonBody<unknown>(request, 4 * 1024));
    if (!parsed.success) return json({ error: "Enter the code exactly as LinkedIn shows it." }, 400);
    loginId = parsed.data.loginId;

    const pending = await loadPendingLogin(loginId, guard.userId);
    if (!pending) return json({ error: "This sign-in expired. Enter your email and password again.", ...RESTART }, 410);
    const workspace = await resolveActiveWorkspace(guard.userId);
    if (workspace.id !== pending.workspaceId) {
      await closeLiveBrowserLogin(loginId);
      await deletePendingLogin(loginId);
      return json({ error: "You switched workspaces. Start the sign-in again.", ...RESTART }, 409);
    }
    const maxAttempts = pending.method === "app" ? MAX_CODE_ATTEMPTS * 3 : MAX_CODE_ATTEMPTS;
    if (pending.attempts >= maxAttempts) {
      await closeLiveBrowserLogin(loginId);
      await deletePendingLogin(loginId);
      return json({ error: "Too many verification attempts. Start the sign-in again.", ...RESTART }, 429);
    }

    // Browser sign-ins keep LinkedIn's check open in a live browser in
    // this process. Older pending sign-ins hold a stored check form and
    // finish over plain HTTP instead.
    const live = getLiveBrowserLogin(loginId);
    const method = parsed.data.method ?? pending.method;
    if (!live && !pending.challenge) {
      console.warn("[linkedin-own] code step ended: its sign-in browser is gone");
      await deletePendingLogin(loginId);
      return json({ error: "This sign-in expired. Enter your email and password again.", ...RESTART }, 410);
    }

    let outcome;
    try {
      outcome = live
        ? await submitBrowserLinkedInChallenge(live, { code: parsed.data.code, method })
        : await submitLinkedInChallenge({
            cookies: pending.cookies,
            challenge: pending.challenge!,
            userAgent: pending.userAgent,
            ...proxyIdentityOf(pending),
            code: parsed.data.code,
          });
    } catch (error) {
      // A malformed code never reached LinkedIn: keep the sign-in open.
      if (error instanceof LinkedInLoginError && error.reason === "malformed_code") {
        return json({ error: error.message, needsVerification: true, loginId, method }, 400);
      }
      // Anything else that is not LinkedIn's answer was most likely a slow
      // page, which the next try picks up, unless the browser itself is gone.
      const browserGone = live ? await live.cookies().then(() => false, () => true) : false;
      if (error instanceof LinkedInLoginError || browserGone) {
        await closeLiveBrowserLogin(loginId);
        await deletePendingLogin(loginId).catch(() => undefined);
        // LinkedIn had taken the password already, so being back at its
        // sign-in page means it ended the check.
        const ended = error instanceof LinkedInLoginError && error.reason === "bad_credentials";
        return connectFailureResponse(
          ended ? new LinkedInLoginError("check_ended", "LinkedIn ended this check. Start the sign-in again.") : error,
          RESTART,
        );
      }
      throw error;
    }

    if (outcome.kind === "challenge") {
      if (outcome.retryError) console.warn(`[linkedin-own] check not passed: ${outcome.method} (try ${pending.attempts + 1})`);
      await updatePendingLogin(loginId, {
        ...("cookies" in outcome ? { cookies: outcome.cookies, challenge: outcome.challenge } : {}),
        method: outcome.method,
        // Another kind of check starts with all its tries.
        attempts: outcome.retryError ? pending.attempts + 1 : outcome.method === pending.method ? pending.attempts : 0,
        ...(outcome.hint ? { hint: outcome.hint } : {}),
      });
      return verificationResponse(loginId, outcome, outcome.retryError ? 400 : 200);
    }
    codeUsed = true;
    await closeLiveBrowserLogin(loginId);
    await deletePendingLogin(loginId).catch(() => undefined);
    const account = await connectOwnLinkedInAccount({
      workspaceId: pending.workspaceId,
      connectedByUserId: guard.userId,
      cookieHeader: serializeCookies(outcome.cookies),
      userAgent: pending.userAgent,
      ...proxyIdentityOf(pending),
      ...(pending.timezone ? { timezone: pending.timezone } : {}),
    });
    // A reconnect keeps the account's earlier IP; this one goes back.
    if (pending.proxyPort) await releaseProxy(pending.proxySessionId, { rest: false }).catch(() => undefined);
    return connectedResponse(account);
  } catch (error) {
    return connectFailureResponse(error, codeUsed ? RESTART : {});
  }
}
