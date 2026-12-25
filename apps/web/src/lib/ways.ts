// The ways an agent with nothing to run on could use Claude (githost#870), said before anybody presses Start: on its
// start form (components/sessions/WaysToRun.astro), and on its page and message box while it hasn't started.

import type { InCodespaces } from "@githost/lib/held-words";
import { ownCodespacePath } from "./format.ts";
import {
  whereChoices,
  type ClaudeHere,
  type WhereCodespace,
  type WhereRunner,
} from "./where.ts";

/**
 * Where an account's Claude API key is set: its Codespaces secret ANTHROPIC_API_KEY, the form filled in but for the key.
 * githost holds it back to Anthropic, so no agent sees it. `elsewhere`: the secret already kept for other hosts or
 * calls, if any. When that's the key itself, a key for Claude goes in its place, on its own page.
 */
export function claudeKeyPath(
  owner: { readonly login: string; readonly org: boolean },
  elsewhere?: string,
): string {
  if (elsewhere === "ANTHROPIC_API_KEY")
    return owner.org
      ? `/orgs/${encodeURIComponent(owner.login)}/settings/secrets/codespaces/${elsewhere}`
      : secretPath(elsewhere);
  const at = owner.org
    ? `/orgs/${encodeURIComponent(owner.login)}/settings/secrets/codespaces/new`
    : "/settings/codespaces/secrets/new";
  return `${at}?name=ANTHROPIC_API_KEY&held=1&hosts=api.anthropic.com`;
}

/** One secret's page, where which agents use it is chosen. */
export const secretPath = (name: string): string =>
  `/settings/codespaces/secrets/${encodeURIComponent(name)}/edit`;

/** One of an organization's, where which repositories it's for is chosen. */
export const orgSecretPath = (org: string, name: string): string =>
  `/orgs/${encodeURIComponent(org)}/settings/secrets/codespaces/${encodeURIComponent(name)}`;

/** Between this browser's tabs: "who" is starting something and came for a way to run it, and "here", from the page that is. */
export const STARTING = "githost:starting";

/** Where a codespace is made for agents, on a repository where one is known. */
export const codespaceForAgents = (repo: string | null): string =>
  `/codespaces/new?${new URLSearchParams({ agents: "1", ...(repo === null ? {} : { repo }) }).toString()}`;

/** One way: where the agent would run, how it uses Claude there, and the page that sets it up. */
export interface Way {
  readonly icon: "device-desktop" | "terminal" | "key";
  readonly where: string;
  readonly how: string;
  readonly href: string;
  readonly act: string;
}

/** What a start could go to, as the viewer reads it. */
interface Places {
  readonly runners: readonly WhereRunner[];
  readonly codespaces: readonly WhereCodespace[];
  readonly inCodespaces: InCodespaces | null;
  readonly claude: ClaudeHere | null;
}

/** Whether a start would find nothing to run on. Where githost can't tell, it isn't said. */
export const nowhereToRun = (h: Places): boolean =>
  h.claude !== null &&
  whereChoices({ ...h, whose: "", maySet: false, starting: true }).length === 0;

/**
 * Whether an agent's first start, where nobody chose a place, would wait: none of the viewer's codespaces is signed in to
 * Claude where agents may work, and there's nothing else (auth's nextPlace `signedInOnly`).
 */
export const waitsForAWay = (h: Places): boolean =>
  !h.codespaces.some((c) => c.standingBy && c.signedIn === true) &&
  nowhereToRun({ ...h, codespaces: [], inCodespaces: null });

/** The codespace where signing in to Claude would start an agent that waits so; undefined: none. Nobody can where it couldn't start. */
export const signInAt = (
  codespaces: readonly WhereCodespace[],
): WhereCodespace | undefined =>
  codespaces.find(
    (c) => c.standingBy && c.signedIn !== true && c.state !== "Failed",
  );

/** The codespace an agent would wait for that couldn't start, where there's no other to sign in to; undefined: none. */
export const couldntStartAt = (
  codespaces: readonly WhereCodespace[],
): WhereCodespace | undefined =>
  signInAt(codespaces) === undefined
    ? codespaces.find((c) => c.standingBy && c.state === "Failed")
    : undefined;

/**
 * The ways open to the viewer, the likeliest first: most people have a Claude plan and no API key, and a plan works
 * only where they sign in themselves. A codespace goes before their own computer: nothing has to be installed, and it can
 * be made from a phone. Null where the agent has somewhere to run already, or where githost can't tell; none where only
 * an owner of its organization can set one up, whom the page then names. A plan's own token kept on githost is for site administrators, so it isn't offered.
 */
export function waysFor(
  h: Places & {
    /**
     * It has never run and nobody chose its place, so its start waits for whichever comes first: a codespace nobody has
     * signed in to Claude in is a way to set up, not a place.
     */
    readonly first?: boolean;
    /** The repository a codespace made for it opens on (first-start.ts onlyOwn); null or left out for none. */
    readonly repo?: string | null | undefined;
    /** Whether the viewer may set the owner's Claude key. */
    readonly maySet: boolean;
    readonly owner: {
      readonly login: string;
      readonly org: boolean;
      readonly mine: boolean;
    };
  },
): readonly Way[] | null {
  const { owner, claude, maySet } = h;
  const toSignIn =
    h.first === true &&
    h.codespaces.length > 0 &&
    h.codespaces.every((c) => c.standingBy && c.signedIn !== true) &&
    waitsForAWay(h);
  if (claude === null || !(toSignIn || nowhereToRun(h))) return null;
  if (!owner.mine && !maySet) return owner.org ? [] : null;
  const org = `/orgs/${encodeURIComponent(owner.login)}/settings`;
  const computer: Way = owner.org
    ? {
        icon: "device-desktop",
        where: `On a computer of ${owner.login}'s`,
        how: "With the Claude Code that's signed in there.",
        href: `${org}/runners#add-computer`,
        act: "Connect a computer",
      }
    : {
        icon: "device-desktop",
        where: "On your own computer",
        how: "With the Claude Code you're signed in to there, on your Claude plan.",
        href: "/settings/runners#add-computer",
        act: "Connect a computer",
      };
  // A codespace is one person's, so only their own agents work in it.
  const failed = couldntStartAt(h.codespaces);
  const made = signInAt(h.codespaces) ?? failed;
  const codespace: readonly Way[] = owner.org
    ? []
    : made !== undefined
      ? [
          {
            icon: "terminal",
            where: `In ${made.displayName}`,
            how:
              failed === undefined
                ? "Sign in to Claude in its terminal, with your plan."
                : "It couldn't start. Its page tries again, and says why if it can't.",
            href: ownCodespacePath(made.name),
            act: `Open ${made.displayName}`,
          },
        ]
      : [
          {
            icon: "terminal",
            where: "In a codespace of yours",
            how: "A computer in the cloud, where you sign in to Claude with your plan.",
            href: codespaceForAgents(h.repo ?? null),
            act: "Make a codespace",
          },
        ];
  return [...codespace, computer, ...keyWay(owner, claude, maySet)];
}

/**
 * What somebody choosing a computer for an agent that holds saved keys should know first: it can use none of them there
 * (githost#388). Undefined where it holds none, or no computer is offered.
 */
export function keysNotThere(
  short: string,
  keys: readonly { readonly name: string; readonly until: number | null }[],
  offered: {
    readonly runners: readonly unknown[];
    readonly ways: readonly Way[] | null;
  },
  now: number,
): string | undefined {
  const computer =
    offered.ways === null
      ? offered.runners.length > 0
      : offered.ways.some((w) => w.icon === "device-desktop");
  const which = keysHeld(keys, now);
  return !computer || which === undefined
    ? undefined
    : `${short} can use its ${which.named} on githost or in a codespace, not on somebody's own computer.`;
}

/** The saved keys an agent can use now, after "its": the one by name, more by how many. Undefined: none. */
function keysHeld(
  keys: readonly { readonly name: string; readonly until: number | null }[],
  now: number,
): { readonly named: string; readonly one: boolean } | undefined {
  const held = keys.filter((k) => k.until === null || k.until > now);
  const first = held[0];
  if (first === undefined) return undefined;
  return held.length === 1
    ? { named: `key ${first.name}`, one: true }
    : { named: `${String(held.length)} keys`, one: false };
}

/** What a start by writing means for an agent's saved keys, and the way to a start that has them. */
export interface KeysAtStart {
  readonly said: string;
  /** Links to the start form, where the place is chosen. */
  readonly act: string;
  /** After the link, ending its sentence. */
  readonly so: string;
}

/**
 * Said right after "Sending this starts it on …": whether it will have its saved keys, and what to do about it
 * (githost#1081). Undefined where it holds none, or no computer could be where it starts.
 */
export function keysAtStart(
  short: string,
  keys: readonly { readonly name: string; readonly until: number | null }[],
  /** where.ts startsOnComputer. */
  onComputer: "surely" | "maybe" | null,
  /** An organization's agents don't run in codespaces. */
  org: boolean,
  now: number,
): KeysAtStart | undefined {
  const which = keysHeld(keys, now);
  if (which === undefined || onComputer === null) return undefined;
  return {
    said:
      onComputer === "surely"
        ? `${short} can't use its ${which.named} there.`
        : `On a computer, ${short} can't use its ${which.named}.`,
    act: `Start it on githost${org ? "" : " or in a codespace"}`,
    so: ` to use ${which.one ? "it" : "them"}.`,
  };
}

/** The API key's own way: one to add, or one kept already that this agent isn't chosen for. */
function keyWay(
  owner: { readonly login: string; readonly org: boolean },
  claude: ClaudeHere,
  maySet: boolean,
): readonly Way[] {
  const kept = claude.containers ? claude.credential : null;
  if (!maySet || kept === null) return [];
  if (kept.state === "none")
    return [
      {
        icon: "key",
        where: "On githost, with an Anthropic API key",
        how: `Anthropic bills the key for what your agents use. No agent is ever shown it.${
          kept.elsewhere === undefined
            ? ""
            : ` ${kept.elsewhere}, which you keep now, can't be used for messages to Claude.`
        }`,
        href: claudeKeyPath(owner, kept.elsewhere),
        act: "Add an API key",
      },
    ];
  if (kept.state === "not-chosen")
    return [
      {
        icon: "key",
        where: "On githost, with the key you keep",
        how: `${kept.secret} isn't for this agent yet. Choose which agents may use it.`,
        href: owner.org
          ? orgSecretPath(owner.login, kept.secret)
          : secretPath(kept.secret),
        act: "Open the key",
      },
    ];
  return [];
}
