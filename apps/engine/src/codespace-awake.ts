// When a person's own codespace goes to sleep (githost/program#474). Everything that reaches it is one of two
// kinds, and githostd keeps when each last happened (`GET /used` on the machine's door):
//
// - a clear act: its person typed, saved a file or opened something; an agent worked; somebody asked for it.
// - a sign: anything else that passed. It may be a person at an editor over SSH, or an open page
//   that talks to itself with nobody there. Nothing in the bytes tells the two apart.
//
// So a sign puts off the idle time, but only for UNUSED_MS after the last clear act. Without the second
// limit, a tab left open would keep a codespace up for ever.

/**
 * How long signs alone keep it up after the last clear act. A guess: long enough for an afternoon in an
 * editor of one's own, short enough that a page left open overnight doesn't use up the month.
 */
const UNUSED_MS = 4 * 60 * 60_000;

/** `idle`: nothing at all reached it for its idle time. `unused`: signs did, and nobody clearly did anything. */
type AsleepWhy = "idle" | "unused";

const isAsleepWhy = (why: string | undefined): why is AsleepWhy =>
  why === "idle" || why === "unused";

/** When each last happened, ms. A clear act is a sign too, so `signAt` is never the earlier. */
interface Used {
  readonly actAt: number;
  readonly signAt: number;
}

/** The later of each. */
const later = (a: Used, b: Used): Used => {
  const actAt = Math.max(a.actAt, b.actAt);
  return { actAt, signAt: Math.max(a.signAt, b.signAt, actAt) };
};

/** When it goes to sleep if nothing more happens, and why. An idle time longer than UNUSED_MS stands. */
function sleepsAt(
  used: Used,
  idleMs: number,
): { readonly at: number; readonly why: AsleepWhy } {
  const idle = used.signAt + idleMs;
  const unused = used.actAt + Math.max(UNUSED_MS, idleMs);
  return idle <= unused
    ? { at: idle, why: "idle" }
    : { at: unused, why: "unused" };
}

export { UNUSED_MS, isAsleepWhy, later, sleepsAt, type AsleepWhy, type Used };
