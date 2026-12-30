// A stand-in as a Worker with judged.ts in front of it, which holds each call to the real service's routes.
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { deepStrictEqual } from "node:assert/strict";
import type { Miniflare } from "miniflare";
import type { Tables } from "./judged.ts";

/** A file here as the Worker runs it, its types stripped. */
export const read = (name: string): string =>
  stripTypeScriptTypes(readFileSync(join(import.meta.dirname, name), "utf8"));

/** Where the Worker says which calls would be refused. */
const REFUSED = "/judged/refused";

/**
 * `file` as a Worker's modules, its objects and its service each behind judged.ts. `beside` are the other modules, by
 * name, and `more` is what else the entry exports.
 */
export function judgedManifest(
  file: string,
  tables: Tables,
  beside: Readonly<Record<string, string>> = {},
  more = "",
) {
  const objects = Object.keys(tables).filter((name) => name !== "service");
  const entry = `import service, * as mock from "./${file}";
import { judge, refused } from "./judged.ts";
const tables = ${JSON.stringify(tables)};
${objects
  .map(
    (name) => `export class ${name} extends mock.${name} {
  fetch(request) {
    judge(tables, "${name}", request);
    return super.fetch(request);
  }
}`,
  )
  .join("\n")}
${more}
export default {
  ...service,
  fetch(request, env, ctx) {
    if (new URL(request.url).pathname === "${REFUSED}") return Response.json(refused());
    judge(tables, "service", request);
    return service.fetch(request, env, ctx);
  },
};
`;
  const module = (contents: string) => ({ type: "esm" as const, contents });
  return {
    mainModule: "judged-entry.js",
    modules: {
      "judged-entry.js": module(entry),
      [file]: module(read(file)),
      "judged.ts": module(read("judged.ts")),
      ...Object.fromEntries(
        Object.entries(beside).map(([name, text]) => [name, module(text)]),
      ),
    },
  };
}

/** Fails, naming them, if web made any call that auth or repo would refuse. */
export async function noneRefused(mf: Miniflare): Promise<void> {
  const by = await Promise.all(
    ["githost-auth", "githost-repo"].map(async (name) => {
      const worker = await mf.getWorker(name);
      return await (await worker.fetch("https://stand-in" + REFUSED)).json();
    }),
  );
  deepStrictEqual(by.flat(), [], "calls auth or repo would refuse");
}
