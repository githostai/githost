// Hearing of a newer githost (githost/githost#664; docs/selfhost/upgrading.md): about once a day auth's
// cron reads the public list of releases from GitHub, and tells each site administrator, once, of one that
// fixes a security fault in the version they run. Any other newer release is only on their settings page.
//
// Why GitHub and not githost.ai: Cloudflare puts the domain a Worker belongs to on every request it sends
// (CF-Worker), so whoever serves the list can see which site asked. GitHub can; the people who make
// githost can't. The settings page says so, and turns it off.
//
// The first read waits a day after the instance has its administrator, so there's time to say no. What's
// known is rows of the signin database's settings: whether to read, and what was last read and told.
// A quiet minute costs one read.
//
// The same switch and the same runs read the newest githost-runner once an hour (./runner-release.ts,
// githost/githost#1177), so a computer's page can say when its own is behind. It has a row of its own, and
// goes to everybody with the sign-in info, which reads these rows anyway: no page waits on GitHub for it.
import { failureLine } from "@githost/lib/failure-line";
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { query, type Query, type Reads } from "@githost/directory/d1";
import { siteAdminsBetween } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as InboxClient from "@githost/repo/inbox";
import { RELEASES_TOLD_PAGE } from "../routes.ts";
import { capped, cappedBytes } from "../oauth/client-document.ts";
import type * as Service from "../service/service.ts";
import { signService } from "../sign.ts";
import * as SignInD1 from "../signin/signin-d1.ts";
import { settingsFrom } from "../signin/signin-ops.ts";
import {
  OWN,
  newerThan,
  parseReleases,
  type NewerRelease,
  type Release,
} from "./release.ts";
import {
  parseFormula,
  storedRunnerRelease,
  type RunnerRelease,
} from "./runner-release.ts";
import * as RunnerListTold from "./runner-list-told.ts";
import * as RunnerList from "./runner-list.ts";

/** The public list: `releases.json` in githost's mirror on GitHub. */
const LIST_URL =
  "https://raw.githubusercontent.com/githostai/githost/main/releases.json";
/** What both install scripts take the newest githost-runner's version from. */
const FORMULA_URL =
  "https://raw.githubusercontent.com/githostai/homebrew-tap/HEAD/Formula/githost-runner.rb";
/** The signed list of the versions a computer may take by itself (./runner-list.ts). */
const RUNNER_LIST_URL =
  "https://raw.githubusercontent.com/githostai/homebrew-tap/HEAD/runner-versions.txt";
/** The key that signs it: 32 bytes in base64. */
const RUNNER_LIST_KEY = "GbSsUXuyII3dPGwyYNZp6O6/nANuKMPAM8nLvf9UCA4=";
/**
 * Whether administrators are told when the list can't be used. Not until a page can turn updating by itself on
 * (githost/githost#1182): until then it would be news of something they can't have. The log says it either way.
 */
const RUNNER_LIST_TELLS: boolean = false;
/** How long between reads, and before the first. */
const READ_EVERY_MS = 24 * 3_600_000;
/** How long between reads of the newest githost-runner: a release may be the mend somebody is waiting for. */
const RUNNER_EVERY_MS = 3_600_000;
/** How soon a read that failed is tried again. */
const RETRY_MS = 3_600_000;
const READ_TIMEOUT_MS = 10_000;
/** The largest list taken. */
const LIST_MAX = 256 * 1024;
/** The administrators one run tells. */
const TOLD_PAGE = RELEASES_TOLD_PAGE;

/** The settings rows: whether to read the list (absent: yes), and what's known. */
const READING = "releasesRead";
const KNOWN = "releasesKnown";
const RUNNER = "runnerNewest";
const LIST_TOLD = "runnerListTold";

/** What was last read, and who was told of what. */
interface Known {
  /** When to read next. */
  readonly next: number;
  /** When it was last read; null: never. */
  readonly heard: number | null;
  /** The releases published then that the build reading them didn't have. */
  readonly published: readonly Release[];
  /** The newest urgent release told of, and the last login told: "" before the first, null once all have been. */
  readonly told: {
    readonly version: string;
    readonly at: number;
    readonly after: string | null;
  } | null;
}

interface Bindings {
  readonly signin: Reads;
  readonly directory: Reads;
  readonly InboxDomain: DurableObjectNamespace;
  readonly SERVICE_KEYS: string;
}

type SettingRow = { readonly key: string; readonly value: string };

function stored(rows: readonly SettingRow[], key: string): unknown {
  const row = rows.find((r) => r.key === key);
  if (row === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(row.value);
    return value;
  } catch {
    return undefined;
  }
}

function toldFrom(value: unknown): Known["told"] {
  if (typeof value !== "object" || value === null) return null;
  const version: unknown = Reflect.get(value, "version");
  const at: unknown = Reflect.get(value, "at");
  const after: unknown = Reflect.get(value, "after");
  return typeof version === "string" &&
    typeof at === "number" &&
    (after === null || typeof after === "string")
    ? { version, at, after }
    : null;
}

/** What's known, from its stored row; undefined before the first run, or where it can't be read. */
function knownFrom(rows: readonly SettingRow[]): Known | undefined {
  const value = stored(rows, KNOWN);
  if (typeof value !== "object" || value === null) return undefined;
  const next: unknown = Reflect.get(value, "next");
  const heard: unknown = Reflect.get(value, "heard");
  const published: unknown = Reflect.get(value, "published");
  if (typeof next !== "number") return undefined;
  return {
    next,
    heard: typeof heard === "number" ? heard : null,
    published: parseReleases({ releases: published }) ?? [],
    told: toldFrom(Reflect.get(value, "told")),
  };
}

/** When to read the newest githost-runner next, and what was last read. */
interface RunnerKnown {
  readonly next: number;
  readonly newest: RunnerRelease | undefined;
}

/** What's known of it; due at once where nothing is, as on an instance from before it was read. */
function runnerKnown(rows: readonly SettingRow[]): RunnerKnown {
  const value = stored(rows, RUNNER);
  if (typeof value !== "object" || value === null)
    return { next: 0, newest: undefined };
  const next: unknown = Reflect.get(value, "next");
  return {
    next: typeof next === "number" ? next : 0,
    newest: storedRunnerRelease(Reflect.get(value, "newest")),
  };
}

const keepRunner = (known: RunnerKnown): Query<{ key: string }[]> =>
  SignInD1.upsertSettingQuery(RUNNER, known);

const isReading = (rows: readonly SettingRow[]): boolean =>
  stored(rows, READING) !== false;

const keep = (known: Known): Query<{ key: string }[]> =>
  SignInD1.upsertSettingQuery(KNOWN, known);

/** A public file on GitHub, or undefined where GitHub didn't give it. One subrequest. */
async function readPublic(
  url: string,
  accept: string,
): Promise<string | undefined> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      headers: { Accept: accept, "User-Agent": "githost" },
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      console.warn(`releases: ${url} answered ${String(response.status)}`);
      return undefined;
    }
    return await capped(response, LIST_MAX);
  } catch (error) {
    console.warn(failureLine(`releases: ${url} couldn't be read`, error));
    return undefined;
  }
}

/** The published list, or undefined where GitHub didn't give one. One subrequest. */
async function readList(): Promise<readonly Release[] | undefined> {
  const text = await readPublic(LIST_URL, "application/json");
  if (text === undefined) return undefined;
  try {
    return parseReleases(JSON.parse(text));
  } catch (error) {
    console.warn(failureLine("releases: the list isn't JSON", error));
    return undefined;
  }
}

/** The list GitHub didn't give: one fault, however GitHub failed, so a bad night is told of once. */
function unread(how: string): RunnerList.Refused {
  console.warn(`releases: ${RUNNER_LIST_URL} ${how}`);
  return RunnerList.refuse("GitHub didn't give it");
}

/** The list, why it isn't taken, or that there's none; a file GitHub didn't give is one that isn't taken. One subrequest. */
async function readRunnerVersions(
  key: string,
): Promise<RunnerList.RunnerList | RunnerList.Refused | "missing"> {
  try {
    const response = await fetch(RUNNER_LIST_URL, {
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      headers: { Accept: "text/plain", "User-Agent": "githost" },
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return response.status === 404
        ? "missing"
        : unread(`answered ${String(response.status)}`);
    }
    const file = await cappedBytes(response, RunnerList.LIST_MAX);
    return file === undefined
      ? RunnerList.refuse("it's too large")
      : await RunnerList.readRunnerList(file, key);
  } catch (error) {
    return unread(failureLine("couldn't be read", error));
  }
}

/** What's kept of the list. One subrequest. */
async function keptRunnerList(signin: Reads): Promise<RunnerList.KeptList> {
  const [row] = await query(signin, SignInD1.runnerListQuery());
  return row === undefined
    ? RunnerList.NOTHING_KEPT
    : await RunnerList.storedList(row);
}

/** What the administrators have been told of the list. */
const listTold = (rows: readonly SettingRow[]): RunnerListTold.ListTold =>
  RunnerListTold.storedTold(stored(rows, LIST_TOLD));

const keepListTold = (
  told: RunnerListTold.ListTold,
): Query<{ key: string }[]> => SignInD1.upsertSettingQuery(LIST_TOLD, told);

/**
 * Read the signed list, and keep what came of it, and what to tell of that: `told` is what administrators have been
 * told, undefined where they aren't. Three subrequests. Each read leaves a line in the log, a good one too, so a log
 * without any says it isn't being read.
 */
async function hearRunnerList(
  signin: Reads,
  told: RunnerListTold.ListTold | undefined,
  key: string,
  now: number,
): Promise<void> {
  const [kept, read] = await Promise.all([
    keptRunnerList(signin),
    readRunnerVersions(key),
  ]);
  const { held, ...rest } = RunnerList.keptFrom(read, kept, now);
  if (rest.fault !== undefined)
    console.warn(
      `releases: githost-runner's signed list: ${rest.fault.refused}`,
    );
  await SignInD1.write(SignInD1.writer(signin), [
    SignInD1.keepRunnerListQuery(held, rest),
    ...(told === undefined
      ? []
      : [keepListTold(RunnerListTold.toldAfter(rest.fault, told, now))]),
  ]);
  // Once it's kept, so a good line never stands for a list that wasn't.
  if (rest.fault === undefined)
    console.log(
      `releases: githost-runner's signed list: ${held === undefined ? "none yet" : `number ${String(held.number)}`}`,
    );
}

/**
 * Read the newest githost-runner, keeping what was known where it can't be, then the signed list. Five subrequests.
 * The list fails by itself: whatever is wrong with it, a page still says there's a newer version, and the next read
 * of both is in an hour, not in the next minute.
 */
async function hearRunner(
  env: Bindings,
  rows: readonly SettingRow[],
  now: number,
  key: string,
  tells: boolean,
): Promise<void> {
  const known = runnerKnown(rows);
  const text = await readPublic(FORMULA_URL, "text/plain");
  const newest = text === undefined ? undefined : parseFormula(text);
  if (text !== undefined && newest === undefined)
    console.warn("releases: githost-runner's formula names no version");
  await SignInD1.write(SignInD1.writer(env.signin), [
    keepRunner({
      next: now + RUNNER_EVERY_MS,
      newest: newest ?? known.newest,
    }),
  ]);
  try {
    await hearRunnerList(
      env.signin,
      tells ? listTold(rows) : undefined,
      key,
      now,
    );
  } catch (error) {
    console.warn(
      failureLine(
        "releases: githost-runner's signed list: it wasn't kept",
        error,
      ),
    );
  }
}

/** Read the list, trying again in an hour if it can't be. Three subrequests. */
async function hear(
  env: Bindings,
  known: Known,
  own: readonly Release[],
  now: number,
): Promise<void> {
  const writer = SignInD1.writer(env.signin);
  // Before the read, so a run that dies partway isn't repeated every minute.
  await SignInD1.write(writer, [keep({ ...known, next: now + RETRY_MS })]);
  const published = await readList();
  if (published === undefined) return;
  await SignInD1.write(writer, [
    keep({
      ...known,
      next: now + READ_EVERY_MS,
      heard: now,
      published: newerThan(own, published),
    }),
  ]);
}

/** A line for the administrators, on their settings page of githost's version. */
interface Notice {
  readonly event: string;
  readonly id: string;
  readonly title: string;
  readonly at: number;
}

/**
 * Tell the next page of administrators after `after`: a page, and a delivery each. How many, and the last where there
 * may be more.
 */
async function tellAdmins(
  env: Bindings,
  after: string,
  { event, id: subject, title, at }: Notice,
): Promise<{ readonly told: number; readonly last: string | undefined }> {
  const admins = await siteAdminsBetween(env.directory, after, null, TOLD_PAGE);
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
        event,
        repo: null,
        subject: {
          type: "AccountNotice",
          id: subject,
          title,
          url: "/settings/instance/version",
        },
        reason: "account",
        involved: null,
        actor: null,
        retiredMentionId: null,
        watch: null,
        state: null,
        look: false,
        admin: false,
        at,
      },
    );
  return {
    told: admins.length,
    last: admins.length < TOLD_PAGE ? undefined : admins.at(-1)?.login,
  };
}

/** Tell the next page of administrators of an urgent release, and keep how far it got. */
async function tell(
  env: Bindings,
  known: Known,
  told: { version: string; at: number; after: string },
): Promise<number> {
  const page = await tellAdmins(env, told.after, {
    event: "release:" + told.version,
    id: "release",
    title:
      "githost " +
      told.version +
      " fixes a security fault in the version you run. Update as soon as you can.",
    at: told.at,
  });
  await SignInD1.write(SignInD1.writer(env.signin), [
    keep({ ...known, told: { ...told, after: page.last ?? null } }),
  ]);
  return page.told;
}

/** The same, of githost-runner's list: that it can't be used, or can again. */
async function tellOfList(
  env: Bindings,
  told: RunnerListTold.ListTold,
  telling: RunnerListTold.Telling,
): Promise<number> {
  const page = await tellAdmins(env, telling.after, {
    event: "runner-list:" + String(telling.at),
    id: "runner-list",
    title: telling.title,
    at: telling.at,
  });
  await SignInD1.write(SignInD1.writer(env.signin), [
    keepListTold(RunnerListTold.toldUpTo(told, page.last)),
  ]);
  return page.told;
}

/**
 * One run of the cron: at most RELEASES_COST subrequests. How many administrators it told. `own` is this
 * build's releases, `listKey` signs the list of githost-runner's, and `listTells` is whether administrators hear of
 * a fault in it; a test gives its own.
 */
async function followReleases(
  env: Bindings,
  now: number,
  own: readonly Release[] = OWN,
  listKey: string = RUNNER_LIST_KEY,
  listTells: boolean = RUNNER_LIST_TELLS,
): Promise<number> {
  const rows = await query(env.signin, SignInD1.settingsQuery());
  // Nobody runs this githost yet, so nobody could have said no.
  if (settingsFrom(rows).claimed === null) return 0;
  const known = knownFrom(rows);
  if (known === undefined) {
    await SignInD1.write(SignInD1.writer(env.signin), [
      keep({
        next: now + READ_EVERY_MS,
        heard: null,
        published: [],
        told: null,
      }),
      keepRunner({ next: now + READ_EVERY_MS, newest: undefined }),
    ]);
    return 0;
  }
  const urgent = newerThan(own, known.published).find((r) => r.urgent);
  if (urgent !== undefined) {
    const told =
      known.told?.version === urgent.version
        ? known.told
        : { version: urgent.version, at: now, after: "" };
    if (told.after !== null)
      return await tell(env, known, { ...told, after: told.after });
  }
  if (!isReading(rows)) return 0;
  const told = listTold(rows);
  if (listTells && told.telling !== undefined)
    return await tellOfList(env, told, told.telling);
  // One read a run, so a run costs no more than it did; the other waits for the next, two minutes on.
  if (now >= known.next) await hear(env, known, own, now);
  else if (now >= runnerKnown(rows).next)
    await hearRunner(env, rows, now, listKey, listTells);
  return 0;
}

/**
 * The newest githost-runner this githost has heard of, from the settings' rows; undefined before it has, and
 * where it's told not to look, since what it last heard would then be taken for the newest forever.
 */
function newestRunner(rows: readonly SettingRow[]): RunnerRelease | undefined {
  return isReading(rows) ? runnerKnown(rows).newest : undefined;
}

/** What an administrator's page shows. `build`: which upload answers, and when it was made. One subrequest. */
async function readStanding(
  signin: Reads,
  build: {
    readonly commit: string | null;
    readonly deployedAt: number | null;
    readonly release: string | undefined;
  },
): Promise<Omit<Service.InstanceVersion, "stuck">> {
  const rows = await query(signin, SignInD1.settingsQuery());
  const known = knownFrom(rows);
  const newer: readonly NewerRelease[] = newerThan(OWN, known?.published ?? []);
  return {
    commit: build.commit,
    deployedAt: build.deployedAt,
    release: OWN[0]?.version ?? null,
    exact: build.release !== undefined && build.release === OWN[0]?.version,
    reading: isReading(rows),
    heardAt: known?.heard ?? null,
    newer: newer.map((r) => ({
      version: r.version,
      date: r.date,
      changes: r.changes,
      before: r.before ?? null,
      securitySince: r.security?.since ?? null,
      urgent: r.urgent,
    })),
  };
}

/** PUT /service/version's body. */
function parseReading(body: unknown): Service.InstanceVersionChange {
  const reading: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "reading")
      : undefined;
  if (typeof reading !== "boolean")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "reading: true or false",
    });
  return { reading };
}

/**
 * Turn the daily read on or off. Turned on, the list is read within a minute, since they've just asked. Two
 * subrequests.
 */
async function setReading(
  signin: Reads,
  reading: boolean,
  now: number,
): Promise<void> {
  const known = knownFrom(await query(signin, SignInD1.settingsQuery()));
  await SignInD1.write(SignInD1.writer(signin), [
    SignInD1.upsertSettingQuery(READING, reading),
    keep({
      heard: known?.heard ?? null,
      published: known?.published ?? [],
      told: known?.told ?? null,
      next: reading ? now : (known?.next ?? now + READ_EVERY_MS),
    }),
  ]);
}

export {
  FORMULA_URL,
  LIST_URL,
  READ_EVERY_MS,
  RETRY_MS,
  RUNNER_EVERY_MS,
  RUNNER_LIST_KEY,
  RUNNER_LIST_TELLS,
  RUNNER_LIST_URL,
  TOLD_PAGE,
  followReleases,
  keptRunnerList,
  newestRunner,
  parseReading,
  readStanding,
  setReading,
};
