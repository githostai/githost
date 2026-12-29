// How a githost served here fetches a project from GitHub (githost#1180). Deployed, the engine's Container has its calls
// to github.com sent to the engine Worker's GithubFetchDoor (apps/engine/src/github-door.ts), with whose fetch it is. No
// Container runs here, so the native engine calls this entrypoint instead, on a direct socket (scripts/serve-system.ts),
// at `/r<repository>/<job>/<owner>/<name>.git/…`, and it hands the call to that same door, as github.com's.
//
// It's in a module served in place of the engine Worker's main one, so nothing deployed holds it. Whoever finds its port
// on this machine gets what the door gives: it asks the repository whether that very fetch is going on.
import type { Project } from "./workers.ts";

const MAIN = "github-door-main.js";
/** The entrypoint, for the direct socket. */
const ENTRYPOINT = "GithubDoorServed";

function wrapped(main: string): { name: string; contents: string } {
  const from = JSON.stringify("./" + main);
  return {
    name: MAIN,
    contents: `
import { WorkerEntrypoint } from "cloudflare:workers";
export * from ${from};
export { default } from ${from};
export class ${ENTRYPOINT} extends WorkerEntrypoint {
  async fetch(request) {
    const url = new URL(request.url);
    const [, repo, jobId, rest] = /^\\/r(\\d+)\\/([^/]+)(\\/.*)$/.exec(url.pathname) ?? [];
    if (rest === undefined) return new Response("Not found", { status: 404 });
    const door = this.ctx.exports.GithubFetchDoor({ props: { repoId: Number(repo), jobId } });
    return await door.fetch(new Request("http://github.com" + rest + url.search, request));
  }
}
`,
  };
}

/** The engine's Worker `p`, with the entrypoint beside its own. */
const withGithubDoor = (p: Project): Project => ({ ...p, around: wrapped });

export { ENTRYPOINT, withGithubDoor };
