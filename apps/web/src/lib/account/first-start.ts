// Where an agent that has never started would start, for the box its first words are written in (githost#969): its own
// page has all this read already, and the page of its messages asks for it here.
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import {
  startsOnComputer,
  startsWhere,
  type ClaudeHere,
  type WhereCodespace,
  type WhereRunner,
} from "../where";
import { waitsForAWay } from "../ways";
import { placeOf } from "./place";
import { listPlaces } from "./runners";
import { claudeHere } from "./start";

/** Whether nothing its owner has would run a first start for certain, so what githost itself can do is worth asking. */
export const mayLackPlace = (
  runners: readonly WhereRunner[],
  codespaces: readonly WhereCodespace[],
): boolean =>
  !runners.some((r) => r.kind !== "container") &&
  !codespaces.some((c) => c.standingBy && c.signedIn === true);

/**
 * The Claude credential its organization keeps for chosen repositories, by its secret's name, where its start waits
 * since it works in none of them; else null.
 */
export const keyElsewhere = (
  claude: ClaudeHere | null,
  waitsToStart: number | null,
): string | null =>
  waitsToStart !== null &&
  claude?.credential?.state === "kept" &&
  claude.credential.byRepo === true
    ? (claude.credential.secret ?? "ANTHROPIC_API_KEY")
    : null;

export interface FirstStart {
  /** After "Sending this starts it": "on laptop". Null where the reader isn't told. */
  readonly startsOn: string | null;
  /** Whether that's somebody's own computer, where saved keys don't work (where.ts startsOnComputer). */
  readonly onComputer: "surely" | "maybe" | null;
  /** There's nothing it could start on. */
  readonly noWay: boolean;
}

/** Bounds, in subrequests: its owner's computers and codespaces 1, its place 1, and what githost could run 1: 3 at most. */
export async function firstStart(
  s: Services,
  agent: {
    readonly id: number;
    readonly ownerId: number;
    readonly owner: string;
  },
  viewer: string,
  waitsToStart: number | null,
): Promise<FirstStart> {
  const [places, place] = await Promise.all([
    listPlaces(s, { id: agent.ownerId, login: agent.owner }).catch(
      (e: unknown) => {
        // Another owner's computers aren't the viewer's to list.
        if (e instanceof HttpError && (e.status === 403 || e.status === 404))
          return { runners: [], codespaces: [], inCodespaces: null };
        throw e;
      },
    ),
    placeOf(s, agent.ownerId, agent.id),
  ]);
  const { runners, codespaces } = places;
  const claude = mayLackPlace(runners, codespaces)
    ? await claudeHere(s, agent.ownerId, agent.id)
    : null;
  return {
    startsOn:
      place === null
        ? null
        : startsWhere(
            place,
            runners,
            codespaces,
            agent.owner === viewer ? "your" : `${agent.owner}'s`,
          ),
    onComputer:
      place === null ? null : startsOnComputer(place, runners, codespaces),
    noWay:
      keyElsewhere(claude, waitsToStart) !== null ||
      waitsForAWay({
        runners,
        codespaces,
        inCodespaces: place?.codespaces ?? places.inCodespaces,
        claude,
      }),
  };
}
