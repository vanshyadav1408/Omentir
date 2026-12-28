import { redirect } from "next/navigation";
import { SETTINGS_SECTIONS } from "@/lib/app-sections";

// The layout above renders every section and stays mounted between them.
export default async function SettingsSectionPage({ params }: { params: Promise<{ section: string }> }) {
  const { section } = await params;
  if (!Object.hasOwn(SETTINGS_SECTIONS, section)) redirect("/settings/profile");
  return null;
}
