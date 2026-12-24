// Computers offered to this repository for workflow jobs (githost#463; docs/contributing/ci-runner.md,
// "A job on a person's computer"). A workflow runs whatever the repository's writers put in it, as the
// computer's person, and the repository's secrets go to whoever holds the computer. So one person
// who answers for both offers it: someone who administers this repository, on their own full
// credential, never an agent (even one that administers it) or a fine-grained token. That they hold
// the computer is the computer's own queue's to say, and the computer's page asks it first. Taking a
// computer off only narrows, so any admin may, agents included.
import { HttpError } from "@githost/lib/http-error";
import * as AuditActs from "../audit/audit-acts.ts";
import * as AuditSql from "@githost/lib/audit-sql";
import { callerOf, can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiCancelOps from "./ci-cancel-ops.ts";
import * as CiComputersSql from "./ci-computers-sql.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";
import * as CiStopOps from "./ci-stop-ops.ts";

const OS: readonly Ci.Computer["os"][] = ["linux", "macos"];
const ARCH: readonly Ci.Computer["arch"][] = ["x64", "arm64"];
const MAX_NAME = 100;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const isOs = (v: unknown): v is Ci.Computer["os"] => OS.some((o) => o === v);
const isArch = (v: unknown): v is Ci.Computer["arch"] =>
  ARCH.some((a) => a === v);

const isName = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && v.length <= MAX_NAME;

/** PUT /ci/computers/:runnerId/name's body, else 422. */
function parseName(body: unknown): string {
  const name: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "name")
      : undefined;
  if (!isName(name))
    throw invalid("name is the computer's name, 1 to 100 characters");
  return name;
}

/** PUT /ci/computers/:runnerId's body, else 422. */
function parseOffer(body: unknown): Ci.ComputerOffer {
  if (typeof body !== "object" || body === null)
    throw invalid("an offer is {ownerId, name, os, arch}");
  const ownerId: unknown = Reflect.get(body, "ownerId");
  const name: unknown = Reflect.get(body, "name");
  const os: unknown = Reflect.get(body, "os");
  const arch: unknown = Reflect.get(body, "arch");
  if (typeof ownerId !== "number" || !Number.isSafeInteger(ownerId))
    throw invalid("ownerId is the computer's owner's account id");
  if (!isName(name))
    throw invalid("name is the computer's name, 1 to 100 characters");
  if (!isOs(os)) throw invalid("os is linux or macos");
  if (!isArch(arch)) throw invalid("arch is x64 or arm64");
  return { ownerId, name, os, arch };
}

/** A runner's id, as its queue is named: what may go in a path. Else 404. */
function runnerIdOf(id: string | undefined): string {
  if (id === undefined || !/^[A-Za-z0-9_-]{1,64}$/.test(id))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no such computer",
    });
  return id;
}

/** GET /ci/computers (members:admin): the computers offered here. */
async function listComputers(
  access: Repo.ContextAccess,
): Promise<Ci.Computer[]> {
  await can(access, "members:admin");
  return CiComputersSql.selectComputers(access.context.sql);
}

/**
 * PUT /ci/computers/:runnerId: offer a computer for this repository's workflow jobs, or again as
 * it is now. An admin of the repository, as a person on their own full credential; 403
 * otherwise. In the audit log here and at the computer's owner.
 */
async function offerComputer(
  access: Repo.ContextAccess,
  runnerId: string,
  offer: Ci.ComputerOffer,
  now: number,
): Promise<Ci.Computer> {
  await can(access, "members:admin");
  const caller = callerOf(access);
  if (caller === null || caller.kind !== "user" || caller.token !== null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "A computer is offered for workflows by its person, signed in or on their own full-access token: never by an agent or a fine-grained token",
    });
  const { context } = access;
  const { sql, entity } = context;
  const computer: Ci.Computer = {
    runnerId,
    ...offer,
    offeredBy: caller.id,
    offeredAt: now,
  };
  return AuditActs.byCaller(
    access,
    {
      now,
      toTenant: offer.ownerId === entity.tenantId ? undefined : offer.ownerId,
    },
    () => {
      const before = CiComputersSql.selectComputer(sql, runnerId);
      if (
        before === undefined &&
        CiComputersSql.countComputers(sql) >= CiComputersSql.MAX_COMPUTERS
      )
        throw new HttpError({
          status: 422,
          type: "invalid",
          message:
            "a repository has at most " +
            String(CiComputersSql.MAX_COMPUTERS) +
            " computers offered to it; take one off first",
        });
      CiComputersSql.putComputer(sql, computer);
      if (before === undefined)
        AuditSql.entry(sql, {
          what: "computer-workflows",
          who: { kind: "workflows", id: "r" + String(entity.repoId) },
          on: { kind: "computer", id: runnerId },
          before: null,
          after: { name: computer.name },
        });
      return computer;
    },
  );
}

/**
 * PUT /ci/computers/:runnerId/name: what its owner calls it now, from its own queue, acting for that owner. It
 * changes who may do what nowhere, so it isn't in this repository's audit log: the owner's has the rename. One
 * taken off since, or another owner's, is left as it is.
 */
function renameComputer(
  access: Repo.ContextAccess,
  runnerId: string,
  name: string,
): void {
  const { claims } = access;
  if (claims?.kind !== "service" || claims.acting.kind !== "for") return;
  CiComputersSql.renameComputer(access.context.sql, {
    runnerId,
    ownerId: claims.acting.id,
    name,
  });
}

/**
 * DELETE /ci/computers/:runnerId: take a computer off. Any admin of the repository, agents included,
 * since it only narrows. 204 whether or not it was offered. The jobs it holds are told to stop, as a
 * person's cancel tells them: githostd stops them at once (its queue takes them back), and their runner
 * ends each cancelled with its whole log, saying why; the pump ends one that doesn't.
 */
async function withdrawComputer(
  access: Repo.ContextAccess,
  runnerId: string,
  now: number,
): Promise<void> {
  await can(access, "members:admin");
  const { sql, entity } = access.context;
  const before = CiComputersSql.selectComputer(sql, runnerId);
  if (before === undefined) return;
  AuditActs.byCaller(
    access,
    {
      now,
      toTenant: before.ownerId === entity.tenantId ? undefined : before.ownerId,
    },
    () => {
      if (CiComputersSql.deleteComputer(sql, runnerId) === undefined) return;
      AuditSql.entry(sql, {
        what: "computer-workflows",
        who: { kind: "workflows", id: "r" + String(entity.repoId) },
        on: { kind: "computer", id: runnerId },
        before: { name: before.name },
        after: null,
      });
      endJobsOn(access, before, now, false);
    },
  );
}

/**
 * Every job a computer taken off here still holds ends, in the caller's transaction: `atOnce`, here
 * and now, for a computer that's gone; else told to stop, so its runner ends it with its log whole.
 */
function endJobsOn(
  access: Repo.ContextAccess,
  computer: Ci.Computer,
  now: number,
  atOnce: boolean,
): void {
  for (const jobId of CiPlansSql.selectOnComputer(
    access.context.sql,
    computer.runnerId,
  )) {
    const found = CiStopOps.liveJob(access.context, jobId);
    if (found === undefined) continue;
    const why: CiJobsOps.Failure = {
      title: "Stopped",
      why:
        computer.name +
        " was taken off this repository's workflows, so this job was cancelled",
      cancelled: true,
    };
    if (atOnce) CiJobsOps.failJob(access, found.check, found.run, why, now);
    else if (CiCancelOps.stopJob(access, found.run, found.check, now, why))
      CiJobsOps.settleRun(access, found.run, now);
  }
}

/**
 * A computer whose queue refused a job (removed, revoked, or no longer taking this repository's) is
 * taken off here, by nobody: its end came from the computer's side. In the caller's transaction is
 * not possible (the audit opens its own), so it's its own.
 */
function computerGone(
  access: Repo.ContextAccess,
  runnerId: string,
  now: number,
): void {
  const { context } = access;
  const { sql, entity } = context;
  const before = CiComputersSql.selectComputer(sql, runnerId);
  if (before === undefined) return;
  AuditActs.byNobody(
    context,
    {
      now,
      toTenant: before.ownerId === entity.tenantId ? undefined : before.ownerId,
    },
    () => {
      if (CiComputersSql.deleteComputer(sql, runnerId) === undefined) return;
      AuditSql.entry(sql, {
        what: "computer-workflows",
        who: { kind: "workflows", id: "r" + String(entity.repoId) },
        on: { kind: "computer", id: runnerId },
        before: { name: before.name },
        after: null,
      });
      // Its jobs too, as a withdrawal here ends them: that one, coming second, finds it gone already.
      endJobsOn(access, before, now, true);
    },
  );
}

export {
  computerGone,
  listComputers,
  offerComputer,
  parseName,
  parseOffer,
  renameComputer,
  runnerIdOf,
  withdrawComputer,
};
