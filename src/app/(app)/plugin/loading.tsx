"use client";

import { usePathname } from "next/navigation";
import { ApiKeysPageSkeleton } from "@/app/app-skeletons";
import { PLUGIN_SECTIONS, sectionFromPath } from "@/lib/app-sections";

export default function Loading() {
  return <ApiKeysPageSkeleton active={sectionFromPath(usePathname(), Object.entries(PLUGIN_SECTIONS))} />;
}
