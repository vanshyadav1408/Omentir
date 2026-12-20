import AuthShell from "../auth-shell";
import { createPageMetadata } from "../seo";
import { safeReturnPath } from "@/lib/safe-return-path";
import HumanCheckForm from "./human-check-form";

export const metadata = createPageMetadata({
  title: "Checking your browser - Omentir",
  description: "A quick check before omentir.com loads.",
  path: "/human-check",
  noIndex: true,
});

export default async function HumanCheckPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next } = await searchParams;
  return (
    <AuthShell marketing>
      <HumanCheckForm next={safeReturnPath(next, "/")} />
    </AuthShell>
  );
}
