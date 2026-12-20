// Which repositories a restored repository's statuses name, once those are restored too
// (scripts/backup.ts nameStatuses):
//
//   POST /api/admin/repos/<owner%2Fname>/statuses/names {seqs, repositories: [{was, name}]} → {named}
//
// `was` is a repository's id in the backup and `name` its name there, which the restore gave it here.
// A status isn't shown until this says what it names (repo's said-restore-ops.ts), and then as any is.
// Only the instance's own restore asks: whoever says what a status names decides who reads it.
//
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), every repository named from the
// directory's primary, as the restore has just made them (1), and the repository (1).
import { primary, reads, repoByNameQuery } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { INSTANCE_RESTORE } from "@githost/lib/restore-run";
import * as SaidClient from "@githost/repo/said-client";
import { unknownFields } from "@githost/rest/body";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";
import { isRestoreCaller } from "./instance-restore.ts";

/** The most statuses, and the most repositories, one request gives: repo's MAX_RESTORED. */
const MAX_AT_ONCE = 100;

const badRequest = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isId = (v: unknown): v is number =>
  Number.isSafeInteger(v) && Number(v) > 0;

interface Named {
  readonly was: number;
  readonly owner: string;
  readonly name: string;
}

/** `owner/name`, as a path's one segment or a body's field; undefined when it isn't one. */
function splitName(full: string): { owner: string; name: string } | undefined {
  const [owner, name, more] = full.split("/");
  return owner === undefined ||
    owner === "" ||
    name === undefined ||
    name === "" ||
    more !== undefined
    ? undefined
    : { owner, name };
}

function namedOf(v: unknown): Named {
  if (!isRecord(v) || !isId(v["was"]) || typeof v["name"] !== "string")
    return badRequest(
      "a repository is {was, name}: its id and name in the backup",
    );
  const full = splitName(v["name"]);
  return full === undefined
    ? badRequest("a repository's name is owner/name")
    : { was: v["was"], ...full };
}

async function readBody(request: Request): Promise<{
  readonly seqs: readonly number[];
  readonly named: readonly Named[];
}> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return badRequest("body must be a JSON object");
  }
  if (!isRecord(body)) return badRequest("body must be a JSON object");
  const unknown = unknownFields(body, ["seqs", "repositories"]);
  if (unknown !== undefined) return badRequest(unknown);
  const { seqs, repositories } = body;
  if (!Array.isArray(seqs) || !seqs.every(isId) || seqs.length > MAX_AT_ONCE)
    return badRequest(
      `seqs must be at most ${String(MAX_AT_ONCE)} statuses' rows`,
    );
  if (!Array.isArray(repositories) || repositories.length > MAX_AT_ONCE)
    return badRequest(`repositories must be at most ${String(MAX_AT_ONCE)}`);
  return { seqs, named: repositories.map(namedOf) };
}

/** @route POST /api/admin/repos/:repo/statuses/names */
async function postStatusNames(
  call: AdminCall,
  full: string,
): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  if (!isRestoreCaller(caller))
    throw new HttpError({
      status: 403,
      type: "restore-only",
      message:
        "Only the instance's own restore says what a restored status names: POST /api/admin/restore",
    });
  const { seqs, named } = await readBody(call.request);
  const target = splitName(full);
  const [found, ...others] =
    target === undefined
      ? []
      : await primary(reads(call.env.directory), [
          repoByNameQuery(target.owner, target.name),
          ...named.map((r) => repoByNameQuery(r.owner, r.name)),
        ]);
  // By the name it has, never one it had: that would be another repository than the backup's.
  const repo = found?.[0];
  if (repo === undefined || repo.redirected === 1)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no such repository",
    });
  return Response.json(
    await SaidClient.nameRestored(
      {
        RepoDomain: call.env.RepoDomain,
        token: await serviceClaim(
          call.env.SERVICE_KEYS,
          {
            callee: "repo",
            purpose: INSTANCE_RESTORE,
            acting: { kind: "for", id: caller.principal.id },
            rid: req.rid,
          },
          req.now,
        ),
      },
      repo.id,
      {
        seqs,
        repositories: named.flatMap(({ was }, at) => {
          const is = others[at]?.[0];
          return is === undefined || is.redirected === 1
            ? []
            : [{ was, is: is.id }];
        }),
      },
    ),
  );
}

export { postStatusNames };
