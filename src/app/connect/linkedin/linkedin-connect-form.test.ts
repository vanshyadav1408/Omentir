import { expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("next/navigation", () => ({ useRouter: () => ({ push() {}, refresh() {} }) }));
const { default: LinkedInConnectForm, readResult } = await import("./linkedin-connect-form");

// Until the page's script has loaded, pressing Connect makes the browser send
// the form by itself. Without a method that is a GET, which put the LinkedIn
// email and password in the address bar and the browser history.
test("pressing Connect before the page has loaded cannot put the password in the web address", () => {
  const html = renderToStaticMarkup(createElement(LinkedInConnectForm));
  const form = html.match(/<form\b[^>]*>(?=[\s\S]*name="linkedin-password")/)?.[0];
  expect(form).toContain('method="post"');
});

// The page showed the bare word "Unauthorized" when the Omentir session had
// ended while someone was looking up their LinkedIn password.
test("being signed out of Omentir is said in words the person can act on", async () => {
  expect((await readResult(Response.json({ error: "Unauthorized" }, { status: 401 }))).error).toContain("signed out of Omentir");
  expect(await readResult(Response.json({ error: "Enter your LinkedIn email and password." }, { status: 400 }))).toEqual({ error: "Enter your LinkedIn email and password." });
  // The server's own error page, which is not an answer of the connect route.
  expect((await readResult(new Response("<html>504 Gateway Time-out</html>", { status: 504 }))).error).toContain("Please try again");
});
