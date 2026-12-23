// What's stuck in this githost, for a site administrator (githost/githost#854): auth's list of the steps that must
// not be lost and have failed for half an hour or more, put as what each may mean to people. Who may read it is
// auth's word each time; the page's `me.admin` only decides whether it's asked.
import * as ServiceClient from "@githost/auth/service-client";
import type * as Service from "@githost/auth/service";
import { STUCK_SAYS, STUCK_TOLD } from "@githost/lib/stuck-words";
import type { People } from "./repo/collab";
import type { Services } from "./services/request";

export const STUCK_PAGE = "/settings/instance/stuck";

type Step = Service.Stuck["steps"][number];

/** One kind of step, everywhere it's stuck. */
export interface StuckKind {
  /** Its name in githost's code, which whoever fixes it needs. */
  readonly step: string;
  /** When the first of them failed. */
  readonly since: number;
  /** Where: "lark's notifications", the longest first, at most PLACES_NAMED. */
  readonly places: readonly string[];
  /** How many more places. */
  readonly more: number;
}

/** What may be wrong, and the steps that say so. */
export interface StuckGroup {
  readonly says: string;
  readonly kinds: readonly StuckKind[];
}

export const PLACES_NAMED = 5;
/** Said on the page alone: a list that's out of date isn't worth anybody's Home. */
const TIDYING = "A list or a count may be out of date.";

export async function readStuck(s: Services): Promise<Service.Stuck> {
  s.budget.spend("auth what's stuck");
  return await ServiceClient.getStuck({
    AuthService: (await s.env()).AuthService,
    token: await s.claim("auth", "admin"),
  });
}

/** The accounts the steps are in, to name. A repository's name or a Project's title may be private, so neither is asked for. */
export function accountsIn(steps: readonly Step[]): readonly number[] {
  return [
    ...new Set(
      steps.flatMap((s) =>
        s.kind === "repository" || s.kind === "project" || s.number === null
          ? []
          : [s.number],
      ),
    ),
  ];
}

const PART: Readonly<
  Record<Exclude<Step["kind"], "repository" | "project">, string>
> = {
  account: "account",
  tenant: "work",
  inbox: "notifications",
  computers: "computers",
};

/** Where a step is stuck, in words. */
export function placeOf(step: Step, who: People): string {
  // auth leaves out whose it is where that would say more than what's stuck.
  if (step.number === null)
    return step.kind === "computers"
      ? "somebody's computers"
      : "somebody's account";
  if (step.kind === "repository") return `repository ${String(step.number)}`;
  if (step.kind === "project")
    return `the Project with id ${String(step.number)}`;
  const { login, nobody } = who(step.number);
  if (nobody !== true) return `${login}'s ${PART[step.kind]}`;
  return step.kind === "account"
    ? `account ${String(step.number)}`
    : `account ${String(step.number)}'s ${PART[step.kind]}`;
}

/** What a step may mean, in words, told on Home or not. */
export function saysOf(means: string): string {
  const told = STUCK_TOLD.find((one) => one === means);
  return told === undefined ? TIDYING : STUCK_SAYS[told];
}

/** What's stuck, the worst first, and within each the longest first. */
export function stuckGroups(
  steps: readonly Step[],
  who: People,
): readonly StuckGroup[] {
  const told: readonly string[] = STUCK_TOLD;
  const groups = [
    ...STUCK_TOLD.map((means) => ({
      says: STUCK_SAYS[means],
      steps: steps.filter((s) => s.means === means),
    })),
    { says: TIDYING, steps: steps.filter((s) => !told.includes(s.means)) },
  ];
  return groups.flatMap((g) => {
    if (g.steps.length === 0) return [];
    const names = [...new Set(g.steps.map((s) => s.step))];
    const kinds = names
      .map((step) => {
        const its = g.steps
          .filter((s) => s.step === step)
          .sort((a, b) => a.since - b.since);
        const places = [...new Set(its.map((s) => placeOf(s, who)))];
        return {
          step,
          since: Math.min(...its.map((s) => s.since)),
          places: places.slice(0, PLACES_NAMED),
          more: Math.max(0, places.length - PLACES_NAMED),
        };
      })
      .sort((a, b) => a.since - b.since);
    return [{ says: g.says, kinds }];
  });
}
