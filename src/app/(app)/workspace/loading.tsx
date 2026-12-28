"use client";

import { usePathname } from "next/navigation";
import { WorkspacePageSkeleton } from "@/app/app-skeletons";
import { WORKSPACE_SECTIONS, sectionFromPath } from "@/lib/app-sections";

export default function Loading() {
  return <WorkspacePageSkeleton active={sectionFromPath(usePathname(), Object.entries(WORKSPACE_SECTIONS))} />;
}
