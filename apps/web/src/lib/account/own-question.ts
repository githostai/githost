// An answer to a question of the agent's own, as its card's form sends it (OwnQuestion.astro, githost/githost#948).

/** The answer to one of the questions asked at once: the choices by their place, the person's own words, or both. */
interface Reply {
  readonly picked: readonly number[];
  readonly words: string | null;
}

/** As many as Claude Code may ask at once, and more: a form that says otherwise isn't the card's. */
const MOST = 16;

/** The form's names for the `i`th question's choices and words. */
const pickName = (i: number): string => `pick-${String(i)}`;
const wordsName = (i: number): string => `words-${String(i)}`;

/** One reply for each question, in order; null where the form isn't the card's. `missing`: the first with no answer. */
function repliesIn(
  form: FormData,
): {
  readonly replies: readonly Reply[];
  readonly missing: number | null;
} | null {
  const count = Number(form.get("asks"));
  if (!Number.isInteger(count) || count < 1 || count > MOST) return null;
  const replies: Reply[] = [];
  for (let i = 0; i < count; i++) {
    const typed = form.get(wordsName(i));
    const words = typeof typed === "string" ? typed.trim() : "";
    // "Something else" is the empty value: a radio can't be taken back by itself.
    const given = form.getAll(pickName(i)).filter((v) => v !== "");
    const picked = given.map(Number);
    if (picked.some((n) => !Number.isInteger(n) || n < 0)) return null;
    replies.push({
      picked: [...new Set(picked)].toSorted((a, b) => a - b),
      words: words === "" ? null : words,
    });
  }
  const missing = replies.findIndex(
    (r) => r.picked.length === 0 && r.words === null,
  );
  return { replies, missing: missing === -1 ? null : missing };
}

export { pickName, repliesIn, wordsName };
export type { Reply };
