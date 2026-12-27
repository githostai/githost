// The name a link gives a request asked again, and the words that go in the new agent's box (asked-again.ts reads them).

/** As many characters as the start form's box takes. */
export const START_MAX = 10_000;
/** As much of what the first agent last said as goes along. */
const SAID_MAX = 1_000;
/** The link's name for what was asked of `login` at `setAt`. */
export const againRef = (login: string, setAt: number): string =>
  `${login}@${String(setAt)}`;

/** What a link or a form names; null where that's no request at all. */
export function againAsked(
  typed: string | null,
): { readonly login: string; readonly setAt: number } | null {
  const [, login, setAt] =
    /^([\w.-]{1,39}\/[\w.-]{1,39})@(\d{1,15})$/.exec(typed ?? "") ?? [];
  return login === undefined || setAt === undefined
    ? null
    : { login, setAt: Number(setAt) };
}

/** What goes in the box. Pure. */
export function againWords(q: {
  readonly sentence: string;
  readonly body: string;
  readonly said: string | null;
  readonly of: string;
}): {
  /** All that goes in the box: the sentence, its brief, and what the first agent last said about it. */
  readonly words: string;
  /** The brief was too long for the box. */
  readonly briefLeft: boolean;
} {
  const text = q.said?.trim() ?? "";
  const cut =
    text.length > SAID_MAX ? `${text.slice(0, SAID_MAX).trimEnd()}…` : text;
  const said =
    cut === ""
      ? ""
      : `${q.of} began on this. What it last said about it:\n\n${cut}`;
  const all = (body: string): string =>
    [q.sentence, body, said].filter((x) => x !== "").join("\n\n");
  const body = q.body.trim();
  const whole = all(body);
  return whole.length <= START_MAX
    ? { words: whole, briefLeft: false }
    : { words: all(""), briefLeft: true };
}
