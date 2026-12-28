import { redirect } from "next/navigation";
import { workspacePath } from "@/lib/app-sections";

export default async function WorkspaceIdPage({ params }: { params: Promise<{ id: string }> }) {
  redirect(workspacePath((await params).id));
}
