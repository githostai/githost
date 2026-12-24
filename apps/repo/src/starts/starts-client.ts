// The starts aspect's typed client (backend-client): one function per route in starts-routes.ts,
// each one call to `r<repoId>`, on issues-client.ts's callRepo.
import type { DevcontainerStart, RunsUnasked } from "@githost/lib/devcontainer";
import { HttpError } from "@githost/lib/http-error";
import type { Older } from "@githost/lib/older";
import { queryString as query } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Starts from "./starts.ts";

/**
 * `GET /starts/transcripts`: whether the agent the claim acts for can read the repository, and how sessions with a goal
 * here keep their transcripts (auth's).
 */
async function readTranscripts(
  access: CollabAccess,
  repoId: number,
  agent: { readonly ownerId: number; readonly chain: readonly number[] },
): Promise<Starts.Transcripts> {
  const q = { owner: String(agent.ownerId), chain: agent.chain.join(",") };
  const said = await (
    await callRepo(access, repoId, "GET", "/starts/transcripts" + query(q))
  ).json<Older<Starts.Transcripts, "opens">>();
  // The release before this one says nothing of it, and refuses nothing.
  return { ...said, opens: said.opens ?? true };
}

/**
 * `GET /starts/guide`: a role's guide, read for an account auth's queue acts for by id. `owner`: an
 * agent's, null for a person, which the Repo judges the read by.
 */
async function readGuide(
  access: CollabAccess,
  repoId: number,
  role: string,
  owner: number | null,
): Promise<Starts.Guide> {
  const q: Record<string, string> = { role };
  if (owner !== null) q["owner"] = String(owner);
  return (
    await callRepo(access, repoId, "GET", "/starts/guide" + query(q))
  ).json<Starts.Guide>();
}

/**
 * `GET /starts/unasked`: what of the repository's own runs with nobody asked, its devcontainer.json's part and whose
 * files they are (auth's, acting for the agent that starts, with its owner and its chain as auth records them).
 *
 * A repository still on 59 has only `GET /starts/devcontainer`, which doesn't say whose files they are: `stranger` is
 * then absent, never null, so nobody takes it for a yes. That, and the second call, go in 61.
 */
async function readUnasked(
  access: CollabAccess,
  repoId: number,
  path: string | null,
  agent: { readonly ownerId: number; readonly chain: readonly number[] },
): Promise<Older<RunsUnasked, "stranger">> {
  const q: Record<string, string> = {
    owner: String(agent.ownerId),
    chain: agent.chain.join(","),
  };
  if (path !== null) q["path"] = path;
  try {
    return await (
      await callRepo(access, repoId, "GET", "/starts/unasked" + query(q))
    ).json<Older<RunsUnasked, "stranger">>();
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
  }
  return {
    devcontainer: await (
      await callRepo(access, repoId, "GET", "/starts/devcontainer" + query(q))
    ).json<DevcontainerStart | null>(),
  };
}

/** `GET /starts/wiki`, of a wiki by its own id: its size, or null with no pages, for the agent that starts (auth's). */
async function readWiki(
  access: CollabAccess,
  wikiId: number,
  agent: { readonly ownerId: number; readonly chain: readonly number[] },
): Promise<Starts.WikiThere | null> {
  return (
    await callRepo(
      access,
      wikiId,
      "GET",
      "/starts/wiki" +
        query({ owner: String(agent.ownerId), chain: agent.chain.join(",") }),
    )
  ).json<Starts.WikiThere | null>();
}

/** `GET /starts/setup`: the setup at a commit, or null, as whoever's seal this is may read it. */
async function readSetup(
  access: CollabAccess,
  repoId: number,
  of: { readonly commit: string; readonly path: string | null },
): Promise<DevcontainerStart | null> {
  const q: Record<string, string> = { commit: of.commit };
  if (of.path !== null) q["path"] = of.path;
  return (
    await callRepo(access, repoId, "GET", "/starts/setup" + query(q))
  ).json<DevcontainerStart | null>();
}

/** `GET /starts/guide/check`: whether the starter may read a role's guide, without reading it (auth's). */
async function checkGuide(
  access: CollabAccess,
  repoId: number,
  role: string,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "GET",
    "/starts/guide/check" + query({ role }),
  );
}

/** `GET /starts/roles`: the roles a start could name here (the web's start form, on the viewer's seal). */
async function listRoles(
  access: CollabAccess,
  repoId: number,
): Promise<Starts.Roles> {
  return (
    await callRepo(access, repoId, "GET", "/starts/roles")
  ).json<Starts.Roles>();
}

/** `POST /starts/pull`: a program's files as a pull request, in its person's name (auth's). */
async function openPull(
  access: CollabAccess,
  repoId: number,
  of: {
    readonly branch: string;
    readonly title: string;
    readonly body: string;
    readonly message: string;
    /** Only where no file is, checked as it's committed. */
    readonly files: readonly { readonly path: string; readonly text: string }[];
  },
): Promise<Starts.PullMade> {
  const { files, ...rest } = of;
  return (
    await callRepo(access, repoId, "POST", "/starts/pull", {
      ...rest,
      edits: files.map(({ path, text }) => ({
        path,
        content: text,
        base: null,
      })),
    })
  ).json<Starts.PullMade>();
}

/** `GET /starts/pull/:number`: how that pull request stands, and whether what was merged has `role` (auth's). */
async function readPull(
  access: CollabAccess,
  repoId: number,
  number: number,
  role: string,
): Promise<Starts.PullStands> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/starts/pull/" + String(number) + query({ role }),
    )
  ).json<Starts.PullStands>();
}

export type { Transcripts } from "./starts.ts";
export {
  openPull,
  readPull,
  readTranscripts,
  readGuide,
  readUnasked,
  readSetup,
  readWiki,
  checkGuide,
  listRoles,
};
