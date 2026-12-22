import { afterEach, describe, expect, test } from "bun:test";
import { authErrorMessage } from "../lib/clerk-errors";
import { getLoadedClerk, prepareSignInCode, resetPasswordEverywhere, signInWithPassword } from "./auth-choice";

const globals = globalThis as unknown as { window?: { Clerk?: unknown } };
globals.window ??= globalThis as unknown as { Clerk?: unknown };

function setClerk(clerk: unknown) {
  globals.window!.Clerk = clerk;
}

afterEach(() => {
  setClerk(undefined);
});

describe("password sign-in", () => {
  test("attempts the password once, preserving spaces in the password and avoiding an automatic second failure", async () => {
    const calls: unknown[] = [];
    const signIn = {
      create: async (params: unknown) => {
        calls.push(params);
        return { status: "needs_first_factor", createdSessionId: null, supportedFirstFactors: [{ strategy: "password" }] };
      },
    };
    await expect(signInWithPassword(signIn, " user@example.com ", " pass ")).rejects.toThrow("Incorrect email or password");
    expect(calls).toEqual([{ strategy: "password", identifier: "user@example.com", password: " pass " }]);
  });

  test("wrong passwords, unknown addresses and invalid strategies give the same recovery options", () => {
    const cases = [
      { errors: [{ code: "form_password_incorrect" }] },
      { errors: [{ code: "form_identifier_not_found" }] },
      { errors: [{ code: "strategy_for_user_invalid", message: "Invalid verification strategy" }] },
      { errors: [{ code: "verification_strategy_invalid" }] },
      { errors: [{ message: "Invalid strategy" }] },
      new Error("Wrong password"),
    ];
    for (const error of cases) {
      expect(authErrorMessage(error, "password")).toBe("Incorrect email or password. Try again, reset your password, or use Google.");
    }
    expect(authErrorMessage(cases[2], "code")).not.toMatch(/password|strategy/i);
    expect(authErrorMessage({ status: 429 }, "password")).toContain("Too many attempts");
    expect(authErrorMessage(new Error("internal detail"), "signup")).not.toContain("internal detail");
  });

  test("a new device uses the offered second factor, without resending the password", async () => {
    const calls: unknown[] = [];
    const waiting = { status: "needs_client_trust", createdSessionId: null };
    const signIn = {
      prepareFirstFactor: async () => { throw new Error("password already accepted"); },
      prepareSecondFactor: async (params: unknown) => {
        calls.push(params);
        return waiting;
      },
    };
    expect(await prepareSignInCode(signIn, {
      ...waiting, supportedSecondFactors: [{ strategy: "email_code", email_address_id: "id" }],
    })).toBe("email_code");
    expect(await prepareSignInCode(signIn, {
      status: "needs_second_factor", createdSessionId: null, supportedSecondFactors: [{ strategy: "totp" }],
    })).toBe("totp");
    expect(calls).toEqual([{ strategy: "email_code", emailAddressId: "id" }]);
  });
});

describe("getLoadedClerk", () => {
  test("waits for ClerkProvider's own load instead of starting a second one, because an option-less clerk.load() mid-flight re-initializes Clerk and Google sign in never redirects", async () => {
    let secondLoadStarted = false;
    const clerk: Record<string, unknown> = {
      loaded: false,
      status: "loading",
      setActive: async () => {},
      load: async () => {
        secondLoadStarted = true;
      },
    };
    setClerk(clerk);

    // The provider finishes loading shortly after the user clicks.
    setTimeout(() => {
      clerk.client = { signIn: {}, signUp: {} };
      clerk.status = "ready";
      clerk.loaded = true;
    }, 120);

    const loaded = await getLoadedClerk(2_000);

    expect(loaded as unknown).toBe(clerk);
    expect(secondLoadStarted).toBe(false);
  });

  test("fails fast with its own message when Clerk reports a failed start, so the user is not left waiting out the timeout", async () => {
    setClerk({ loaded: false, status: "error", setActive: async () => {} });
    const started = Date.now();

    await expect(getLoadedClerk(5_000)).rejects.toThrow("failed to start");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("tells a blocked Clerk script apart from a slow start, so a support report says which one happened", async () => {
    await expect(getLoadedClerk(150)).rejects.toThrow("may be blocking it");

    setClerk({ loaded: false, status: "loading", setActive: async () => {} });
    await expect(getLoadedClerk(150)).rejects.toThrow("taking too long");
  });
});

describe("resetPasswordEverywhere", () => {
  function fakeSignIn(afterCode: string) {
    const calls: { attempt: unknown[]; reset: unknown[] } = { attempt: [], reset: [] };
    const signIn = {
      attemptFirstFactor: async (params: unknown) => {
        calls.attempt.push(params);
        return { status: afterCode, createdSessionId: null };
      },
      resetPassword: async (params: unknown) => {
        calls.reset.push(params);
        return { status: "complete", createdSessionId: "sess_new" };
      },
    };
    return { signIn, calls };
  }

  test("ends every other session, because a reset is how a user locks out someone who has their account (a bug report showed other browsers stayed signed in)", async () => {
    const { signIn, calls } = fakeSignIn("needs_new_password");

    const sessionId = await resetPasswordEverywhere(signIn, "123456", "new-pass");

    expect(sessionId).toBe("sess_new");
    // The code alone goes to Clerk first. Sending the password with it skips
    // the step where Clerk can sign out other sessions.
    expect(calls.attempt).toEqual([{ strategy: "reset_password_email_code", code: "123456" }]);
    expect(calls.reset).toEqual([{ password: "new-pass", signOutOfOtherSessions: true }]);
  });

  test("does not set a password when the code was not accepted", async () => {
    const { signIn, calls } = fakeSignIn("needs_first_factor");

    expect(await resetPasswordEverywhere(signIn, "000000", "new-pass")).toBeNull();
    expect(calls.reset).toEqual([]);
  });

  test("after a weak password is rejected, a verified reset code isn't submitted twice", async () => {
    const { signIn, calls } = fakeSignIn("needs_first_factor");
    expect(await resetPasswordEverywhere({ ...signIn, status: "needs_new_password" }, "123456", "stronger-pass")).toBe("sess_new");
    expect(calls.attempt).toEqual([]);
    expect(calls.reset).toEqual([{ password: "stronger-pass", signOutOfOtherSessions: true }]);
  });
});
