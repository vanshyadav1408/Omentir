import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const script = readFileSync(join(root, "production-build.sh"), "utf8");
const nextConfig = readFileSync(join(root, "next.config.ts"), "utf8");
const deployWorkflow = readFileSync(join(root, ".github/workflows/deploy-production.yml"), "utf8");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  scripts: { postinstall: string };
};
const tsconfig = JSON.parse(readFileSync(join(root, "tsconfig.json"), "utf8")) as {
  exclude: string[];
};

describe("production VPS build", () => {
  test("drops stale Next typegen on the VPS so deleting a route cannot fail tsc against the live .next", () => {
    // Production keeps compiled output across deploys. The previous
    // `.next/types/validator.ts` still imported /contact after that page was
    // removed, and VPS tsc failed before the sidecar compile could start.
    expect(pkg.scripts.postinstall).toContain(".next/types");
    expect(script).toContain("rm -rf .next/types .next/dev/types");
    expect(tsconfig.exclude).toContain(".next/types/validator.ts");
  });

  test("ships the file the LinkedIn sign-in browser needs to start", () => {
    // Without it playwright-core fails to load in the standalone build that
    // Docker runs, and nobody can sign in to LinkedIn with a password.
    expect(nextConfig).toContain("./node_modules/playwright-core/browsers.json");
  });

  test("keeps the live process up until a CI-prebuilt .next is ready to swap", () => {
    // 2b6d2eb still compiled on the box because GH_TOKEN never arrived, then
    // SIGKILLed at "Generating static pages using 1 worker (0/52)" with PM2
    // already stopped. Unpack first; only then stop the live process.
    const vpsBranch = (script.split("if [ -f .env.production ]")[1] ?? "").split("\nbun --bun next build\n")[0] ?? "";
    expect(vpsBranch.split("cutover_incoming")[0] ?? "").not.toMatch(/\bpm2\s+stop\b/);
    expect(script).toContain("pm2 stop omentir");
    expect(script).toContain('INCOMING=".next-incoming"');
    expect(nextConfig).toMatch(/distDir:\s*process\.env\.NEXT_DIST_DIR/);
  });

  test("installs a public CI-prebuilt .next on the VPS so the box never runs next build", () => {
    // The SSH wrapper drops GH_TOKEN. The repo is public, so verify publishes
    // next-build.tgz as release vps-next-$SHA and the VPS curls that URL.
    const vpsBranch = (script.split("if [ -f .env.production ]")[1] ?? "").split("\nbun --bun next build\n")[0] ?? "";
    expect(vpsBranch).not.toContain("bun --bun next build");
    expect(script).toContain("install_ci_prebuilt_next");
    expect(script).toContain("releases/download/vps-next-");
    expect(script).toContain("SSH_ORIGINAL_COMMAND");
    expect(script).toContain("CI-prebuilt .next is required because this VPS cannot next build.");
  });

  test("puts the page content CI downloaded where the live server reads it, before the old one stops", () => {
    // The content is in Sanity, not in the repo, so the VPS checkout has none.
    // Without this copy a restarted server starts with no pages and shows them
    // only if Sanity answers its first check.
    const cutover = script.split("cutover_incoming() {")[1] ?? "";
    expect(cutover).toContain('install_cms_content "$INCOMING"');
    expect(cutover.indexOf("install_cms_content")).toBeLessThan(cutover.indexOf("pm2 stop omentir"));
    // The copy travels inside the prebuilt .next, and only exists if the
    // deploy downloaded it. A failed download must stop the deploy.
    expect(nextConfig).toContain("./content/cms/**/*.json");
    expect(deployWorkflow).toContain("run: bun scripts/export-cms.ts || (sleep 30 && bun scripts/export-cms.ts)\n");
  });

  test("keeps server action IDs the same across deploys so open tabs can still save and send", () => {
    // Without a fixed key Next salts the IDs with a random one per clean build,
    // and every tab opened before a deploy gets "Server Action was not found".
    expect(deployWorkflow).toMatch(/NEXT_SERVER_ACTIONS_ENCRYPTION_KEY="\$key" bun run build/);
  });

  test("captures nothing with the public server action key", () => {
    // The fixed key is readable in this repo. Inline actions and "use cache"
    // encrypt captured values with it, so they need a real secret key first.
    const offenders = [...new Bun.Glob("**/*.{ts,tsx}").scanSync(join(root, "src"))].filter((file) => {
      const source = readFileSync(join(root, "src", file), "utf8");
      return /^[ \t]+["']use server["']|^[ \t]*["']use cache/m.test(source);
    });
    expect(offenders).toEqual([]);
  });
});
