import { redirect } from "next/navigation";
import { auth } from "@/lib/server/auth";
import { resolveActiveWorkspaceAccess } from "@/lib/server/active-workspace";
import { WORKSPACE_SECTIONS, workspacePath } from "@/lib/app-sections";

// The layout above renders every section of the open workspace. The URL must
// name that same workspace, or an edit would be saved to a different one than
// the address says. Switching workspaces also lands here and corrects the URL.
export default async function WorkspaceSectionPage({
  params,
}: {
  params: Promise<{ id: string; section: string }>;
}) {
  const { userId } = await auth();
  if (!userId) {
    await auth.protect();
    throw new Error("Unauthorized");
  }
  const [{ id, section }, { workspace }] = await Promise.all([params, resolveActiveWorkspaceAccess(userId)]);
  const known = Object.hasOwn(WORKSPACE_SECTIONS, section);
  if (id !== workspace.id || !known) redirect(workspacePath(workspace.id, known ? section : undefined));
  return null;
}
