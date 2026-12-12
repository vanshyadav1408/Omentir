import { auth } from "@/lib/server/auth";
import { NextResponse } from "next/server";
import { billingReceiptForUser } from "@/lib/server/billing-payments";
import { isLocalMode } from "@/lib/runtime-mode";

export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ paymentId: string }> },
) {
  if (isLocalMode()) return new NextResponse(null, { status: 404 });
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { paymentId } = await params;
  if (!/^pay_[A-Za-z0-9]+$/.test(paymentId)) {
    return NextResponse.json({ error: "Receipt not found." }, { status: 404 });
  }

  try {
    const receipt = await billingReceiptForUser(userId, paymentId);
    if (!receipt) return NextResponse.json({ error: "Receipt not found." }, { status: 404 });
    const day = receipt.payment.createdAt.slice(0, 10);
    return new NextResponse(receipt.pdf as BodyInit, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="omentir-receipt-${day}.pdf"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    if ((error as { status?: number })?.status === 404) {
      return NextResponse.json({ error: "Receipt not found." }, { status: 404 });
    }
    console.error(
      "[billing receipt] Whop payment lookup failed:",
      error instanceof Error ? error.message : "unknown error",
    );
    return NextResponse.json({ error: "Could not build the receipt." }, { status: 502 });
  }
}
