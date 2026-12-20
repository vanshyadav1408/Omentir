"use client";

import { useCallback, useEffect, useRef } from "react";

const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim() || "";
const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const TOKEN_TIMEOUT_MS = 90_000;

export const TURNSTILE_CLIENT_ERROR = "Could not verify this browser. Reload the page and try again.";

type TurnstileApi = {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  execute(widgetId: string): void;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let scriptPromise: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  scriptPromise ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () =>
      window.turnstile ? resolve(window.turnstile) : reject(new Error("Turnstile did not load."));
    script.onerror = () => {
      scriptPromise = null;
      script.remove();
      reject(new Error("Turnstile did not load."));
    };
    document.head.appendChild(script);
  });
  return scriptPromise;
}

type Pending = { resolve: (token: string) => void; reject: (error: Error) => void };

/**
 * Invisible Cloudflare Turnstile check for public forms. Attach containerRef
 * to an empty div inside the form; it only shows a box when Cloudflare wants
 * the visitor to click. Call getToken() on submit and send the token with the
 * request. Each call runs a fresh check, since tokens work once.
 * Without NEXT_PUBLIC_TURNSTILE_SITE_KEY, getToken() returns "" and nothing loads.
 */
export function useTurnstile({ visible = false }: { visible?: boolean } = {}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);
  const pendingRef = useRef<Pending | null>(null);

  useEffect(() => {
    if (!SITE_KEY) return;
    // Warm the script so the first submit does not wait on the download.
    loadTurnstile().catch(() => {});
    return () => {
      if (widgetIdRef.current) window.turnstile?.remove(widgetIdRef.current);
      widgetIdRef.current = null;
      pendingRef.current?.reject(new Error("Form closed."));
      pendingRef.current = null;
    };
  }, []);

  const getToken = useCallback(async (): Promise<string> => {
    if (!SITE_KEY) return "";
    const api = await loadTurnstile();
    const container = containerRef.current;
    if (!container) throw new Error("Turnstile container is missing.");

    pendingRef.current?.reject(new Error("Superseded."));

    return new Promise<string>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pendingRef.current = null;
        reject(new Error("Turnstile timed out."));
      }, TOKEN_TIMEOUT_MS);
      pendingRef.current = {
        resolve: (token) => {
          window.clearTimeout(timer);
          resolve(token);
        },
        reject: (error) => {
          window.clearTimeout(timer);
          reject(error);
        },
      };

      if (!widgetIdRef.current) {
        widgetIdRef.current = api.render(container, {
          sitekey: SITE_KEY,
          // The check page follows Cloudflare's look, light or dark with the visitor's system.
          theme: visible ? "auto" : "dark",
          // visible: Cloudflare's standard box, always shown (the human-check page).
          size: visible ? "normal" : "flexible",
          appearance: visible ? "always" : "interaction-only",
          execution: "execute",
          callback: (token: string) => {
            pendingRef.current?.resolve(token);
            pendingRef.current = null;
          },
          "error-callback": () => {
            pendingRef.current?.reject(new Error("Turnstile failed."));
            pendingRef.current = null;
            return true;
          },
        });
      } else {
        api.reset(widgetIdRef.current);
      }
      api.execute(widgetIdRef.current);
    });
  }, [visible]);

  return { containerRef, getToken };
}
