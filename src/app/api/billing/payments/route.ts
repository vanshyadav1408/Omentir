import { auth } from "@/lib/server/auth";
import { NextResponse } from "next/server";
import { listBillingPaymentsForUser } from "@/lib/server/billing-payments";
import { isLocalMode } from "@/lib/runtime-mode";

export const dynamic = "force-dynamic";

export async function GET() {
  if (isLocalMode()) return new NextResponse(null, { status: 404 });
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const payments = await listBillingPaymentsForUser();
    return NextResponse.json({ payments }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error(
      "[billing payments] Whop payment lookup failed:",
      error instanceof Error ? error.message : "unknown error",
    );
    return NextResponse.json({ error: "Could not load payments." }, { status: 502 });
  }
}
