"use client";

import Link from "next/link";
import { useUser } from "@clerk/nextjs";
import { useSiteLocale } from "./site-locale-context";

export default function HeaderAuth() {
  const { isSignedIn } = useUser();
  const { t } = useSiteLocale();

  if (isSignedIn) {
    return (
      <Link href="/overview" className="site-btn site-btn-sm site-btn-primary">
        {t("Overview")}
      </Link>
    );
  }

  return (
    <>
      <Link href="/login" className="site-nav-link">
        {t("Sign in")}
      </Link>
      <Link href="/signup" className="site-btn site-btn-sm site-btn-primary">
        {t("Get started")}
      </Link>
    </>
  );
}
