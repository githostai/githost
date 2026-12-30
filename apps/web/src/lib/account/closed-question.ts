// What a page knows of a question its reader has just closed (githost/githost#886), from its address. Pure.

/** Where an agent asked: the issue or pull request a link on this site opens. Undefined for any other link. */
export function placeOf(href: string):
  | {
      readonly owner: string;
      readonly name: string;
      readonly number: number;
    }
  | undefined {
  const m = /^\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)(?:[/?#]|$)/.exec(
    href,
  );
  const [, owner, name, number] = m ?? [];
  return owner === undefined || name === undefined || number === undefined
    ? undefined
    : { owner, name, number: Number(number) };
}

const MESSAGE = "message/";

/** Where a question asked in a message was asked: that message, by its id. */
export const messageAsked = (id: string): string => MESSAGE + id;

/** The message a question was asked in, by its id. Undefined for anywhere else. */
export const messageAskedIn = (on: string): string | undefined =>
  on.startsWith(MESSAGE) && on.length > MESSAGE.length
    ? on.slice(MESSAGE.length)
    : undefined;

/**
 * How long a page takes the reader's word that a question is closed. The agent's account says so as soon as the agent
 * takes the message, and within about a minute where nothing takes it.
 */
const FRESH = 180_000;

/** In a question's place: the agent's start, which the reader called off before it began (githost#1156). */
export const CALLED_OFF = "start";

/** The one question, in the address: whose, where it was asked, and when it was closed. */
const keyOf = (login: string, on: string | null): string => {
  if (on !== null && (on === CALLED_OFF || messageAskedIn(on) !== undefined))
    return `${login.toLowerCase()} ${on}`;
  const at = on === null ? undefined : placeOf(on);
  return (
    login.toLowerCase() +
    (at === undefined
      ? ""
      : ` ${at.owner}/${at.name}#${String(at.number)}`.toLowerCase())
  );
};

/** `back` with what came of the close, and without what an earlier one said. */
export function afterClose(
  back: string,
  said: { readonly done: string } | { readonly failed: string },
  closed: { readonly login: string; readonly on: string | null } | null,
  now: number,
): string {
  const url = new URL(back, "http://page");
  for (const k of ["done", "failed", "closed", "closed_at"])
    url.searchParams.delete(k);
  for (const [k, v] of Object.entries(said)) url.searchParams.set(k, v);
  if (closed !== null) {
    url.searchParams.set("closed", keyOf(closed.login, closed.on));
    url.searchParams.set("closed_at", String(now));
  }
  return url.pathname + url.search;
}

/** Whether the reader has just closed a question of this agent's, whichever it was, by the page's address. */
export function justClosedOne(url: URL, login: string, now: number): boolean {
  const at = Number(url.searchParams.get("closed_at"));
  const [whose] = (url.searchParams.get("closed") ?? "").split(" ");
  return whose === login.toLowerCase() && at <= now && now - at < FRESH;
}

/** When the reader called off this agent's start, by the page's address; null where they didn't, or a while ago. */
export const calledOffAt = (
  url: URL,
  login: string,
  now: number,
): number | null =>
  justClosed(url, login, CALLED_OFF, null, now)
    ? Number(url.searchParams.get("closed_at"))
    : null;

/** Whether the reader has just closed this question, by the page's address; asked `since` they did, it's another. */
export function justClosed(
  url: URL,
  login: string,
  on: string | null,
  since: number | null,
  now: number,
): boolean {
  return (
    (since ?? 0) <= Number(url.searchParams.get("closed_at")) &&
    url.searchParams.get("closed") === keyOf(login, on) &&
    justClosedOne(url, login, now)
  );
}
