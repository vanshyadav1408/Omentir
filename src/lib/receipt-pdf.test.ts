import { describe, expect, test } from "bun:test";
import { receiptPdf, textWidth, winAnsiCodes, type ReceiptPdf } from "./receipt-pdf";

const RECEIPT: ReceiptPdf = {
  documentTitle: "Omentir receipt pay_1",
  issuer: "Omentir",
  title: "Receipt",
  details: [
    ["Receipt number", "pay_1"],
    ["Date", "December 11, 2026"],
  ],
  billedTo: ["Łukasz (Acme) Ünal", "buyer@example.com"],
  items: [["Pro · New subscription", "$49.00"]],
  totals: [{ label: "Total", amount: "$49.00", strong: true }],
  notes: ["Payments to Omentir are processed by Whop."],
};

function decode(bytes: Uint8Array) {
  return new TextDecoder("latin1").decode(bytes);
}

describe("receiptPdf", () => {
  // Viewers locate objects through the xref byte offsets. One wrong offset
  // and Preview or Acrobat reports the file as damaged.
  test("every xref offset points at the start of its object", () => {
    const pdf = decode(receiptPdf(RECEIPT));
    const xrefAt = Number(pdf.match(/startxref\n(\d+)/)?.[1]);
    expect(pdf.slice(xrefAt, xrefAt + 4)).toBe("xref");
    const entries = pdf.slice(xrefAt).match(/^\d{10} 00000 n $/gm) || [];
    expect(entries.length).toBe(7);
    entries.forEach((entry, index) => {
      const offset = Number(entry.slice(0, 10));
      expect(pdf.slice(offset).startsWith(`${index + 1} 0 obj`)).toBe(true);
    });
  });

  test("the content stream length matches the declared /Length", () => {
    const pdf = decode(receiptPdf(RECEIPT));
    const declared = Number(pdf.match(/\/Length (\d+)/)?.[1]);
    const stream = pdf.match(/stream\n([\s\S]*?)\nendstream/)?.[1] ?? "";
    expect(stream.length).toBe(declared);
  });

  // A name with parentheses or letters outside Latin-1 must not end the PDF
  // string early or emit bytes the length math does not count.
  test("keeps every byte ASCII and escapes parentheses in names", () => {
    const bytes = receiptPdf(RECEIPT);
    expect(bytes.every((byte) => byte < 0x80)).toBe(true);
    expect(decode(bytes)).toContain("(Lukasz \\(Acme\\) \\334nal)");
  });
});

describe("winAnsiCodes", () => {
  test("keeps Latin-1 letters, folds other accents to the base letter", () => {
    expect(winAnsiCodes("Ü")).toEqual([0xdc]);
    expect(winAnsiCodes("Ł")).toEqual([0x4c]);
    expect(winAnsiCodes("€")).toEqual([0x80]);
    expect(winAnsiCodes("₹")).toEqual([0x3f]);
  });
});

describe("textWidth", () => {
  test("uses Helvetica metrics so amounts line up on the right edge", () => {
    // Digits are 556 units, "$" 556, "." 278 in both weights.
    expect(textWidth("$49.00", 10)).toBeCloseTo(((556 * 5 + 278) * 10) / 1000, 5);
    expect(textWidth("$49.00", 10, true)).toBeCloseTo(textWidth("$49.00", 10), 5);
  });
});
