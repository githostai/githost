// What a page's own failure leaves in the log. Astro logs whatever a page throws by itself, as the error's
// `stack`, whose first line repeats the message as it was, with whatever it quotes. So the stack is made the line
// failureLine would log, and the error goes on as itself: the error page still reads its status and its type.
import { failureLine } from "@githost/lib/failure-line";

/** `error`, with the stack Astro will log of it cleaned: thrown again by whoever caught it. */
export function forAstrosLog(route: string, error: unknown): unknown {
  // One that takes no new stack is thrown as it came: its answer matters more than its line.
  if (error instanceof Error)
    Reflect.set(error, "stack", failureLine("page " + route, error));
  return error;
}
