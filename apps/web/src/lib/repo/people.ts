// A repository's People on its Tenant with the viewer's seal (Tenant.people: everyone who holds a
// role on it, each source with its role and a team by slug), a page by login, named through the
// directory, in lib/people.ts's groups. Someone outside the owning org who can't write sees direct
// grants and the owner only (`trimmed`); someone who reads only because the repository is public
// is refused the list (403) and sees the owner alone.
//
// Bounds, in subrequests: 2 (the Tenant's people, the directory's names), or 1 when the Tenant
// refuses the list.

import { isAgentId, namedByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import {
  GROUP_TITLE,
  groupPeople,
  type GroupKey,
  type PeopleGroup,
  type PeoplePage,
  type Person,
  type PersonSource,
} from "../people";
import { liftedBy } from "@githost/lib/lifted-by";
import type { Services } from "../services/request";
import type { FoundRepo } from "./page";

/** People a page lists. */
export const PEOPLE_PAGE = 100;

/** A Members cursor, as a paging key: `<0|1>.<accountId>.<login lowered>`, never a comma. */
export const peopleKey = (k: string): boolean =>
  /^[01]\.\d{1,16}\.[^,\s]{0,200}$/.test(k);

/** A role's source, as the pages have it. */
export const sourceOf = (x: Tenant.Reach.Source): PersonSource => ({
  kind: x.kind,
  role: x.role,
  ...(x.team === undefined ? {} : { team: x.team }),
  ...(x.owns === undefined ? {} : { owns: x.owns }),
});

/**
 * The repository's people in Members' groups, highest role first and people before agents
 * (Tenant.peopleByRole): every group's first rows, or with `role`, that group alone a page after
 * `after`.
 */
export async function repoPeople(
  s: Services,
  r: FoundRepo,
  role: GroupKey | undefined,
  after: string | null,
): Promise<PeoplePage> {
  let a: Tenant.Reach.PeopleByRoleAnswer;
  try {
    a = await s.withSeal(async (on) => {
      s.budget.spend("tenant people");
      return Tenant.peopleByRole(
        { TenantDomain: (await s.env()).TenantDomain, token: on ?? undefined },
        { tenantId: r.view.repo.tenantId },
        {
          repoId: r.repoId,
          role: role === undefined ? undefined : role === "none" ? null : role,
          after,
          limit: PEOPLE_PAGE,
        },
      );
    });
  } catch (e) {
    // 403: the viewer reads it only because it's public. Anything else is the error it is.
    if (!(e instanceof HttpError) || e.status !== 403) throw e;
    const own: Person = {
      login:
        r.detail.owner ?? r.detail.name.slice(0, r.detail.name.indexOf("/")),
      type: "User",
      owner: undefined,
      role: "admin",
      sources: [{ kind: "owner" }],
      refs: undefined,
    };
    return {
      groups: groupPeople(after !== null ? [] : [own]),
      shown: after !== null ? 0 : 1,
      next: undefined,
      trimmed: false,
      you: [],
      hidden: true,
    };
  }
  s.budget.spend("directory names by id");
  const named = await namedByIds(
    await s.directory(),
    a.groups
      .flatMap((g) => g.people)
      .flatMap((p) => [
        p.accountId,
        ...(p.limitedBy === null ? [] : [p.limitedBy.accountId]),
        ...(p.maker === undefined ? [] : [p.maker]),
      ]),
  );
  const personOf = (p: Tenant.Reach.Person): Person[] => {
    const agent = isAgentId(p.accountId)
      ? named.agents.get(p.accountId)
      : undefined;
    const login = agent?.login ?? named.accounts.get(p.accountId)?.login;
    // A retired agent reaches nothing again, and its rows here go in pages: shown only while it saves its work.
    const saving = p.saving === true;
    if (login === undefined || (agent?.retiredAt !== undefined && !saving))
      return [];
    return [
      {
        login,
        type: agent !== undefined ? "Bot" : "User",
        owner: agent?.owner,
        role: p.role,
        saving,
        held:
          agent === undefined || saving
            ? undefined
            : agent.revoked
              ? "revoked"
              : agent.stopped
                ? "stopped"
                : undefined,
        cappedBy:
          p.limitedBy === null
            ? undefined
            : (named.agents.get(p.limitedBy.accountId)?.login ??
              named.accounts.get(p.limitedBy.accountId)?.login),
        maker:
          p.maker === undefined
            ? undefined
            : (named.agents.get(p.maker)?.login ??
              named.accounts.get(p.maker)?.login),
        madeIt: p.madeIt === true,
        sources: p.sources.map(sourceOf),
        // A limit something else lifts holds nothing: not said.
        refs:
          p.refs === null || liftedBy(p.sources) !== undefined
            ? undefined
            : [...p.refs],
        paths:
          p.paths === null || liftedBy(p.sources) !== undefined
            ? undefined
            : [...p.paths],
        ...(p.teamAbove === undefined ? {} : { teamAbove: { ...p.teamAbove } }),
      },
    ];
  };
  const groups = a.groups.flatMap((g): PeopleGroup[] => {
    const key: GroupKey = g.role ?? "none";
    const people = g.people.flatMap(personOf);
    return people.length === 0 && g.next === null
      ? []
      : [
          {
            key,
            title: GROUP_TITLE[key],
            people,
            next: g.next ?? undefined,
            // Less any this page leaves out (personOf). A trimmed list counts nothing: it leaves people out.
            total:
              g.total === null || a.trimmed
                ? undefined
                : g.total - (g.people.length - people.length),
          },
        ];
  });
  return {
    groups,
    shown: groups.reduce((n, g) => n + g.people.length, 0),
    next: role === undefined ? undefined : (groups[0]?.next ?? undefined),
    trimmed: a.trimmed,
    you: (a.you ?? []).map(sourceOf),
    hidden: false,
  };
}
