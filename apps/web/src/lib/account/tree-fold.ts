// What Who started whom says of a team it folds under its lead (githost#1130): how many are in it, and what in it wants
// somebody, so that nothing that's stuck is hidden by the fold. Pure.
import type { TeamAgent, TeamNode } from "./team.ts";

/** Past this many on a page, the teams of those below the top fold: fewer are read at a glance. */
export const FOLD_TEAMS_PAST = 12;

export interface InTeam {
  /** Every agent below, however deep. */
  readonly agents: number;
  /** Those that wait for the reader. */
  readonly yours: number;
  /** Those that can't go on by themselves, and that nobody stopped by choice. */
  readonly stuck: number;
}

export const waitsForYou = (a: TeamAgent): boolean =>
  a.yours || a.waits?.you === true;
const isStuck = (a: TeamAgent): boolean =>
  a.stands.is === "stuck" || (a.stands.is === "stopped" && !a.condition.chosen);

export const inTeam = (nodes: readonly TeamNode[]): InTeam =>
  nodes.reduce<InTeam>(
    (sum, { agent, below }) => {
      const under = inTeam(below);
      const waits = waitsForYou(agent);
      return {
        agents: sum.agents + 1 + under.agents,
        yours: sum.yours + (waits ? 1 : 0) + under.yours,
        stuck: sum.stuck + (!waits && isStuck(agent) ? 1 : 0) + under.stuck,
      };
    },
    { agents: 0, yours: 0, stuck: 0 },
  );
