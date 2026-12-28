import { redirect } from "next/navigation";
import { auth } from "@/lib/server/auth";
import { resolveActiveWorkspaceAccess } from "@/lib/server/active-workspace";
import { workspacePath } from "@/lib/app-sections";

export default async function WorkspacePage() {
  const { userId } = await auth();
  if (!userId) {
    await auth.protect();
    throw new Error("Unauthorized");
  }
  const { workspace } = await resolveActiveWorkspaceAccess(userId);
  redirect(workspacePath(workspace.id));
}
