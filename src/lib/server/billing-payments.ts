import "server-only";

import { currentUser } from "./auth";
import { resolveActiveWorkspace } from "./active-workspace";
import { listWhopPaymentsByEmail, retrieveWhopPayment } from "./whop";
import {
  billingPaymentFromWhop,
  billingPaymentHasReceipt,
  billingReceipt,
  isSubscriptionPayment,
  paymentBelongsToEmails,
} from "@/lib/billing-payments";
import { hostedSupportEmail } from "@/lib/hosted-identity";
import { extraSeatBuyerEmails } from "@/lib/linkedin-seat-pricing";
import { receiptPdf } from "@/lib/receipt-pdf";

// Payment history shows a billing address and card ending, so it is keyed
// only on emails the user verified on Clerk. The notification email is free
// text and payerEmail can be copied from it, so neither is used here.
async function verifiedEmails() {
  const user = await currentUser();
  return extraSeatBuyerEmails(
    (user?.emailAddresses ?? [])
      .filter(
        (item) =>
          (item as { verification?: { status?: string } | null }).verification?.status === "verified",
      )
      .map((item) => item.emailAddress),
  );
}

export async function listBillingPaymentsForUser() {
  const emails = await verifiedEmails();
  const lists = await Promise.all(emails.map((email) => listWhopPaymentsByEmail(email)));
  const seen = new Set<string>();
  return lists
    .flat()
    .filter((payment) => {
      if (seen.has(payment.id) || !paymentBelongsToEmails(payment, emails)) return false;
      if (!isSubscriptionPayment(payment)) return false;
      seen.add(payment.id);
      return true;
    })
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map(billingPaymentFromWhop);
}

/** The receipt PDF, or null when the payment is not this user's or never went through. */
export async function billingReceiptForUser(userId: string, paymentId: string) {
  const [emails, payment] = await Promise.all([verifiedEmails(), retrieveWhopPayment(paymentId)]);
  if (!paymentBelongsToEmails(payment, emails)) return null;
  const summary = billingPaymentFromWhop(payment);
  if (!billingPaymentHasReceipt(summary.status)) return null;
  const workspace = await resolveActiveWorkspace(userId);
  return {
    payment: summary,
    pdf: receiptPdf(
      billingReceipt(payment, {
        timeZone: workspace.timezone,
        supportEmail: hostedSupportEmail(),
      }),
    ),
  };
}
