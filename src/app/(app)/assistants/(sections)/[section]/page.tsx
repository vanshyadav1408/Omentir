import { redirect } from "next/navigation";
import { ASSISTANT_SECTIONS } from "@/lib/app-sections";

// The layout above renders every section and stays mounted between them.
export default async function AssistantsSectionPage({ params }: { params: Promise<{ section: string }> }) {
  const { section } = await params;
  if (!Object.hasOwn(ASSISTANT_SECTIONS, section)) redirect("/assistants/connected-assistants");
  return null;
}
