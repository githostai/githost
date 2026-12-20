// The record aspect's routes, within the repository's object `r<repoId>`: reads of what the
// record pass keeps (record-ops.ts). can() once (one subrequest), then fixed local reads.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  type Route,
  service,
} from "@githost/lib/route-table";

/** The fronts' reads (api's REST record, mcp's `record` tool, web's pages) on the caller's seal. */
const read = [anonymous, principal, job, service(FRONTS, "collab")];
const RECORD_ROUTES: readonly Route[] = [
  {
    aspect: "record",
    method: "GET",
    path: "/record",
    accepts: read,
    subrequests: 1,
    summary:
      "The repository's record (contents:read): the root's page, or ?project=<path>'s: its status document, plan, sub-projects (most recently active first, ≤100), notes, for-you lines, and (the root) branches and activity. `pending` until the first pass. Record.Summary.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/transcripts",
    accepts: [service(["auth"], "session")],
    subrequests: 0,
    summary:
      "How sessions with a goal here keep their transcripts (`transcripts:`, `transcripts_days:` in .githost/config, as the last pass read it): {days, error}: 0 for none, null for the default, and why the config didn't parse, if it didn't. auth asks as it starts a session. Record.Transcripts.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/guide",
    accepts: [service(["auth"], "session")],
    subrequests: 3,
    summary:
      "?role=: the guide a session in that role runs with, as the caller it acts for may read it (contents:read, 1): the role's file, githost's own section, then AGENTS.md with its imports (CLAUDE.md where there's none, or beside it), at the default branch's tip (the engine's blobs ≤ 2). 422 no-role when there's no such file. Record.Guide.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/guide/check",
    accepts: [service(["auth"], "session")],
    subrequests: 1,
    summary:
      "?role=: whether a start may read that role's guide, as the caller it acts for (contents:read, 1), with no file read: the role's name, a default branch with commits, and a config that parses. auth asks it on the starter's seal before it records a start, and reads the guide itself from the start's queue (GET /record/guide). 204, or 422 no-role saying why.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/roles",
    accepts: read,
    subrequests: 3,
    summary:
      "The roles a start could name here (contents:read, 1): the roles folder's Markdown files at the default branch's tip, by name, ≤50, each with the `model` and `effort` its front matter names and `wrong`, why a start in it would be refused (the engine's tree and blobs, 2). None where there's no folder, or no commit. 422 for a config that doesn't parse. Record.Roles.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/devcontainer",
    accepts: [service(["auth"], "session")],
    subrequests: 5,
    summary:
      "?agent=&agentOwner=&path=: what a codespace's start takes from the repository's devcontainer.json at the default branch's tip, as the caller it acts for and the agent that starts may both read it (contents:read, 1 each): .devcontainer/devcontainer.json, else .devcontainer.json, else the first .devcontainer/<name>/devcontainer.json by name, or `path` (the engine's blobs and tree ≤ 3). lib's DevcontainerStart: the job's `devcontainer`, the size its hostRequirements ask, and the image; a broken file answers a recovery config saying why, and so does any file where the agent's owner doesn't own the repository or it's a fork, since its commands would run with the agent's access. null when there's none. 422 when `path` isn't one Codespaces reads, or isn't there.",
  },
  {
    aspect: "record",
    method: "GET",
    path: "/record/projects",
    accepts: read,
    subrequests: 1,
    summary:
      "The projects (contents:read) at and below ?under=<path> (the root: every one, itself first), by path after ?after=<path>, ≤100, each with how many are below it; `next` the cursor, `truncated` when the pass stopped at its cap. 404 for an unknown `under`. Record.ProjectList.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "record",
    method: "POST",
    path: "/record/projects",
    // The fronts' writes (api's POST …/projects, the web's New project) on the caller's seal.
    accepts: [principal, job, service(FRONTS, "collab")],
    subrequests: 13,
    summary:
      "{name, parent?}: a new project, <parent>/<slug(name)>/<status file> holding \"# <name>\", one commit by the caller on the default branch's tip (commits-ops.ts commitFiles: contents:write there, path grants, the plan). 201 Record.ProjectMade; 409 no commits yet, or a status file already there; 422 the name, the parent, or status files turned off. can() 1, then commitFiles' own ≤12.",
  },
];

export { RECORD_ROUTES };
