// What a package's own tests measured, as ceilings to declare: reads the `ROWS ` lines a Workers-pool
// suite prints when run with GITHOST_ROW_METER=1 (lib test/workerd/rows-collect.ts) and prints what
// ROWS_CEILINGS=1 would for a system suite (rows.ts suggestCeilings), for the uses that still declare
// none, or for every use with --all.
//
//   GITHOST_ROW_METER=1 pnpm --filter @githost/auth exec vitest run --silent=false > auth.log
//   node tests/system/rows-from-units.ts auth.log [more.log ...] [--all]
//
// A test sets up what it needs by hand, so a use's most is what the tests made it do: one measured
// on a test with a single item says nothing of how it grows. Measure that at two sizes, as #220 asks.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { suggestCeilings, useOf, type Use } from "./rows.ts";

const args = process.argv.slice(2);
const all = args.includes("--all");
const logs = args.filter((a) => a !== "--all");
if (logs.length === 0) {
  console.error(
    "usage: node tests/system/rows-from-units.ts <log> [<log> ...] [--all]",
  );
  process.exit(2);
}

const uses: Use[] = [];
for (const log of logs)
  for (const line of readFileSync(log, "utf8").split("\n")) {
    const at = line.indexOf("ROWS [");
    if (at < 0) continue;
    const spans: unknown = JSON.parse(line.slice(at + "ROWS ".length));
    if (!Array.isArray(spans)) continue;
    for (const span of spans) {
      if (typeof span !== "object" || span === null) continue;
      uses.push(useOf((name) => Reflect.get(span, "rows." + name) as unknown));
    }
  }

const undeclared = new Set<string>();
for (const app of ["auth", "repo", "engine", "mcp"]) {
  const listed: unknown = JSON.parse(
    readFileSync(
      join(import.meta.dirname, "../../apps", app, "test/rows-undeclared.json"),
      "utf8",
    ),
  );
  if (Array.isArray(listed))
    for (const l of listed) if (typeof l === "string") undeclared.add(l);
}

// As a system suite's: an object's first invocation wakes it and one that migrates is paid once.
const awake = uses.filter((u) => !u.first && !u.migrated);
const lines = suggestCeilings(awake).filter(
  (l) => all || undeclared.has(l.slice(0, l.indexOf(": rows:"))),
);
console.log(lines.join("\n"));
console.log(
  `${String(lines.length)} uses from ${String(uses.length)} invocations${all ? "" : ", of those still undeclared"}`,
);
