// What an owner's home keeps that someone set, in the instance's backup and brought back from one
// (githost/githost#197). Read for a site administrator or the scheduled backup acting for one (S(api,
// admin)); written by the instance's restore alone (S(api, instance-restore)).
//
// The issue types come back under the numbers they had. An issue carries its type by number, and the
// restore leaves that column as it is, so the numbers are what make each issue's type right again. They
// go in before any repository does, and only there: in an organization that has a repository already,
// an issue may carry one of its own types, and replacing them would change what that issue says.
//
// The same body sent again changes nothing.
import { HttpError } from "@githost/lib/http-error";
import * as AuditActs from "../audit-acts.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as IssueTypes from "../issue-types/issue-types.ts";
import * as IssueTypesSql from "../issue-types/issue-types-sql.ts";
import * as MachineTimeOps from "../machine-time/machine-time-ops.ts";
import * as MachineTimeSql from "../machine-time/machine-time-sql.ts";
import * as PlacesOps from "../places/places-ops.ts";
import * as PlacesSql from "../places/places-sql.ts";
import * as OrgCodespaces from "../org-codespaces/org-codespaces.ts";
import * as OrgCodespacesOps from "../org-codespaces/org-codespaces-ops.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import type * as Tenant from "../tenant.ts";
import { isIds, isInt, isObject, type Json } from "../tenant-parse.ts";
import type * as SettingsBackup from "./settings-backup.ts";

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "invalid", message });
};

/** `GET /settings/backup`. */
function read(context: Tenant.Context): SettingsBackup.Read {
  const { sql, entity } = context;
  return {
    codespaces: OrgCodespacesOps.kept(context),
    base: entity.kind === "Organization" ? ReachSql.selectBase(sql) : null,
    issueTypes:
      entity.kind === "Organization"
        ? {
            last: IssueTypesSql.selectLastId(sql),
            types: IssueTypesSql.selectAll(sql),
          }
        : null,
    limits: {
      jobs: PlacesSql.selectLimit(sql, "job") ?? null,
      sessions: PlacesSql.selectLimit(sql, "session") ?? null,
      machineMicros: MachineTimeSql.selectLimit(sql, "site"),
      ownMachineMicros: MachineTimeSql.selectLimit(sql, "own"),
    },
  };
}

function typeOf(v: unknown): IssueTypes.Val {
  if (
    !isObject(v) ||
    !isInt(v.typeId) ||
    v.typeId < 1 ||
    !isInt(v.createdAt) ||
    !isInt(v.updatedAt)
  )
    return invalid("issueTypes.types: each as a backup has it");
  const save = IssueTypes.saveOf({
    name: v.name,
    is_enabled: v.isEnabled,
    description: v.description,
    color: v.color,
  });
  if ("wrong" in save) return invalid("issueTypes.types: " + save.wrong);
  return {
    typeId: v.typeId,
    ...save,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
  };
}

function typesOf(v: unknown): SettingsBackup.IssueTypes | null {
  if (v === null) return null;
  if (
    !isObject(v) ||
    !isInt(v.last) ||
    !Array.isArray(v.types) ||
    v.types.length > IssueTypes.MAX_ISSUE_TYPES
  )
    return invalid(
      "issueTypes: {last, types}, at most " +
        String(IssueTypes.MAX_ISSUE_TYPES) +
        ", or null",
    );
  const { last } = v;
  const types = v.types.map(typeOf);
  if (
    types.some((t) => t.typeId > last) ||
    new Set(types.map((t) => t.typeId)).size !== types.length ||
    new Set(types.map((t) => t.name.toLowerCase())).size !== types.length
  )
    return invalid(
      "issueTypes: no number twice or past `last`, and no name twice",
    );
  return { last, types };
}

/** A limit, or null for the default. */
function limitOf(v: unknown, name: string, most: number): number | null {
  if (v === null) return null;
  return isInt(v) && v >= 0 && v <= most
    ? v
    : invalid(`limits.${name} must be 0 to ${String(most)}, or null`);
}

/** Who may use codespaces, by account id; null for a person, and in a backup from before it was carried. */
function codespacesOf(v: unknown): OrgCodespaces.Kept | null {
  if (v === null || v === undefined) return null;
  if (
    !isObject(v) ||
    !OrgCodespaces.isVisibility(v.visibility) ||
    !isIds(v.chosen) ||
    v.chosen.length > OrgCodespaces.MAX_CHOSEN
  )
    return invalid(
      "codespaces: {visibility, chosen}, at most " +
        String(OrgCodespaces.MAX_CHOSEN) +
        " account ids, or null",
    );
  return { visibility: v.visibility, chosen: v.chosen };
}

/** `POST /settings/backup`'s body, as `read` answered it. */
function parse(body: Json): SettingsBackup.Settings {
  const { issueTypes, limits, codespaces } = body;
  if (!isObject(limits))
    return invalid("limits: {jobs, sessions, machineMicros, ownMachineMicros}");
  return {
    issueTypes: typesOf(issueTypes),
    codespaces: codespacesOf(codespaces),
    limits: {
      jobs: limitOf(limits.jobs, "jobs", PlacesOps.MAX_PLACES),
      sessions: limitOf(limits.sessions, "sessions", PlacesOps.MAX_PLACES),
      machineMicros: limitOf(
        limits.machineMicros,
        "machineMicros",
        MachineTimeOps.MAX_LIMIT,
      ),
      // A backup from before an account could set one has none.
      ownMachineMicros: limitOf(
        limits.ownMachineMicros ?? null,
        "ownMachineMicros",
        MachineTimeOps.MAX_LIMIT,
      ),
    },
  };
}

/** Whether two sets of issue types are the same, however each lists its fields. */
function sameTypes(
  a: SettingsBackup.IssueTypes,
  b: SettingsBackup.IssueTypes,
): boolean {
  const told = ({ last, types }: SettingsBackup.IssueTypes): string =>
    JSON.stringify([
      last,
      types
        .toSorted((x, y) => x.typeId - y.typeId)
        .map((t) => [
          t.typeId,
          t.name,
          t.description,
          t.color,
          t.isEnabled,
          t.createdAt,
          t.updatedAt,
        ]),
    ]);
  return told(a) === told(b);
}

/** `POST /settings/backup`: all of it, or none. 409 for other issue types than the ones here, once the organization has a repository. */
function restore(
  access: Tenant.ContextAccess,
  { issueTypes, limits, codespaces }: SettingsBackup.Settings,
): SettingsBackup.Settings {
  const { context } = access;
  const { sql, entity } = context;
  return AuditActs.byCaller(access, Date.now(), () => {
    if (codespaces !== null) {
      if (entity.kind !== "Organization")
        invalid("Only an organization decides who may use codespaces");
      OrgCodespacesOps.restore(context, codespaces);
    }
    if (issueTypes !== null) {
      if (entity.kind !== "Organization")
        invalid("Only an organization has issue types");
      // Put back already, by this restore before it was stopped and started again: its repositories may
      // have followed, and there's nothing to replace.
      const here = read(context).issueTypes;
      const same = here !== null && sameTypes(here, issueTypes);
      if (
        !same &&
        DirectorySql.selectRepoCounts(sql, entity.tenantId).total > 0
      )
        throw new HttpError({
          status: 409,
          type: "conflict",
          message:
            "This organization has repositories, whose issues may carry its own issue types, so a backup's can't replace them",
        });
      if (!same)
        IssueTypesSql.replaceAll(sql, issueTypes.types, issueTypes.last);
    }
    PlacesSql.putLimit(sql, { kind: "job", places: limits.jobs });
    PlacesSql.putLimit(sql, { kind: "session", places: limits.sessions });
    MachineTimeSql.putLimit(sql, "site", limits.machineMicros);
    MachineTimeSql.putLimit(sql, "own", limits.ownMachineMicros);
    return read(context);
  });
}

export { parse, read, restore };
