import { redirect } from "next/navigation";
import { PLUGIN_SECTIONS } from "@/lib/app-sections";

// The layout above renders every section and stays mounted between them.
export default async function PluginSectionPage({ params }: { params: Promise<{ section: string }> }) {
  const { section } = await params;
  if (!Object.hasOwn(PLUGIN_SECTIONS, section)) redirect("/plugin");
  return null;
}
