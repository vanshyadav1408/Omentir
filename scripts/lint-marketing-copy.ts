/**
 * Lint marketing copy for common AI-writing tells.
 * Usage: bun scripts/lint-marketing-copy.ts
 *
 * Strict mode (full word list): SEO data files, guides, homepage, marketing shell, blogs.
 * App screens (after login, onboarding): helper text over 100 characters fails.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..");

type Violation = {
  file: string;
  line: number;
  rule: string;
  excerpt: string;
};

const STRICT_ROOTS = [
  "src/app/comparisons",
  "src/app/features",
  "src/app/alternatives",
  "src/app/use-cases",
  "src/app/integrations",
  "src/app/guides",
  "src/app/help",
  "src/app/surveys",
  "src/app/tools",
  "src/app/security/page.tsx",
  "src/app/page.tsx",
  "src/app/new-landing",
  "src/lib/public-page-markdown.ts",
];

const STRICT_FILES = [
  "src/app/marketing-shell.tsx",
  "src/app/home-page.tsx",
  "src/app/site-messages.ts",
  "src/app/marketing-mobile-nav.tsx",
  "src/app/feature-menu.tsx",
  "src/app/hero-copy.tsx",
  "src/app/hero-cta-controls.tsx",
  "src/app/hero-product-stage.tsx",
  "src/app/home-capability-slides.tsx",
  "src/app/home-product-mock.tsx",
];

const BLOG_ROOT = "src/app/blogs";

export const BANNED_WORDS = [
  "additionally",
  "align with",
  "cutting-edge",
  "cutting edge",
  "comprehensive",
  "crucial",
  "delve",
  "empower",
  "enduring",
  "enhance",
  "fostering",
  "game-changer",
  "game changer",
  "garner",
  "intricate",
  "intricacies",
  "landscape",
  "leverage",
  "pivotal",
  "robust",
  "seamless",
  "showcase",
  "streamline",
  "supercharge",
  "testament",
  "underscore",
  "unlock",
  "vibrant",
];

export const CHATBOT_PHRASES: Array<{ id: string; pattern: RegExp }> = [
  { id: "chatbot-hope", pattern: /\bI hope this helps\b/i },
  { id: "chatbot-dive", pattern: /\blet's dive in\b/i },
  { id: "chatbot-explore", pattern: /\blet's explore\b/i },
  { id: "chatbot-break-down", pattern: /\blet's break this down\b/i },
  { id: "chatbot-need-to-know", pattern: /\bhere's what you need to know\b/i },
  { id: "chatbot-without-ado", pattern: /\bwithout further ado\b/i },
  { id: "chatbot-of-course", pattern: /^Of course!/i },
  { id: "chatbot-certainly", pattern: /^Certainly!/i },
  { id: "chatbot-great-question", pattern: /\bGreat question!/i },
  { id: "chatbot-absolutely-right", pattern: /\bYou're absolutely right\b/i },
];

export const EM_DASH = /[—–]/;
export const CURLY_QUOTES = /[\u201C\u201D\u2018\u2019]/;

function walk(dir: string, out: string[]) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walk(full, out);
      continue;
    }
    if (/\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
}

function collectFiles(): Array<{ path: string; strict: boolean }> {
  const files: Array<{ path: string; strict: boolean }> = [];

  for (const root of STRICT_ROOTS) {
    const full = join(ROOT, root);
    if (!statSync(full, { throwIfNoEntry: false })?.isDirectory()) {
      if (statSync(full, { throwIfNoEntry: false })?.isFile()) {
        files.push({ path: full, strict: true });
      }
      continue;
    }
    const found: string[] = [];
    walk(full, found);
    for (const file of found) {
      if (file.endsWith("-data.ts") || root.includes("guides") || root.includes("help") || root.includes("tools")) {
        files.push({ path: file, strict: true });
      }
    }
  }

  for (const rel of STRICT_FILES) {
    const full = join(ROOT, rel);
    if (statSync(full, { throwIfNoEntry: false })?.isFile()) {
      files.push({ path: full, strict: true });
    }
  }

  const blogDir = join(ROOT, BLOG_ROOT);
  if (statSync(blogDir, { throwIfNoEntry: false })?.isDirectory()) {
    const found: string[] = [];
    walk(blogDir, found);
    for (const file of found) {
      files.push({ path: file, strict: true });
    }
  }

  const seen = new Set<string>();
  return files.filter(({ path }) => {
    if (seen.has(path)) return false;
    seen.add(path);
    return true;
  });
}

function stripLineComment(line: string): string {
  const idx = line.indexOf("//");
  if (idx === -1) return line;
  return line.slice(0, idx);
}

function extractQuotedStrings(line: string): string[] {
  const strings: string[] = [];
  const patterns = [
    /"((?:\\.|[^"\\])*)"/g,
    /'((?:\\.|[^'\\])*)'/g,
    /`((?:\\.|[^`\\])*)`/g,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(line)) !== null) {
      strings.push(match[1] ?? "");
    }
  }
  return strings;
}

function isLikelyCopy(text: string, strict: boolean): boolean {
  if (!text.trim()) return false;
  if (strict) return true;
  if (text.includes(" ")) return true;
  return text.length >= 30;
}

function isSkippableCodeString(text: string): boolean {
  if (/^\/[a-z0-9./_-]*$/i.test(text)) return true;
  if (/^#[0-9a-f]{3,8}$/i.test(text)) return true;
  if (/^(text-|bg-|border-|hover:|flex|grid|px-|py-|mt-|mb-)/.test(text)) return true;
  if (/^[a-z0-9_-]+$/.test(text) && text.length < 40) return true;
  return false;
}

/** Isolated banned-word examples, e.g. "seamless" in a list of words to avoid. */
function isBannedWordExample(text: string): boolean {
  const trimmed = text.replace(/[.,;:!?"]+/g, "").trim().toLowerCase();
  return BANNED_WORDS.some((word) => trimmed === word);
}

/**
 * Unquoted JSX / markdown-ish prose on a line after tags, braces, and
 * quoted strings are stripped. Catches multi-line <p> bodies the quote
 * extractor misses.
 */
function extractJsxProse(line: string): string[] {
  let stripped = line
    .replace(/"(?:\\.|[^"\\])*"/g, " ")
    .replace(/'(?:\\.|[^'\\])*'/g, " ")
    .replace(/`(?:\\.|[^`\\])*`/g, " ");
  stripped = stripped.replace(/\{[^{}]*\}/g, " ");
  stripped = stripped.replace(/<[^>]+>/g, " ");
  const text = stripped.replace(/\s+/g, " ").trim();
  if (!text || !/[a-zA-Z]/.test(text)) return [];
  if (/^(import|export|const|let|var|function|return|type|interface)\b/.test(text)) {
    return [];
  }
  return [text];
}

function wordPattern(word: string): RegExp {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (word.includes(" ")) {
    return new RegExp(escaped, "i");
  }
  return new RegExp(`\\b${escaped}\\b`, "i");
}

const bannedPatterns = BANNED_WORDS.map((word) => ({
  id: `ai-word:${word}`,
  pattern: wordPattern(word),
}));

function checkString(
  text: string,
  strict: boolean,
  file: string,
  line: number,
  violations: Violation[],
) {
  if (!isLikelyCopy(text, strict) || isSkippableCodeString(text)) return;
  if (isBannedWordExample(text)) return;

  const excerpt = text.length > 80 ? `${text.slice(0, 77)}...` : text;

  if (EM_DASH.test(text)) {
    violations.push({ file, line, rule: "em-dash", excerpt });
  }
  if (CURLY_QUOTES.test(text)) {
    violations.push({ file, line, rule: "curly-quotes", excerpt });
  }

  for (const { id, pattern } of CHATBOT_PHRASES) {
    if (pattern.test(text)) {
      violations.push({ file, line, rule: id, excerpt });
    }
  }

  if (!strict) return;

  for (const { id, pattern } of bannedPatterns) {
    if (pattern.test(text)) {
      violations.push({ file, line, rule: id, excerpt });
    }
  }
}

function lintFile(path: string, strict: boolean): Violation[] {
  const rel = relative(ROOT, path);
  const content = readFileSync(path, "utf8");
  const violations: Violation[] = [];
  const lines = content.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = stripLineComment(lines[i] ?? "");
    if (/^\s*import\s/.test(line)) continue;

    for (const text of extractQuotedStrings(line)) {
      checkString(text, strict, rel, lineNo, violations);
    }

    // JSX text nodes: >Some copy here<
    const jsxText = />\s*([^<{][^<]*?)\s*</g;
    let match: RegExpExecArray | null;
    while ((match = jsxText.exec(line)) !== null) {
      const text = (match[1] ?? "").trim();
      if (text) checkString(text, strict, rel, lineNo, violations);
    }

    for (const text of extractJsxProse(line)) {
      checkString(text, strict, rel, lineNo, violations);
    }
  }

  return violations;
}

const APP_ROOTS = ["src/app/(app)", "src/app/onboarding"];
const MAX_HELPER_TEXT = 100;

/** Long helper text in the product: a description-like prop, or a paragraph of
 *  plain text. Confirm dialogs may explain what a delete does, so they are exempt. */
export function findLongHelperText(source: string): Array<{ index: number; text: string }> {
  // Blanked, not removed, so line numbers stay right.
  const content = source.replace(/<ConfirmDialog\b[\s\S]*?<\/ConfirmDialog>/g, (dialog) =>
    dialog.replace(/[^\n]/g, " "),
  );
  const patterns = [
    /\b(?:description|supportingText|subtitle|hint|blurb)(?:=|:)\s*\{?\s*["`]([^"`]+)["`]/g,
    /<p\b(?![^>]*m3-dialog-body)[^>]*>([^<{]+)/g,
  ];
  return patterns.flatMap((pattern) =>
    [...content.matchAll(pattern)]
      .map((match) => ({ index: match.index, text: (match[1] ?? "").replace(/\$\{[^}]*\}/g, "").replace(/\s+/g, " ").trim() }))
      .filter(({ text }) => text.length > MAX_HELPER_TEXT),
  );
}

function lintAppScreens(): { count: number; violations: Violation[] } {
  const files: string[] = [];
  for (const root of APP_ROOTS) walk(join(ROOT, root), files);
  // A page.tsx description is search metadata, not text on the screen.
  const screens = files.filter((file) => file.endsWith(".tsx") && !file.endsWith("/page.tsx"));
  const violations = screens.flatMap((path) => {
    const content = readFileSync(path, "utf8");
    return findLongHelperText(content).map(({ index, text }) => ({
      file: relative(ROOT, path),
      line: content.slice(0, index).split("\n").length,
      rule: "too-much-text",
      excerpt: `${text.slice(0, 77)}...`,
    }));
  });
  return { count: screens.length, violations };
}

function main() {
  const files = collectFiles();
  const app = lintAppScreens();
  const violations = [
    ...files.flatMap(({ path, strict }) => lintFile(path, strict)),
    ...app.violations,
  ];

  if (violations.length === 0) {
    console.log(`lint:copy OK (${files.length + app.count} files)`);
    return;
  }

  console.error(`lint:copy found ${violations.length} issue(s):\n`);
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.excerpt}`);
  }
  process.exit(1);
}

// Other scripts import the word lists above, so only run when executed.
if (import.meta.main) main();
