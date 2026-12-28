"use client";

import { usePathname } from "next/navigation";
import { SettingsPageSkeleton } from "@/app/app-skeletons";
import { SETTINGS_SECTIONS, sectionFromPath } from "@/lib/app-sections";

export default function Loading() {
  return <SettingsPageSkeleton active={sectionFromPath(usePathname(), Object.entries(SETTINGS_SECTIONS))} />;
}
