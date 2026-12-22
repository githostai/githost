// What starting a program reads, and its press (githost/program#191), on the viewer's own seal. What the press makes is
// auth's to do, one step at a time (apps/auth/src/proposal/proposal-steps.ts).
//
// Bounds, in subrequests: programPlaces 2; ownersHere 2; readTarget 3; readIsPublic, readProposal and pressStart 1.

import type * as Proposal from "@githost/auth/proposal";
import * as ProposalClient from "@githost/auth/proposal-client";
import type { InCodespaces } from "@githost/lib/held-words";
import { HttpError } from "@githost/lib/http-error";
import * as ReadsClient from "@githost/repo/reads";
import * as StartsClient from "@githost/repo/starts-client";
import { ApiError } from "../api-error";
import { onRepo } from "../repo/collab";
import type { Services } from "../services/request";
import type { Runner } from "../sessions";
import { AGENTS_FILE, filesIn } from "../start-program";
import type { ClaudeHere } from "../where";
import { myOrgs } from "./orgs";
import { listPlaces } from "./runners";
import { onAccount } from "./sessions";
import { claudeHere } from "./start";

/** Whom a program may belong to: the person, or an organization they own. */
export interface ProgramOwner {
  readonly id: number;
  readonly login: string;
  readonly org: boolean;
}

/** The person first, then the organizations they own (2 calls). */
export async function ownersHere(
  s: Services,
  me: { readonly id: number; readonly login: string },
): Promise<ProgramOwner[]> {
  const orgs = await myOrgs(s);
  return [
    { ...me, org: false },
    ...orgs
      .filter((o) => o.role === "owner")
      .map((o) => ({ id: o.id, login: o.org, org: true })),
  ];
}

/** What says where an owner's next agent could run (2 calls). */
export async function programPlaces(
  s: Services,
  owner: ProgramOwner,
): Promise<{
  readonly claude: ClaudeHere | null;
  readonly runners: readonly Runner[];
  /** How a start in the person's own codespaces stands; null for an organization, whose agents don't run in them. */
  readonly inCodespaces: InCodespaces | null;
}> {
  const [claude, { runners, inCodespaces }] = await Promise.all([
    claudeHere(s, owner.id, "new"),
    listPlaces(s, owner),
  ]);
  return { claude, runners, inCodespaces };
}

/** A repository somebody has already, and which of the start's files it's missing. */
export interface Target {
  readonly repoId: number;
  readonly ownerId: number;
  readonly owner: string;
  readonly name: string;
  readonly visibility: "private" | "public";
  readonly archived: boolean;
  /** Its roles folder, named by its .githost/config, else `roles`. */
  readonly folder: string;
  /** The files a start would write. */
  readonly missing: readonly string[];
  /** Those it leaves as they are. */
  readonly there: readonly string[];
}

/** Whether anyone can read `owner/name` (1 call); null when the viewer can't read it themselves. */
export async function readIsPublic(
  s: Services,
  { owner, name }: { readonly owner: string; readonly name: string },
): Promise<boolean | null> {
  const { found } = await s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    return ReadsClient.readable(reads, { names: [{ owner, name }] });
  });
  const r = found[0]?.repo;
  return r === undefined ? null : r.visibility === "public";
}

/** `owner/name` as the viewer reads it (3 calls); null when there's none they can read. */
export async function readTarget(
  s: Services,
  full: string,
): Promise<Target | null> {
  const [owner = "", name = ""] = full.split("/");
  const { found } = await s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    return ReadsClient.readable(reads, { names: [{ owner, name }] });
  });
  const r = found[0]?.repo;
  if (r === undefined) return null;
  const here = `${r.ownerLogin}/${r.name}`;
  const code = await s.code();
  const [roles, root] = await Promise.all([
    onRepo(s, "repo roles", (a) => StartsClient.listRoles(a, r.repoId)),
    code.tree(here, { path: "" }).catch((e: unknown) => {
      // Nothing in it yet.
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }),
  ]);
  const has = new Set<string>([
    ...(root?.entries.some((x) => x.name === AGENTS_FILE) === true
      ? [AGENTS_FILE]
      : []),
    ...roles.roles.map((x) => `${roles.folder}/${x.role}.md`),
  ]);
  const files = filesIn(roles.folder);
  return {
    repoId: r.repoId,
    ownerId: r.ownerId,
    owner: r.ownerLogin,
    name: r.name,
    visibility: r.visibility === "public" ? "public" : "private",
    archived: r.archived,
    folder: roles.folder,
    missing: files.filter((f) => !has.has(f)),
    there: files.filter((f) => has.has(f)),
  };
}

/** Proposal `id` as its person's Account keeps it (1 call); null where there's none. */
export async function readProposal(
  s: Services,
  id: string,
): Promise<Proposal.View | null> {
  if (s.viewerId === null) return null;
  const person = { accountId: s.viewerId };
  try {
    return await onAccount(s, "auth proposal", (a) =>
      ProposalClient.getProposal(a, person, id),
    );
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
}

/**
 * The press (1 call): `plan` as the page showed it, over the proposal's `version` when a chat wrote it. Their
 * Account keeps it and makes everything from its own queue, so this answers at once and nobody has to wait for it.
 */
export async function pressStart(
  s: Services,
  me: { readonly id: number },
  id: string,
  body: Proposal.PressBody,
): Promise<Proposal.View> {
  const person = { accountId: me.id };
  return await onAccount(s, "auth press proposal", (a) =>
    ProposalClient.pressProposal(a, person, id, body),
  );
}
