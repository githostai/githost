// What's stuck, for whoever runs the instance (githost/githost#854): the steps that must not be lost and have
// failed for half an hour or more, as the objects they wait in last told the directory (its stuck.ts). It's on a
// page for site administrators, as one line on their Home, and in their notifications: once when something is
// stuck, again when something worse is, and once when it's over.
//
// Theirs alone: a step's name and an object's number may tell of work its reader may not know of. What everyone
// is told says only what may be wrong, never where.
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { query, type Reads } from "@githost/directory/d1";
import { siteAdminsBetween } from "@githost/directory/read";
import {
  stuckMeansQuery,
  stuckQuery,
  type StuckRow,
} from "@githost/directory/stuck";
import {
  STUCK_SAYS,
  STUCK_TOLD,
  worstStuck,
  type StuckTold,
} from "@githost/lib/stuck-words";
import { UNSEEN } from "@githost/lib/stuck-unseen";
import * as InboxClient from "@githost/repo/inbox";
import * as AccountOps from "../account/account-ops.ts";
import { STUCK_TOLD_PAGE } from "../routes.ts";
import type * as Service from "../service/service.ts";
import { signService } from "../sign.ts";
import * as SignInD1 from "../signin/signin-d1.ts";
import {
  requireSiteAdmin,
  type SignInAccess,
} from "../signin/signin-service.ts";

/** Where an administrator sees each step. */
const PAGE = "/settings/instance/stuck";

/** The settings row that says what the administrators were last told. */
const TOLD = "stuckTold";

/** What they were last told: `means`, or that it's over (null); and the last login told, null once all were. */
interface Told {
  readonly means: StuckTold | null;
  readonly at: number;
  readonly after: string | null;
}

interface Bindings {
  readonly signin: Reads;
  readonly directory: Reads;
  readonly InboxDomain: DurableObjectNamespace;
  readonly SERVICE_KEYS: string;
}

/** The worst that what's stuck at `now` may mean; null while nothing is. One subrequest. */
async function worst(directory: Reads, now: number): Promise<StuckTold | null> {
  const rows = await query(directory, stuckMeansQuery(now));
  return worstStuck(rows.map((row) => row.means));
}

/** The steps that run for a codespace, though their names don't say so. A new one like that goes here too. */
const FOR_CODESPACES: readonly string[] = [
  // Asks whether a terminal or a tunnel may stay open: a codespace's, on its person's own Account.
  "relay/ask",
  // The time codespaces run, counted with that of agents on githost's machines.
  "machines/lapsed",
  "machines/lifted",
];

/**
 * Whether whose step it is would say that somebody has a codespace, which an administrator isn't told
 * (docs/api/codespaces.md): a codespace's own steps, and any of a computer's queue, which may be one.
 */
const showsCodespace = ({ kind, step }: StuckRow): boolean =>
  kind === "computers" ||
  step.includes("codespace") ||
  FOR_CODESPACES.includes(step);

/** What's stuck at `now`, and what couldn't be seen to be. One subrequest. */
async function stuckNow(directory: Reads, now: number): Promise<Service.Stuck> {
  const rows = await query(directory, stuckQuery(now));
  return {
    steps: rows.map((row) => ({
      ...row,
      number: showsCodespace(row) ? null : row.number,
    })),
    unseen: UNSEEN,
  };
}

/** GET /service/stuck: administrators (1), then the directory's list (1). */
async function getStuck(access: SignInAccess): Promise<Response> {
  await requireSiteAdmin(access);
  return AccountOps.json(await stuckNow(access.directory, Date.now()));
}

/** What was last told, from its stored row; undefined before the first, or where it can't be read. */
function toldFrom(
  rows: readonly { readonly key: string; readonly value: string }[],
): Told | undefined {
  const row = rows.find((r) => r.key === TOLD);
  if (row === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(row.value);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const said: unknown = Reflect.get(value, "means");
  const at: unknown = Reflect.get(value, "at");
  const after: unknown = Reflect.get(value, "after");
  const means = STUCK_TOLD.find((one) => one === said) ?? null;
  return typeof at === "number" && (after === null || typeof after === "string")
    ? { means, at, after }
    : undefined;
}

/**
 * What to tell now, given what was told last; undefined: nothing. One begun is told to everybody first. When what's
 * stuck now is less than what they were told, `after` is null: nobody is told, and it's kept, so that the worse is
 * told again if it comes back.
 */
function toTell(
  told: Told | undefined,
  now: StuckTold | null,
  at: number,
): Told | undefined {
  if (told !== undefined && told.after !== null) return told;
  const was = told?.means ?? null;
  if (now === null)
    return was === null ? undefined : { means: null, at, after: "" };
  if (now === was) return undefined;
  const worse =
    was === null || STUCK_TOLD.indexOf(now) < STUCK_TOLD.indexOf(was);
  return { means: now, at, after: worse ? "" : null };
}

/**
 * One run of the cron: a page of the administrators told, when there's something to tell. At most STUCK_COST
 * subrequests, and two when there's nothing. How many were told.
 */
async function tellStuck(env: Bindings, now: number): Promise<number> {
  const means = await worst(env.directory, now);
  const rows = await query(env.signin, SignInD1.settingsQuery());
  const told = toTell(toldFrom(rows), means, now);
  if (told === undefined) return 0;
  if (told.after === null) {
    await keepTold(env, told);
    return 0;
  }
  const admins = await siteAdminsBetween(
    env.directory,
    told.after,
    null,
    STUCK_TOLD_PAGE,
  );
  for (const { id } of admins)
    await InboxClient.deliver(
      {
        InboxDomain: env.InboxDomain,
        token: await signService({
          keys: env.SERVICE_KEYS,
          purpose: "deliver",
          aud: ["repo"],
          acting: { for: id },
          rid: crypto.randomUUID(),
        }),
      },
      { accountId: id },
      {
        event: "stuck:" + String(told.at),
        repo: null,
        subject: {
          type: "AccountNotice",
          id: "stuck",
          title:
            told.means === null
              ? "What was stuck in githost isn't any more."
              : STUCK_SAYS[told.means] + " githost keeps trying.",
          url: PAGE,
        },
        reason: "account",
        involved: null,
        actor: null,
        retiredMentionId: null,
        watch: null,
        state: null,
        look: false,
        admin: false,
        // Good news rings nobody: the line that said it takes these words, and is read.
        ...(told.means === null ? { settled: true } : {}),
        at: told.at,
      },
    );
  const last = admins.length < STUCK_TOLD_PAGE ? undefined : admins.at(-1);
  await keepTold(env, { ...told, after: last?.login ?? null });
  return admins.length;
}

/** Keep what they were last told. One subrequest. */
async function keepTold(env: Bindings, told: Told): Promise<void> {
  await SignInD1.write(SignInD1.writer(env.signin), [
    SignInD1.upsertSettingQuery(TOLD, told),
  ]);
}

export { getStuck, stuckNow, tellStuck, worst };
