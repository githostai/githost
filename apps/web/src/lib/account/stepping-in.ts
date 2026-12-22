// Why a site administrator steps into somebody else's account, repository or organization (githost#766): asked by
// every page that does it (components/WhyStepIn.astro), and told to whoever it happens to, in those words.
import { MAX_REASON, reasonOf } from "@githost/lib/reason";

/** The field's name in each form. */
export const WHY_FIELD = "step_in_why";
export { MAX_REASON };

/** Said when a form came without it. */
export const WHY_MISSING =
  "Say why. Whoever it happens to is told, in your words.";

/** The reason a form carries; undefined where it carries none. */
export function whyOf(form: FormData): string | undefined {
  const v = form.get(WHY_FIELD);
  return typeof v === "string" ? reasonOf(v) : undefined;
}

/** Whether the form asked for one, and got none: the act isn't done until it's said. */
export const whyMissing = (form: FormData): boolean =>
  form.has(WHY_FIELD) && whyOf(form) === undefined;
