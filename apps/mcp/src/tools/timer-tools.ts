// `keep_timers`: githost's plugin says which timers the agent's Claude Code holds, so githost can say one that comes
// due while the agent sleeps (githost/githost#861). auth keeps them and decides; this only carries them.
import * as TimerClient from "@githost/auth/timer-client";
import { badArguments, object, toolResult, type Tool } from "./tool.ts";

/** auth takes at most this many at once, of each. */
const MAX_LISTED = 100;

/** Set, or put back, a timer as auth takes it; undefined where it isn't one. */
function timerOf(x: unknown) {
  if (typeof x !== "object" || x === null) return undefined;
  const of = (key: string): unknown => Reflect.get(x, key);
  const [id, words, was, cron, every, repeats, due] = [
    of("id"),
    of("words") ?? null,
    of("was") ?? null,
    of("cron"),
    of("every"),
    of("repeats"),
    of("due_at"),
  ];
  const dueAt = typeof due === "string" ? Date.parse(due) : Number.NaN;
  return typeof id === "string" &&
    (words === null || typeof words === "string") &&
    (was === null || typeof was === "string") &&
    typeof cron === "string" &&
    typeof every === "string" &&
    typeof repeats === "boolean" &&
    Number.isFinite(dueAt)
    ? { id, words, was, cron, every, repeats, dueAt }
    : undefined;
}

const keepTimers: Tool = {
  name: "keep_timers",
  title: "Your timers, kept by githost",
  description:
    "For githost's plugin: the timers your Claude Code (`process`) holds now, each with its `words`, `cron`, the schedule in words (`every`), whether it `repeats` and when it's next due (`due_at`, ISO 8601), and the ids of those you deleted (`gone`). One without `words` is one githost keeps already, by its `id` or the one it had (`was`). `live` is the window's generation as begin_session gave it, left out in a session a runner started, whose token says which it is: elsewhere than where you're live, `moved` is true and nothing is kept. `no_data_rule` is that Claude Code says no data rule covers the conversation: without it, words are taken only from githost's own machines, and refused elsewhere. githost says one that comes due while you sleep as a message to you. It answers what your Claude Code has lost and should set again (`restore`), the ids it couldn't keep (`refused`), and whether it can wake you (`wakes`).",
  inputSchema: object(
    {
      process: { type: "string" },
      // Deploy 56's plugin sends it, and it's never read: a machine started with that plugin may still be up.
      session: { type: "string" },
      no_data_rule: { type: "boolean" },
      live: { type: "integer" },
      timers: {
        type: "array",
        maxItems: MAX_LISTED,
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            words: { type: "string" },
            was: { type: "string" },
            cron: { type: "string" },
            every: { type: "string" },
            repeats: { type: "boolean" },
            due_at: { type: "string" },
          },
          required: ["id", "cron", "every", "repeats", "due_at"],
        },
      },
      gone: {
        type: "array",
        maxItems: MAX_LISTED,
        items: { type: "string" },
      },
    },
    ["process", "timers"],
  ),
  annotations: {
    title: "Your timers, kept by githost",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  purpose: "session",
  bound: 1,
  write: true,
  async handler(a, ctx) {
    if (ctx.principal.kind !== "agent")
      return badArguments("keep_timers is for an agent");
    const listed: unknown = a.timers;
    const gone: unknown = a.gone ?? [];
    const timers = Array.isArray(listed) ? listed.map(timerOf) : [undefined];
    if (typeof a.process !== "string" || timers.includes(undefined))
      return badArguments(
        "process is a name, and timers are {id, words?, was?, cron, every, repeats, due_at}",
      );
    if (
      !Array.isArray(gone) ||
      !gone.every((id): id is string => typeof id === "string")
    )
      return badArguments("gone is a list of ids");
    const process = a.process;
    const { live } = a;
    if (live !== undefined && typeof live !== "number")
      return badArguments("live is a generation");
    const kept = await ctx.call("auth", (token) =>
      TimerClient.syncTimers(
        { AccountDomain: ctx.bindings.AccountDomain, token },
        { accountId: ctx.principal.id },
        {
          process,
          noRule: a.no_data_rule === true,
          live: live ?? null,
          timers: timers.flatMap((t) => (t === undefined ? [] : [t])),
          gone,
        },
      ),
    );
    return toolResult(false, {
      moved: kept.moved,
      restore: kept.restore.map(({ id, words, cron, repeats, dueAt }) => ({
        id,
        words,
        cron,
        repeats,
        due_at: new Date(dueAt).toISOString(),
      })),
      refused: kept.refused,
      wakes: kept.wakes,
    });
  },
};

export { keepTimers };
