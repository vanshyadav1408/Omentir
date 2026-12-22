import { Suspense } from "react";
import AuthShell, { AuthLegalFooter } from "../auth-shell";
import { AuthLoadingLabel } from "../auth-ui";
import { createPageMetadata } from "../seo";

export const metadata = createPageMetadata({
  title: "SSO Callback - Omentir",
  description: "Complete secure sign-in to Omentir.",
  path: "/sso-callback",
  noIndex: true,
});

export default function SsoCallbackLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <AuthShell marketing footer={<AuthLegalFooter />}>
      <Suspense fallback={<AuthLoadingLabel text="Finishing Google sign-in" />}>
        {children}
      </Suspense>
    </AuthShell>
  );
}
