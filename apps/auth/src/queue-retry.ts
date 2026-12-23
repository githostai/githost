// How auth's queue consumers wait between tries. Data only: the Worker's config reads it too (resources.ts).

const SOON = [2, 10, 30];
const KEPT = [2, 10, 30, 60, 300, 900, 1800, 3600];

const START = [2, 10, 30, 60, 300, 900, 1800];

const at = (delays: readonly number[], attempts: number): number =>
  delays[Math.min(Math.max(attempts, 1), delays.length) - 1] ?? 2;

/**
 * Seconds before a failed message's next try, by its attempts so far: short, since an agent is
 * waiting, and growing, so a callee that's down isn't hammered. Past the last, the queue's
 * max_retries sends it to githost-dead.
 */
const retryDelay = (attempts: number): number => at(SOON, attempts);

/**
 * The same for a start somebody asked for: with the queue's ten retries, over two hours, since a start that comes late
 * is worth more than one they must ask for again. Past the last, githost-dead tells them.
 */
const startDelay = (attempts: number): number => at(START, attempts);

/** The same for work that ends somebody's access, which nothing else would do: soon at first, then hourly. */
const keptDelay = (attempts: number): number => at(KEPT, attempts);

/**
 * Its retries: about three days. Cloudflare deletes a message four days old without a word, so the last must
 * come before, for githost-dead to say what never happened. At most 100, Cloudflare's own.
 */
const KEPT_RETRIES = 80;

/** The failed try, some 20 minutes in, from which each one is logged as STUCK: nothing brief lasts so long. */
const STUCK_FROM = 7;

export { KEPT_RETRIES, STUCK_FROM, keptDelay, retryDelay, startDelay };
