import { expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

let pathname: string | null = "/";
mock.module("next/navigation", () => ({ usePathname: () => pathname }));
// Marks what next/link renders, so a test can tell it from a plain link.
mock.module("next/link", () => ({
  default: (props: Record<string, unknown>) => createElement("a", { ...props, "data-next-link": "" }),
}));
const { default: GetStartedLink } = await import("./get-started-link");
const render = () => renderToStaticMarkup(createElement(GetStartedLink, { className: "btn", children: "Get started" }));

// The offer banner leads to the pricing page. Its "Get started" buttons used to
// open a plain signup, so a buyer ended on the dashboard without paying.
test("on the pricing page, in either language, Get started buys Pro", () => {
  for (pathname of ["/pricing", "/zh/pricing"]) {
    expect(render()).toContain('href="/checkout?plan=solo"');
    // next/link would prefetch checkout before anyone clicks.
    expect(render()).not.toContain("data-next-link");
  }
});

test("everywhere else it opens signup, so people who have not seen the price are not sent to pay", () => {
  for (pathname of [null, "/", "/zh", "/guides/pricing", "/tools/find-leads"]) {
    expect(render()).toContain('href="/signup"');
  }
});
