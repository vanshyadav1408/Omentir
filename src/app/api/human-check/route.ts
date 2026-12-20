import { NextRequest, NextResponse } from "next/server";
import { createHumanPass, HUMAN_PASS_COOKIE, HUMAN_PASS_SECONDS } from "@/lib/human-check";
import { rateLimit, requestSource } from "@/lib/request-rate-limit";
import { readJsonBody, RequestBodyTooLargeError } from "@/lib/server/request-body";
import { TURNSTILE_FAILED_MESSAGE, verifyTurnstile } from "@/lib/server/turnstile";

export const dynamic = "force-dynamic";

/** Trades a Turnstile token for the site-wide pass cookie (see src/lib/human-check.ts). */
export async function POST(request: NextRequest) {
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) return NextResponse.json({ error: "Human check is off." }, { status: 404 });

  // Per address only, on purpose. A global cap here would let anyone who
  // sends enough requests lock every new visitor out of the whole site, and a
  // check costs nothing to verify, so there is no spend to cap.
  if (!rateLimit(`human-check:source:${requestSource(request)}`, 30, 60 * 60 * 1000)) {
    return NextResponse.json({ error: "Too many checks from this network." }, { status: 429 });
  }

  let body: { token?: unknown } | null;
  try {
    body = await readJsonBody<{ token?: unknown }>(request, 4 * 1024);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: error.message }, { status: 413 });
    }
    throw error;
  }

  if (!(await verifyTurnstile(request, body?.token))) {
    return NextResponse.json({ error: TURNSTILE_FAILED_MESSAGE }, { status: 403 });
  }

  const response = NextResponse.json({ ok: true });
  response.cookies.set(
    HUMAN_PASS_COOKIE,
    await createHumanPass(secret, request.headers.get("user-agent") || ""),
    {
      httpOnly: true,
      // Behind Cloudflare and nginx the app sees http, so go by environment.
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: HUMAN_PASS_SECONDS,
    },
  );
  return response;
}
