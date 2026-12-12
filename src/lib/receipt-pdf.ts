// One-page PDF receipt, written by hand so a download needs no PDF library.
// Uses the built-in Helvetica fonts (WinAnsi encoding) and keeps every byte
// ASCII, so string offsets are byte offsets in the xref table.

export type ReceiptPdf = {
  documentTitle: string;
  issuer: string;
  title: string;
  details: Array<[string, string]>;
  billedTo: string[];
  items: Array<[string, string]>;
  totals: Array<{ label: string; amount: string; strong?: boolean }>;
  notes: string[];
};

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const LEFT = 56;
const RIGHT = PAGE_WIDTH - 56;

// Advance widths (1/1000 em) of ASCII 32-126 from the standard Helvetica AFMs.
const HELVETICA = widths(
  "278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584",
);
const HELVETICA_BOLD = widths(
  "278 333 474 556 556 889 722 238 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 333 333 584 584 584 611 975 722 722 722 722 667 611 778 722 278 556 722 611 833 722 778 667 778 722 667 611 722 667 944 667 667 611 333 278 333 584 556 333 556 611 556 611 556 333 611 611 278 278 556 278 889 611 611 611 611 389 556 333 611 556 778 556 556 500 389 280 389 584",
);

function widths(list: string) {
  return list.split(" ").map(Number);
}

// Windows-1252 code points outside Latin-1 that a receipt can plausibly hold.
const CP1252: Record<string, number> = {
  "€": 0x80,
  "…": 0x85,
  "‘": 0x91,
  "’": 0x92,
  "“": 0x93,
  "”": 0x94,
  "•": 0x95,
  "–": 0x96,
};

// Letters with no Unicode decomposition, so NFD cannot fold them.
const FOLD: Record<string, string> = { "Ł": "L", "ł": "l", "Đ": "D", "đ": "d", "ı": "i" };

/** Text as WinAnsi codes. Accents outside the set fall back to the base letter, anything else to "?". */
export function winAnsiCodes(text: string) {
  const codes: number[] = [];
  for (const char of text.normalize("NFC")) {
    const code = char.codePointAt(0) ?? 0x3f;
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) codes.push(code);
    else if (CP1252[char]) codes.push(CP1252[char]);
    else {
      const base = FOLD[char] || char.normalize("NFD").replace(/[̀-ͯ]/g, "");
      const baseCode = base.length === 1 ? base.charCodeAt(0) : 0;
      codes.push(baseCode >= 0x20 && baseCode <= 0x7e ? baseCode : 0x3f);
    }
  }
  return codes;
}

function pdfString(text: string) {
  let out = "(";
  for (const code of winAnsiCodes(text)) {
    if (code === 0x28 || code === 0x29 || code === 0x5c) out += `\\${String.fromCharCode(code)}`;
    else if (code > 0x7e) out += `\\${code.toString(8).padStart(3, "0")}`;
    else out += String.fromCharCode(code);
  }
  return `${out})`;
}

export function textWidth(text: string, size: number, bold = false) {
  const table = bold ? HELVETICA_BOLD : HELVETICA;
  const units = winAnsiCodes(text).reduce(
    (sum, code) => sum + (code >= 32 && code <= 126 ? table[code - 32] : 556),
    0,
  );
  return (units * size) / 1000;
}

function wrap(text: string, size: number, maxWidth: number, bold = false) {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && textWidth(next, size, bold) > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function fixed(value: number) {
  return Number(value.toFixed(2)).toString();
}

export function receiptPdf(receipt: ReceiptPdf): Uint8Array {
  const ops: string[] = [];
  const text = (value: string, x: number, y: number, size: number, opts: { bold?: boolean; gray?: number } = {}) => {
    ops.push(
      `BT /${opts.bold ? "F2" : "F1"} ${size} Tf ${fixed(opts.gray ?? 0)} g ${fixed(x)} ${fixed(y)} Td ${pdfString(value)} Tj ET`,
    );
  };
  const textRight = (value: string, y: number, size: number, opts: { bold?: boolean; gray?: number } = {}) =>
    text(value, RIGHT - textWidth(value, size, opts.bold), y, size, opts);
  const rule = (y: number) => ops.push(`0.85 g ${fixed(LEFT)} ${fixed(y)} ${fixed(RIGHT - LEFT)} 0.6 re f`);

  let y = PAGE_HEIGHT - 72;
  text(receipt.issuer, LEFT, y, 12, { bold: true, gray: 0.35 });
  y -= 30;
  text(receipt.title, LEFT, y, 24, { bold: true });
  y -= 36;

  for (const [label, value] of receipt.details) {
    text(label, LEFT, y, 10, { gray: 0.42 });
    text(value, LEFT + 120, y, 10);
    y -= 17;
  }

  if (receipt.billedTo.length) {
    y -= 14;
    text("Billed to", LEFT, y, 10, { bold: true });
    y -= 16;
    for (const line of receipt.billedTo) {
      for (const part of wrap(line, 10, RIGHT - LEFT)) {
        text(part, LEFT, y, 10);
        y -= 14;
      }
    }
  }

  y -= 22;
  text("Description", LEFT, y, 9, { gray: 0.42 });
  textRight("Amount", y, 9, { gray: 0.42 });
  y -= 8;
  rule(y);
  y -= 18;
  for (const [description, amount] of receipt.items) {
    textRight(amount, y, 11);
    for (const part of wrap(description, 11, RIGHT - LEFT - 120)) {
      text(part, LEFT, y, 11);
      y -= 15;
    }
    y -= 4;
  }
  rule(y + 6);
  y -= 14;
  for (const row of receipt.totals) {
    text(row.label, LEFT + 260, y, row.strong ? 11 : 10, { bold: row.strong, gray: row.strong ? 0 : 0.42 });
    textRight(row.amount, y, row.strong ? 11 : 10, { bold: row.strong });
    y -= row.strong ? 20 : 17;
  }

  y -= 24;
  for (const note of receipt.notes) {
    for (const part of wrap(note, 9, RIGHT - LEFT)) {
      text(part, LEFT, y, 9, { gray: 0.42 });
      y -= 13;
    }
  }

  const stream = ops.join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    `<< /Title ${pdfString(receipt.documentTitle)} /Producer (Omentir) >>`,
  ];

  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${objects.length} 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}
