// The starts aspect's routes, within the repository's object `r<repoId>`: what auth reads as it
// starts a session toward this repository. can() once (one subrequest), then git at the default
// branch's tip.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  type Route,
  service,
} from "@githost/lib/route-table";

/** A program's start, acting for whoever pressed it (repo/program.ts). */
const PROGRAM = service(["auth"], "program");

const STARTS_ROUTES: readonly Route[] = [
  {
    aspect: "starts",
    method: "GET",
    path: "/starts/transcripts",
    accepts: [service(["auth"], "session")],
    subrequests: 3,
    summary:
      "?owner=&chain=: whether the agent the claim acts for may read the repository now, with its owner and its chain as auth records them (contents:read, ≤2): `opens`, false saying nothing else. And how sessions with a goal here keep their transcripts (`transcripts:`, `transcripts_days:` in .githost/config at the default branch's tip, the engine's config 1): {opens, days, error}: 0 for none, null for the default, and why the config didn't parse, if it didn't. auth asks as it starts a session. Starts.Transcripts.",
    // Rows: 2 R / 0 W beside one branch and beside 300 (the default branch's ref, and the engine's grant) (starts.test.ts), with room.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "starts",
    method: "GET",
    path: "/starts/guide",
    accepts: [service(["auth"], "session")],
    subrequests: 4,
    summary:
      "?role=: the guide a session in that role runs with, as the caller it acts for may read it (contents:read, 1): the role's file (in the roles folder .githost/config names, the engine's config 1), githost's own section, then AGENTS.md with its imports, at the default branch's tip (the engine's blobs ≤ 2). 422 no-role when there's no such file. Starts.Guide.",
    // Rows: 1 R / 0 W beside one branch and beside 300, can() at the Tenant besides (starts.test.ts), with room.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "starts",
    method: "GET",
    path: "/starts/guide/check",
    accepts: [service(["auth"], "session")],
    subrequests: 2,
    summary:
      "?role=: whether a start may read that role's guide, as the caller it acts for (contents:read, 1), with no role's file read: the role's name, a default branch with commits, and a .githost/config that parses there (the engine's config, 1). auth asks it on the starter's seal before it records a start, and reads the guide itself from the start's queue (GET /starts/guide). 204, or 422 no-role saying why.",
    // Rows: 1 R / 0 W beside one branch and beside 300, can() at the Tenant besides (starts.test.ts), with room.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "starts",
    method: "GET",
    path: "/starts/unasked",
    accepts: [service(["auth"], "session")],
    subrequests: 9,
    summary:
      "?owner=&chain=&path=: what of the repository's own runs with nobody asked, for an agent that starts in it: {devcontainer, stranger}. `devcontainer`, what a codespace's start takes from the repository's devcontainer.json at the default branch's tip, for the agent the claim acts for, as it may read it now with its owner and its chain as auth records them (contents:read, 1): .devcontainer/devcontainer.json, else .devcontainer.json, else the first .devcontainer/<name>/devcontainer.json by name, or `path` (the engine's blobs and tree ≤ 3). lib's DevcontainerStart: the job's `devcontainer`, the size its hostRequirements ask, and the image; a broken file answers a recovery config saying why, and so does any file that came from somebody the agent's owner isn't with, since its commands would run with the agent's access: the repository's account, and for a fork those of its parent and of the first of them all, are each the agent's owner or an organization its owner is in now (the directory's primary, 1, for a fork; each such organization's members/which, ≤3). So does one another agent made, while it's still that agent's own (the owner's Tenant, 1). null when there's none. `stranger` is whose files those are, `other`, `fork` or `agent`, or null for nobody's, with or without a devcontainer.json: the repository's Claude Code settings are used by the same rule (githost#942). 422 when `path` isn't one Codespaces reads, or isn't there.",
    // Rows: 1 R / 0 W beside one branch and beside 300, and at most 4 for a named config's three engine calls (each grant reads the live packs, which pack upkeep bounds) (starts.test.ts), with room.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "starts",
    method: "GET",
    path: "/starts/devcontainer",
    accepts: [service(["auth"], "session")],
    subrequests: 9,
    summary:
      "GET /starts/unasked's `devcontainer` alone, as auth's last release asks for it. It goes in 61.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "starts",
    method: "GET",
    path: "/starts/wiki",
    accepts: [service(["auth"], "session")],
    subrequests: 2,
    summary:
      "?owner=&chain=: in a wiki, what a start is told of it, for the agent the claim acts for, as it may read it now with its owner and its chain as auth records them (contents:read, 1; the wiki asks its repository what it is now, 1): {bytes}, what its packs come to, or null when it has no pages. Never the engine's to answer: a start waits on it. 422 in a repository that isn't a wiki. Starts.WikiThere.",
    // Rows: its branch, what its index is whole at, one page, and the live packs, which pack upkeep bounds (starts.test.ts), with room.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "starts",
    method: "GET",
    path: "/starts/setup",
    // auth's, as the person whose codespace it is.
    accepts: [principal],
    subrequests: 4,
    summary:
      "?commit=&path=: the setup in the repository's devcontainer.json at that commit, for whoever may read the code (contents:read, 1), found and read as GET /starts/unasked does (the engine's blobs and tree ≤ 3), with nothing withheld: a person who makes a codespace of their own says whether to run it. null when there's none. 422 for what isn't a commit's id, or a `path` that isn't there.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "starts",
    method: "GET",
    path: "/starts/roles",
    // The web's start form, on the viewer's seal.
    accepts: [anonymous, principal, job, service(FRONTS, "collab")],
    subrequests: 4,
    summary:
      "The roles a start could name here (contents:read, 1): the Markdown files of the roles folder .githost/config names, at the default branch's tip, by name, ≤50, each with the `model` and `effort` its front matter names and `wrong`, why a start in it would be refused (the engine's config, tree and blobs, 3). None where there's no folder, or no commit. 422 for a config that doesn't parse. Starts.Roles.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "starts",
    method: "POST",
    path: "/starts/pull",
    accepts: [PROGRAM],
    movesRoots: true,
    subrequests: 14,
    summary:
      "{branch, title, body, message, edits}: a program's files as a pull request into the default branch, in the name of the person the claim acts for (contents:write on the branch 1, pulls:write 1), where that branch takes changes no other way (githost/program#493). `branch` is the start's own, githost/start-<id>: the files are committed there as POST /commits does, new from the default branch, and asked again, only what isn't there yet is made. 201 with Starts.PullMade.",
    rows: { read: 300, written: 90 },
  },
  {
    aspect: "starts",
    method: "GET",
    path: "/starts/pull/:number(\\d+)",
    accepts: [PROGRAM],
    subrequests: 4,
    summary:
      "?role=: how that pull request stands, as the person the claim acts for may read it (pulls:read, 1): open; closed, and by whom (1); or merged, with its commit and why a start in the role would be refused at the default branch's tip, if it would (contents:read 1, the engine's config and the role's file, 2). Starts.PullStands.",
    rows: { read: 30, written: 0 },
  },
];

export { STARTS_ROUTES };
