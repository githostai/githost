// An agent's computer that's offline, as its page calls it. auth names it to the person whose own it is, and to
// everyone where it's an organization's; anyone else is told whose it is (githost#994).
import type * as Session from "@githost/auth/session";

/** The computer an agent waits for, or works on, while it's offline. */
export interface AwayComputer {
  /** What a sentence calls it: "studio", or "mona's computer" to a reader who isn't told its name. */
  readonly called: string;
  /** Whether that's its own name. */
  readonly named: boolean;
}

/** An agent asleep because its computer went offline, and when it moves (auth's `lost`). */
export interface LostComputer
  extends AwayComputer, Pick<Session.Lost, "since" | "movesAt"> {}

type Told = Pick<Session.Offline, "account" | "computer">;

/** Whom to name for it: whoever's it is, where its own name isn't told. */
export const awayIds = (...told: readonly (Told | null)[]): number[] =>
  told.flatMap((t) =>
    t !== null && t.computer === null && t.account !== null ? [t.account] : [],
  );

const calledOf = (
  { account, computer }: Told,
  who: (id: number) => string,
): AwayComputer =>
  computer === null
    ? {
        called:
          account === null ? "its computer" : `${who(account)}'s computer`,
        named: false,
      }
    : { called: computer, named: true };

/** auth's `offline`, with `who` naming each account. */
export const awayOf = (
  offline: Told | null,
  who: (id: number) => string,
): AwayComputer | null => (offline === null ? null : calledOf(offline, who));

/** auth's `lost`, the same way. */
export const lostOf = (
  lost: Session.Lost | null,
  who: (id: number) => string,
): LostComputer | null =>
  lost === null
    ? null
    : {
        ...calledOf(lost, who),
        since: lost.since,
        movesAt: lost.movesAt,
      };

/** That it's offline: "Its computer, studio, is offline", or "mona's computer is offline". `whose`: "Its". */
export const isOffline = (
  { called, named }: AwayComputer,
  whose: string,
): string =>
  named ? `${whose} computer, ${called}, is offline` : `${called} is offline`;
