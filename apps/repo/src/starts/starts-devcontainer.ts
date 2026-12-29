// A repository's devcontainer.json, for a codespace's start (lib's devcontainer.ts): where Codespaces looks,
// at the default branch's tip, read as the agent that starts may read it, and what a start takes from it.
// auth asks as it prepares an agent's start.
//
// Read only at a start, never per wake: a change applies at the next start, as GitHub applies one at the
// next rebuild (docs/contributing/runners.md).
//
// Subrequests: the engine's blobs for DEVCONTAINER_PATHS (1); only when neither is there, the
// `.devcontainer` folder's tree (1) and the first named one's blob (1). At most 3, whatever the
// repository holds; and at most 5 more for whose files they are, for an agent (starts-from.ts).
import type { CodeActions } from "@githost/engine/contract";
import {
  DEVCONTAINER_FOLDER,
  DEVCONTAINER_PATHS,
  devcontainerStart,
  isDevcontainerPath,
  namedPathOf,
  withheld,
  type DevcontainerStart,
  type RunsUnasked,
  type Stranger,
} from "@githost/lib/devcontainer";
import { HttpError } from "@githost/lib/http-error";
import { codeGrant } from "../code/code-ops.ts";
import * as ForksOps from "../forks/forks-ops.ts";
import { canNow } from "../repo/can.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as StartsFrom from "./starts-from.ts";

/** The most entries of `.devcontainer/` looked through for a named config: a folder of a few configs. */
const FOLDER_MAX = 200;

const unavailable = (message: string): HttpError =>
  new HttpError({
    status: 503,
    type: "unavailable",
    message: "engine: " + message,
  });

/** Each path's blob at `commit`: absent (null), or there with its text (null when too large to read). */
async function blobsAt(
  access: Repo.ContextAccess,
  forId: number | null,
  commit: string,
  paths: readonly string[],
): Promise<readonly ({ readonly text: string | null } | null)[]> {
  const { context } = access;
  const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
    await codeGrant(context, forId),
    "blobs",
    { commit, paths: [...paths] },
  );
  if (!r.ok) throw unavailable(r.message);
  return paths.map((_, i) => {
    const file = r.value.files[i];
    return file === undefined || file.oid === null
      ? null
      : { text: file.text ?? null };
  });
}

/** The paths under `.devcontainer/`, two folders deep at most; none when there's no such folder. */
async function folderAt(
  access: Repo.ContextAccess,
  forId: number | null,
  commit: string,
): Promise<readonly string[]> {
  const { context } = access;
  const r = await context.ports.engine.code<
    Omit<CodeActions["tree"]["answer"], "ref">
  >(await codeGrant(context, forId), "tree", {
    commit,
    path: DEVCONTAINER_FOLDER,
    recursive: true,
    limit: FOLDER_MAX,
  });
  if (!r.ok) {
    if (r.status === 404) return [];
    throw unavailable(r.message);
  }
  return r.value.entries.filter((e) => e.type === "blob").map((e) => e.path);
}

/**
 * GET /starts/unasked?path=: what a codespace's start takes from the repository's devcontainer.json,
 * at the default branch's tip; null when it has none (or no commits). `path` names one, as `gh codespace
 * create --devcontainer-path` does: 422 when it isn't where Codespaces looks, or isn't there. `at`: that
 * commit, in place of the tip.
 */
async function devcontainer(
  access: Repo.ContextAccess,
  forId: number | null,
  asked: string | null,
  at: string | null = null,
): Promise<DevcontainerStart | null> {
  const { context } = access;
  if (asked !== null && !isDevcontainerPath(asked))
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        "path: .devcontainer/devcontainer.json, .devcontainer.json, or .devcontainer/<name>/devcontainer.json",
    });
  const commit =
    at ??
    RefsSql.select(context.sql, "refs/heads/" + context.entity.defaultBranch)
      ?.oid;
  if (commit === undefined) return null;
  if (asked !== null) {
    const [file] = await blobsAt(access, forId, commit, [asked]);
    if (file === null || file === undefined)
      throw new HttpError({
        status: 422,
        type: "validation",
        message:
          "there's no " +
          asked +
          " " +
          (at === null
            ? "on " + context.entity.defaultBranch
            : "at " + at.slice(0, 12)),
      });
    return devcontainerStart(asked, commit, file.text);
  }
  const found = await blobsAt(access, forId, commit, DEVCONTAINER_PATHS);
  for (const [i, path] of DEVCONTAINER_PATHS.entries()) {
    const file = found[i];
    if (file !== null && file !== undefined)
      return devcontainerStart(path, commit, file.text);
  }
  const named = namedPathOf(await folderAt(access, forId, commit));
  if (named === undefined) return null;
  const [file] = await blobsAt(access, forId, commit, [named]);
  return file === null || file === undefined
    ? null
    : devcontainerStart(named, commit, file.text);
}

/** It, said to be one that runs with nobody asked. */
const unasked = (start: DevcontainerStart): DevcontainerStart => ({
  ...start,
  devcontainer: { ...start.devcontainer, unasked: true },
});

/**
 * Whose the repository's files are, where that's somebody `personId` hasn't accepted (StartsFrom.stranger, ≤ 5 calls).
 * `makers` are the agents an agent-made repository's files run for all the same: whoever starts and those above it. In
 * a person's codespace there are none, as the codespace's own setup refuses an agent's own (useHere).
 */
async function strangerTo(
  { context }: Repo.ContextAccess,
  personId: number,
  makers: readonly number[],
): Promise<Stranger | null> {
  const { tenantId, repoId, madeBy } = context.entity;
  return await StartsFrom.stranger(
    {
      tenantId,
      above: ForksOps.above(context),
      anotherAgents: async () => {
        // Its maker is kept here, so one a person made asks nothing. Its owner's Tenant says whose it still is.
        if (madeBy === null || makers.includes(madeBy)) return false;
        return (
          (await context.ports.tenant.madeBy(tenantId, repoId))?.own === true
        );
      },
    },
    personId,
    {
      directory: context.directory,
      hasMember: (orgId, id) => context.ports.tenant.hasMember(orgId, id),
    },
  );
}

/**
 * The same for the agent that starts, as it may read the repository now, with its chain (contents:read, 1). Only its
 * read: the file goes into its machine alone, which clones the repository anyway, and who may start it was judged at
 * the start with the starter's own claims.
 *
 * Applied only where the agent's owner accepted everyone the file came from (StartsFrom.stranger); anywhere else
 * it's withheld, with a note that says whose it is (lib's withheld). Whose the repository's files are is said with or
 * without one: its Claude Code settings are used by the same rule (githost/githost#942), in its person's codespace too
 * (`inCodespace`, githost/githost#1034).
 */
async function runsUnasked(
  access: Repo.ContextAccess,
  agent: Repo.Actor,
  chain: readonly number[],
  asked: string | null,
  inCodespace: boolean,
): Promise<RunsUnasked> {
  await canNow(access, agent, "contents:read", {}, chain);
  const start = await devcontainer(access, agent.accountId, asked);
  const why = await strangerTo(
    access,
    agent.ownerId ?? agent.accountId,
    inCodespace ? [] : [agent.accountId, ...chain],
  );
  return {
    devcontainer:
      start === null
        ? null
        : why === null
          ? unasked(start)
          : withheld(start, why),
    stranger: why,
  };
}

/**
 * GET /starts/setup?commit=&path=: the setup a person said to run in a codespace of their own, at the commit
 * they saw, for whoever may read the code. Nothing's withheld: they said to run it, whoever wrote it, and it
 * runs as them and not as an agent of theirs. Where it would have run with nobody asked, it says so (`unasked`).
 */
async function setup(
  access: Repo.ContextAccess,
  forId: number | null,
  commit: string,
  asked: string | null,
): Promise<DevcontainerStart | null> {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit))
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "commit: a commit's id",
    });
  const start = await devcontainer(access, forId, asked, commit);
  return start === null ||
    forId === null ||
    (await strangerTo(access, forId, [])) !== null
    ? start
    : unasked(start);
}

export { devcontainer, runsUnasked, setup };
