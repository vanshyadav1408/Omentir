"use client";

import { useState, useTransition } from "react";
import { setBackfeedEnabledAction } from "@/app/actions";
import { unwrapAction } from "@/lib/action-result";
import { userFacingError, useToast } from "@/app/toast";
import { ToggleRow } from "@/app/ui/toggle-row";

// The Backfeed switch for one workspace, off unless someone turns it on. Saved
// the moment it is flipped, like the outreach switch: switching it off puts the
// invites it moved back at once. Backfeed can stop itself with the switch still
// on, and only off and on starts it again, so the row says when that happened.
export default function BackfeedSwitch({
  initialEnabled,
  initialStopped = false,
}: {
  initialEnabled: boolean;
  initialStopped?: boolean;
}) {
  const [on, setOn] = useState(initialEnabled);
  const [stopped, setStopped] = useState(initialStopped);
  const [saving, startSave] = useTransition();
  const { showError } = useToast();

  function toggle(next: boolean) {
    setOn(next);
    startSave(async () => {
      try {
        unwrapAction(await setBackfeedEnabledAction(next));
        // Off clears the stop, and on again is a fresh start.
        setStopped(false);
      } catch (error) {
        setOn(!next);
        showError(userFacingError(error, "Could not change the Backfeed switch."));
      }
    });
  }

  return (
    <ToggleRow
      title="Backfeed"
      description={
        on && stopped
          ? "Stopped itself after worse results. Switch it off and on to restart."
          : "Uses acceptances and interested replies to adjust invite order, AI drafts and follow-up times."
      }
      enabled={on}
      onChange={toggle}
      disabled={saving}
    />
  );
}
