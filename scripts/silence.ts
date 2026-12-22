// A served githost whose objects can be made to stop answering (githost#787), as the storage under one now and then
// does on Cloudflare for a few minutes. Start it with GITHOST_SILENCE=<a file> (scripts/serve-system.ts, or
// scripts/look.ts, whose walks can read the same variable), then name the silent ones in that file, each a class
// and its object's name:
//   ["RepoDomain 1001", "AccountDomain 2"]
// Their calls wait, and are answered once the file no longer names them. Nothing in githost's own code knows of it:
// each Worker is served through a module that wraps its classes, which ask here before they answer.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { fetch as miniflareFetch, Response } from "miniflare";
import type { Outbound, Project } from "./workers.ts";

/** A reserved name (RFC 2606): nothing real answers there. */
const HOST = "silence.test";
const MAIN = "silence-main.js";
/** How often a silent object asks whether it may answer. */
const EACH_MS = 250;

/** Its classes that can be silent, by app. */
const CLASSES: Readonly<Record<string, readonly string[]>> = {
  auth: ["AccountDomain"],
  repo: ["InboxDomain", "ProjectDomain", "RepoDomain", "TenantDomain"],
};

/** The module served in place of `main`: the same exports, those classes wrapped. */
function wrapped(
  app: string,
  main: string,
): { name: string; contents: string } {
  const from = JSON.stringify("./" + main);
  return {
    name: MAIN,
    contents: [
      `import * as main from ${from};`,
      `export * from ${from};`,
      `export { default } from ${from};`,
      `const silent = async (who) =>`,
      `  (await fetch("https://${HOST}/?who=" + encodeURIComponent(who))).status === 503;`,
      `const answers = async (who) => {`,
      `  while (await silent(who)) await new Promise((r) => setTimeout(r, ${String(EACH_MS)}));`,
      `};`,
      ...(CLASSES[app] ?? []).map(
        (c) =>
          `export class ${c} extends main.${c} {\n` +
          `  async fetch(request) {\n` +
          `    await answers("${c} " + this.ctx.id.name);\n` +
          `    return await super.fetch(request);\n` +
          `  }\n}`,
      ),
    ].join("\n"),
  };
}

/** Whether `file` names `who`: none do where there's no file. */
function names(file: string, who: string | null): boolean {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return false;
  }
  const listed: unknown = JSON.parse(text);
  return Array.isArray(listed) && listed.includes(who);
}

/** `next`, after the wrapped classes' own question. */
const outboundWith =
  (file: string, next: Outbound): Outbound =>
  async (request) => {
    const url = new URL(request.url);
    return url.hostname === HOST
      ? new Response(null, {
          status: names(file, url.searchParams.get("who")) ? 503 : 204,
        })
      : await next(request);
  };

/** `p`, its classes silent while `file` names them; as it is for an app with none, or no file. */
function silenceable(p: Project, file: string | undefined): Project {
  const app = basename(p.dir);
  if (file === undefined || file === "" || CLASSES[app] === undefined) return p;
  return {
    ...p,
    around: (main) => wrapped(app, main),
    outbound: outboundWith(file, p.outbound ?? miniflareFetch),
  };
}

export { silenceable };
