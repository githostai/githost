// The types githost serves for register.ts (mods.d.ts): they're what the code makes now, every example
// in the guide keeps to them, and a mistake is caught where it's made.
import { execFileSync, spawnSync } from "node:child_process";
import { deepStrictEqual, match, ok } from "node:assert/strict";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, it } from "node:test";

const ROOT = resolve(import.meta.dirname, "../../..");
const TSC = join(ROOT, "node_modules/.bin/tsc");
const dir = mkdtempSync(join(tmpdir(), "mods-types-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** What tsc says of `files`, each saved in a repository's .githost beside the types, as the guide says to run it. */
function said(files: Readonly<Record<string, string>>): string[] {
  const at = mkdtempSync(join(dir, "repo-"));
  mkdirSync(join(at, ".githost"));
  copyFileSync(
    join(ROOT, "apps/web/public/mods.d.ts"),
    join(at, ".githost/githost.d.ts"),
  );
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(at, ".githost", name), text);
  const r = spawnSync(
    TSC,
    [
      ..."--noEmit --strict --target es2024 --module nodenext --types".split(
        " ",
      ),
      "",
      ...Object.keys(files).map((f) => ".githost/" + f),
    ],
    { cwd: at, encoding: "utf8" },
  );
  return r.stdout.split("\n").filter((l) => l !== "");
}

void it("are what the code makes now", () => {
  execFileSync("node", ["scripts/mod-types.ts", "--check"], { cwd: ROOT });
});

void it("are kept to by every hook in the guide", () => {
  const page = readFileSync(join(ROOT, "docs/using/mods.md"), "utf8");
  const files: Record<string, string> = {};
  for (const m of page.matchAll(/^( *)```ts\n([\s\S]*?)^ *```$/gm)) {
    const code = (m[2] ?? "").replace(new RegExp("^" + (m[1] ?? ""), "gm"), "");
    const line = page.slice(0, m.index).split("\n").length + 1;
    const typed = code.includes("function register(on)")
      ? code.replace("function register(on)", "function register(on: On)")
      : /^on\(/m.test(code)
        ? `export function register(on: On) {\n${code}}\n`
        : undefined;
    if (typed !== undefined)
      files[`line-${String(line)}.ts`] =
        `import type { On } from "./githost.d.ts";\n${typed}`;
  }
  ok(Object.keys(files).length >= 10, "the guide's examples were found");
  deepStrictEqual(said(files), []);
});

void it("are kept to by every mod a repository is offered", () => {
  const folder = join(ROOT, "apps/web/src/content/mods");
  const files: Record<string, string> = {};
  for (const name of readdirSync(folder)) {
    const code = /^```ts\n([\s\S]*?)^```$/m.exec(
      readFileSync(join(folder, name), "utf8"),
    )?.[1];
    ok(code?.includes("function register(on)") === true, name);
    files[name.replace(/\.md$/, ".ts")] =
      `import type { On } from "./githost.d.ts";\n${code.replace("function register(on)", "function register(on: On)")}`;
  }
  ok(Object.keys(files).length >= 2, "the mods were found");
  deepStrictEqual(said(files), []);
});

void it("catch a mistake where it's made", () => {
  const wrong = (hook: string): string =>
    said({
      "register.ts": `import type { Register } from "./githost.d.ts";
export const register: Register = (on) => {
  ${hook}
};
`,
    }).join("\n");
  match(
    wrong(`on("issues.labeled", ($, e) => $.log(e.isue.number));`),
    /'isue' does not exist.*Did you mean 'issue'/,
  );
  match(
    wrong(`on("issues.opened", ($, e) => $.log(e.label.name));`),
    /'label' does not exist/,
  );
  // Capitals are the REST API's: a webhook's review is in lower case.
  match(
    wrong(
      `on("pull_request_review.submitted", ($, e) => { if (e.review.state === "APPROVED") $.log("yes"); });`,
    ),
    /no overlap/,
  );
  match(wrong(`on("issues.labelled", () => {});`), /"issues.labelled"/);
  match(wrong(`on("push", ($, e) => $.log(e.work));`), /'work' does not exist/);
  match(
    wrong(`on("schedule", { every: "minute" }, ($) => $.log("hi"));`),
    /"minute"/,
  );
  match(
    wrong(`on("push", { from: "anyone" }, ($) => $.log("hi"));`),
    /'from' does not exist/,
  );
  // Each action has what it names, and only that.
  deepStrictEqual(
    wrong(
      `on("issues", ($, e) => { if (e.action === "labeled") $.log(e.label.name); });
  on("push", { work: true }, ($, e) => $.log(e.work.length));`,
    ),
    "",
  );
});
