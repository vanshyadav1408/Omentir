import { expect, test } from "bun:test";
import { findLongHelperText } from "./lint-marketing-copy";

const LONG =
  "Control how aggressively your agents and campaigns reach out. The daily invite and message limits apply to each account.";

// The app kept filling up with explainer lines, in props and in plain paragraphs.
test("flags long helper text in a prop and in a paragraph", () => {
  expect(findLongHelperText(`<SectionHeader description="${LONG}" />`)).toHaveLength(1);
  expect(findLongHelperText(`<p className="text-xs">\n  ${LONG}\n</p>`)).toHaveLength(1);
});

// A delete confirmation must be free to say what will be lost.
test("allows short helper text and dialog bodies", () => {
  expect(findLongHelperText('<SectionHeader description="Daily limits apply to each LinkedIn account." />')).toHaveLength(0);
  expect(findLongHelperText(`<p className="m3-dialog-body">${LONG}</p>`)).toHaveLength(0);
  expect(findLongHelperText(`<ConfirmDialog title="Delete?"><p>${LONG}</p></ConfirmDialog>`)).toHaveLength(0);
});
