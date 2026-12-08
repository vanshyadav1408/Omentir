import { expect, test } from "bun:test";
import { isAuthPagePostToRedirect } from "./auth-form-post";

const serverAction = new Headers({ "next-action": "40c1a9" });
const plain = new Headers();

// Clerk awaits a server action on the current page while it starts a session.
// When the proxy redirected that POST, setActive never finished: every email
// login and signup sat on "taking too long" and nobody was sent on to `next`.
test("lets a server action through on the login and signup pages", () => {
  expect(isAuthPagePostToRedirect("POST", "/signup", serverAction)).toBe(false);
  expect(isAuthPagePostToRedirect("POST", "/login", serverAction)).toBe(false);
});

test("still redirects a plain POST to the login and signup pages", () => {
  expect(isAuthPagePostToRedirect("POST", "/signup", plain)).toBe(true);
  expect(isAuthPagePostToRedirect("POST", "/login", plain)).toBe(true);
});

test("leaves page loads and every other path alone", () => {
  expect(isAuthPagePostToRedirect("GET", "/signup", plain)).toBe(false);
  expect(isAuthPagePostToRedirect("POST", "/appsumo/redeem", plain)).toBe(false);
});
