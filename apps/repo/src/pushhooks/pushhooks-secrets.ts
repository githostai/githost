// Mods' secrets (githost#733): which of the repository's own Actions secrets which mods may send, and to which
// origins, as an administrator grants them (migrations/pushhooks 0017, 0021). A grant names files, so a mod
// somebody adds or renames can use none until an administrator says so. The value is never
// here: it stays the Actions secret's, sealed (ci-secrets-ops.ts), and is opened only for a run of a hook
// that may call outside, which hands it to the hooks Worker's door. There a hook names it as
// `${{ secrets.NAME }}`, and the door puts it in only on a request to one of these origins
// (docs/contributing/mods.md, "Secrets").
//
// The origins are the administrator's, never a mod's, so a changed file can't send a secret
// anywhere new. Granting, changing and taking back are audited, as an Actions secret is.
import type { SqlStorage } from "@cloudflare/workers-types";
import { outsideProblem } from "@githost/hooks/door";
import type { ModSecret } from "@githost/hooks/contract";
import { isModFile, MODS_DIR, MODS_MAX } from "@githost/hooks/types";
import { HttpError } from "@githost/lib/http-error";
import * as AuditActs from "../audit/audit-acts.ts";
import * as CiSecretsOps from "../ci/ci-secrets-ops.ts";
import * as CiSecretsSql from "../ci/ci-secrets-sql.ts";
import type * as Repo from "../repo/repo.ts";
import type { ModSecretGrant as Grant } from "./pushhooks.ts";

/** Most secrets a repository's mods may be granted. */
const MAX_GRANTS = 20;
/** Most origins one may go to. */
const MAX_ORIGINS = 5;

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

type Row = {
  readonly name: string;
  readonly mods: string;
  readonly origins: string;
  readonly updated_at: number;
};

/** The mods and origins columns: each a JSON array of strings, as grant writes it. */
function listOf(text: string): readonly string[] {
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed)
    ? parsed.filter((o): o is string => typeof o === "string")
    : [];
}

const grantOf = (r: Row): Grant => ({
  name: r.name,
  mods: listOf(r.mods),
  origins: listOf(r.origins),
  updatedAt: r.updated_at,
});

function selectGrants(sql: SqlStorage): Grant[] {
  return sql
    .exec<Row>(
      "SELECT name, mods, origins, updated_at FROM push_hook_secrets ORDER BY name LIMIT ?",
      MAX_GRANTS,
    )
    .toArray()
    .map(grantOf);
}

/** Whom a secret is for, and where it may go. */
type Granted = Pick<Grant, "mods" | "origins">;

/**
 * `{mods: [...], origins: [...]}`: the files that may use it, and each a public https origin, as a hook could
 * call it. 422 otherwise.
 */
function parseGrant(body: unknown, instance: string): Granted {
  const { mods, origins }: Record<string, unknown> =
    typeof body === "object" && body !== null ? { ...body } : {};
  if (
    !Array.isArray(mods) ||
    mods.length === 0 ||
    mods.length > MODS_MAX ||
    !mods.every((m): m is string => typeof m === "string" && isModFile(m))
  )
    return invalid(
      `mods: the files in ${MODS_DIR}/ that may use the secret, 1 to ${String(MODS_MAX)}, as ["triage.ts"]`,
    );
  if (
    !Array.isArray(origins) ||
    origins.length === 0 ||
    origins.length > MAX_ORIGINS ||
    !origins.every((o): o is string => typeof o === "string")
  )
    return invalid(
      `origins: 1 to ${String(MAX_ORIGINS)} https origins the secret may be sent to, as ["https://hooks.slack.com"]`,
    );
  const out = new Set<string>();
  for (const o of origins) {
    const url = URL.parse(o);
    if (url === null || url.origin !== o.replace(/\/$/, ""))
      return invalid(
        `origins: ${o} isn't an origin: https://host, with no path`,
      );
    const problem = outsideProblem(url, instance);
    if (problem !== null) invalid(`origins: ${o}: ${problem}`);
    out.add(url.origin);
  }
  return { mods: [...new Set(mods)].sort(), origins: [...out] };
}

/** Let `mods` send Actions secret `name` to `origins`. 404 when there's no such secret. */
function grant(
  access: Repo.ContextAccess,
  name: string,
  { mods, origins }: Granted,
  now: number,
): { readonly created: boolean } {
  const { sql } = access.context;
  if (CiSecretsSql.selectSecret(sql, name) === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `there's no Actions secret ${name} here: set it first, as gh secret set does`,
    });
  return AuditActs.byCaller(access, { now }, () => {
    const had =
      sql.exec("SELECT 1 FROM push_hook_secrets WHERE name = ?", name).toArray()
        .length > 0;
    if (
      !had &&
      sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM push_hook_secrets")
        .one().n >= MAX_GRANTS
    )
      invalid(`at most ${String(MAX_GRANTS)} secrets for a repository's mods`);
    sql.exec(
      "INSERT INTO push_hook_secrets (name, mods, origins, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET mods = excluded.mods, origins = excluded.origins, updated_at = excluded.updated_at",
      name,
      JSON.stringify(mods),
      JSON.stringify(origins),
      now,
    );
    return { created: !had };
  });
}

/** The mods may no longer send `name`. false when they couldn't. */
function revoke(
  access: Repo.ContextAccess,
  name: string,
  now: number,
): boolean {
  return AuditActs.byCaller(
    access,
    { now },
    () =>
      access.context.sql
        .exec(
          "DELETE FROM push_hook_secrets WHERE name = ? RETURNING name",
          name,
        )
        .toArray().length > 0,
  );
}

/**
 * What a run of a hook in `file` that may call outside is given: each secret granted to it that opens, with its
 * origins. No call out: the repository's own secrets only.
 */
async function forRun(
  context: Repo.Context,
  file: string,
): Promise<readonly ModSecret[]> {
  const grants = selectGrants(context.sql).filter((g) => g.mods.includes(file));
  if (grants.length === 0) return [];
  const values = await CiSecretsOps.ownSecretsFor(
    context,
    grants.map((g) => g.name),
  );
  return grants.flatMap((g) => {
    const value = values[g.name];
    return value === undefined || value === ""
      ? []
      : [{ name: g.name, value, origins: g.origins }];
  });
}

export {
  MAX_GRANTS,
  MAX_ORIGINS,
  forRun,
  grant,
  parseGrant,
  revoke,
  selectGrants,
};
