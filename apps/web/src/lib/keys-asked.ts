// An agent's ask for a key it lacks, as the person who may give it reads it: waiting, or how it was answered and what
// became of the key since. Pure, so it's tested without a Worker.
import type * as Inbound from "@githost/lib/inbound";
import type * as KeyPlace from "@githost/lib/key-place";
import type { UsedIn } from "./keys-held";

/** An agent's ask for a key it lacks, as a person answers it. */
export interface KeyAsk {
  readonly id: number;
  /** `owner/name`; undefined when the directory has it no more. */
  readonly agent: string | undefined;
  readonly name: string;
  /** Where the agent would have it go: its suggestion, never what's saved. */
  readonly place: KeyPlace.Place;
  /** Why, in the agent's words. */
  readonly why: string;
  readonly askedAt: number;
  /** Where the agent said it was working; for an ask of a repository's key, that's the repository, and undefined. */
  readonly in: UsedIn | undefined;
  /** The service githost knows by this name, and the hosts its keys go to; null for a name it doesn't know. */
  readonly usual: {
    readonly service: string;
    readonly hosts: readonly string[];
  } | null;
  /** Every asked host is one of the usual ones, compared whole. */
  readonly usualHosts: boolean;
}

/** What the agent's machine said of a key given while it ran: `notSet` null, it's set there. */
export interface KeyThere {
  readonly at: number;
  readonly notSet: Inbound.KeyNotSet | null;
}

/** One ask, waiting or over. */
export interface AskedKey {
  readonly ask: KeyAsk;
  /** How it was answered; null while it waits. */
  readonly over: {
    readonly at: number;
    /** Undefined for someone the directory has no more. */
    readonly by: string | undefined;
    readonly byViewer: boolean;
    readonly given: boolean;
    /** A no's reason, in the words of whoever said it. */
    readonly because: string | null;
  } | null;
  /** The key of that name there is now; null for none. */
  readonly key: {
    readonly number: number;
    readonly hosts: readonly string[];
    /** Whether the agent has it, and what its machine said: undefined where it hasn't. */
    readonly has: { readonly there: KeyThere | null } | undefined;
  } | null;
}

/** The addresses an ask names that a saved key doesn't go to. */
export const beyond = (
  asked: readonly string[],
  hosts: readonly string[],
): string[] => asked.filter((h) => !hosts.includes(h));

const NOT_SET: Readonly<
  Record<Inbound.KeyNotSet, (agent: string, name: string) => string>
> = {
  "next-start": (agent) =>
    `${agent} has it when it next starts. You've nothing more to do.`,
  "name-taken": (agent, name) =>
    `${agent} already has another key or secret called ${name} where it's running, and keeps using that one until it next starts. Then it has whichever is nearer to its work.`,
  "no-room": (agent) =>
    `${agent} has keys for as many addresses as its machine takes. Take away one it doesn't need, and it has this one when it next starts.`,
  "no-host": () =>
    "It's only for addresses of githost's own or Claude's, and no saved key is sent there.",
  "not-given": (agent) =>
    `${agent} can't use it where it's working now, or it was taken away since.`,
};

/** What became of a key given to an agent, in a sentence or two for whoever gave it. */
export function became(
  agent: string,
  name: string,
  key: AskedKey["key"],
): string {
  if (key === null) return "The key has been removed since.";
  if (key.has === undefined) return `${agent} doesn't have it anymore.`;
  const { there } = key.has;
  if (there === null)
    return `${agent} is told as soon as it can use it. You've nothing more to do.`;
  return there.notSet === null
    ? `${agent} has it now, and has been told.`
    : NOT_SET[there.notSet](agent, name);
}
