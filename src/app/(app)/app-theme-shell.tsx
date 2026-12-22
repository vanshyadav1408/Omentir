"use client";

import { createContext, startTransition, useActionState, useContext, useOptimistic } from "react";
import { saveAppThemeAction } from "@/app/actions";
import { userFacingError, useToast } from "@/app/toast";
import { unwrapAction } from "@/lib/action-result";
import type { AppTheme } from "@/lib/app-theme";

const AppThemeContext = createContext<{
  theme: AppTheme;
  saving: boolean;
  selectTheme: (theme: AppTheme) => void;
} | null>(null);

export function useAppTheme() {
  const context = useContext(AppThemeContext);
  if (!context) throw new Error("useAppTheme must be used within AppThemeShell");
  return context;
}

export function AppThemeShell({
  initialTheme,
  children,
}: {
  initialTheme: AppTheme;
  children: React.ReactNode;
}) {
  const { showError } = useToast();
  // Queue writes in click order while showing the latest choice immediately.
  const [saved, save, saving] = useActionState(async (previous: AppTheme, next: AppTheme) => {
    try {
      unwrapAction(await saveAppThemeAction(next));
      return next;
    } catch (error) {
      showError(userFacingError(error, "Could not save your theme. Try again."));
      return previous;
    }
  }, initialTheme);
  const [theme, preview] = useOptimistic(saved);

  function selectTheme(next: AppTheme) {
    startTransition(() => {
      preview(next);
      save(next);
    });
  }

  return (
    <AppThemeContext.Provider value={{ theme, saving, selectTheme }}>
      <div
        data-app-theme={theme}
        className="dashboard-shell app-compact flex h-screen max-w-full overflow-hidden overflow-x-hidden bg-[var(--md-sys-color-surface)] text-[var(--md-sys-color-on-surface)]"
      >
        {children}
      </div>
    </AppThemeContext.Provider>
  );
}
