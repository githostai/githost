// Takes a walk's pictures out of its log (its `SHOT <name> <part>` lines): node tests/ui/walk-pictures.ts <log> <out dir>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [, , log = "", out = ""] = process.argv;
mkdirSync(out, { recursive: true });
const parts = new Map<string, string[]>();
for (const l of readFileSync(log, "utf8").split("\n")) {
  const m = /SHOT ([\w.-]+) (\S+)\s*$/.exec(l);
  if (m !== null) parts.set(m[1]!, [...(parts.get(m[1]!) ?? []), m[2]!]);
}
for (const [name, b] of parts)
  writeFileSync(join(out, name + ".webp"), Buffer.from(b.join(""), "base64"));
console.log([...parts.keys()].join("\n"));
