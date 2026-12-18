import path from "node:path";

/** Where a development server lists the English text it met on a /zh page and
 *  had no Chinese for. `bun run translate:zh` reads it. Not in the repo. */
export const ZH_MISSING_FILE = path.join(process.cwd(), "node_modules", ".cache", "omentir-zh-missing.jsonl");
