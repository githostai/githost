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
import * as CiComputersSql from "./ci-computers-sql.ts";

const OS: readonly Ci.Computer["os"][] = ["linux", "macos"];
const ARCH: readonly Ci.Computer["arch"][] = ["x64", "arm64"];
const MAX_NAME = 100;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const isOs = (v: unknown): v is Ci.Computer["os"] =>
  OS.some((o) => o === v);
const isArch = (v: unknown): v is Ci.Computer["arch"] =>
  ARCH.some((a) => a === v);

/** PUT /ci/computers/:runnerId's body, else 422. */
function parseOffer(body: unknown): Ci.ComputerOffer {
  if (typeof body !== "object" || body === null)
    throw invalid("an offer is {ownerId, name, os, arch, forks}");
  const ownerId: unknown = Reflect.get(body, "ownerId");
  const name: unknown = Reflect.get(body, "name");
  const os: unknown = Reflect.get(body, "os");
  const arch: unknown = Reflect.get(body, "arch");
  const forks: unknown = Reflect.get(body, "forks");
  if (typeof ownerId !== "number" || !Number.isSafeInteger(ownerId))
    throw invalid("ownerId is the computer's owner's account id");
  if (typeof name !== "string" || name === "" || name.length > MAX_NAME)
    throw invalid("name is the computer's name, 1 to 100 characters");
  if (!isOs(os)) throw invalid("os is linux or macos");
  if (!isArch(arch)) throw invalid("arch is x64 or arm64");
  if (typeof forks !== "boolean") throw invalid("forks is true or false");
  return { ownerId, name, os, arch, forks };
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
 * PUT /ci/computers/:runnerId: offer a computer for this repository's workflow jobs, or change whether
 * forks' runs reach it. An admin of the repository, as a person on their own full credential; 403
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
      if (before?.forks !== computer.forks)
        AuditSql.entry(sql, {
          what: "computer-workflows",
          who: { kind: "workflows", id: "r" + String(entity.repoId) },
          on: { kind: "computer", id: runnerId },
          before: before === undefined ? null : { forks: before.forks },
          after: { forks: computer.forks },
        });
      return computer;
    },
  );
}

/**
 * DELETE /ci/computers/:runnerId: take a computer off. Any admin of the repository, agents included,
 * since it only narrows. 204 whether or not it was offered.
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
      toTenant:
        before.ownerId === entity.tenantId ? undefined : before.ownerId,
    },
    () => {
      if (CiComputersSql.deleteComputer(sql, runnerId) === undefined) return;
      AuditSql.entry(sql, {
        what: "computer-workflows",
        who: { kind: "workflows", id: "r" + String(entity.repoId) },
        on: { kind: "computer", id: runnerId },
        before: { forks: before.forks },
        after: null,
      });
    },
  );
}

/**
 * A computer whose queue refused a job (removed, revoked, or no longer taking this repository's) is
 * taken off here, by nobody: its end came from the computer's side. In the caller's transaction is
 * not possible (the audit opens its own), so it's its own.
 */
function computerGone(
  context: Repo.Context,
  runnerId: string,
  now: number,
): void {
  const { sql, entity } = context;
  const before = CiComputersSql.selectComputer(sql, runnerId);
  if (before === undefined) return;
  AuditActs.byNobody(
    context,
    {
      now,
      toTenant:
        before.ownerId === entity.tenantId ? undefined : before.ownerId,
    },
    () => {
      if (CiComputersSql.deleteComputer(sql, runnerId) === undefined) return;
      AuditSql.entry(sql, {
        what: "computer-workflows",
        who: { kind: "workflows", id: "r" + String(entity.repoId) },
        on: { kind: "computer", id: runnerId },
        before: { forks: before.forks },
        after: null,
      });
    },
  );
}

export {
  computerGone,
  listComputers,
  offerComputer,
  parseOffer,
  runnerIdOf,
  withdrawComputer,
};
