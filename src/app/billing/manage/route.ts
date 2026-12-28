import { redirect } from "next/navigation";

// This used to open Whop. Plans are now cancelled in Settings, and tabs opened
// before that change still link here.
export function GET() {
  redirect("/settings");
}
