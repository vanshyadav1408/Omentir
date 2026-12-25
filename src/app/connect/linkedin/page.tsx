import { redirect } from "next/navigation";
import { DEFAULT_APP_THEME } from "@/lib/app-theme";
import { auth } from "@/lib/server/auth";
import { getOwnerAppTheme } from "@/lib/server/data";
import { OnboardingLogo } from "../../onboarding-header";
import { createPageMetadata } from "../../seo";
import LinkedInConnectForm from "./linkedin-connect-form";

export const metadata = createPageMetadata({
  title: "Connect LinkedIn - Omentir",
  description: "Connect your LinkedIn account to Omentir.",
  path: "/connect/linkedin",
  noIndex: true,
});

export default async function LinkedInConnectPage() {
  const { userId } = await auth();
  if (!userId) redirect("/login?next=/connect/linkedin");

  const theme = await getOwnerAppTheme(userId).catch(() => {
    console.warn("[connect/linkedin] Could not load the account theme.");
    return DEFAULT_APP_THEME;
  });

  return (
    <main data-app-theme={theme} className="auth-shell flex flex-col items-center justify-center gap-6 px-4 py-6 sm:py-10">
      <OnboardingLogo />
      <LinkedInConnectForm />
    </main>
  );
}
