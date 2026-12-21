// Hearing of a newer githost (githost/githost#664; docs/selfhost/upgrading.md): about once a day auth's
// cron reads the public list of releases from GitHub, and tells each site administrator, once, of one that
// fixes a security fault in the version they run. Any other newer release is only on their settings page.
//
// Why GitHub and not githost.ai: Cloudflare puts the domain a Worker belongs to on every request it sends
// (CF-Worker), so whoever serves the list can see which site asked. GitHub can; the people who make
// githost can't. The settings page says so, and turns it off.
//
// The first read waits a day after the instance has its administrator, so there's time to say no. What's
// known is two rows of the signin database's settings: whether to read, and what was last read and told.
// A quiet minute costs one read.
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { query, type Query, type Reads } from "@githost/directory/d1";
import { siteAdminsBetween } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as InboxClient from "@githost/repo/inbox";
import { capped } from "../oauth/client-document.ts";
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

/** The public list: `releases.json` in githost's mirror on GitHub. */
const LIST_URL =
  "https://raw.githubusercontent.com/githostai/githost/main/releases.json";
/** How long between reads, and before the first. */
const READ_EVERY_MS = 24 * 3_600_000;
/** How soon a read that failed is tried again. */
const RETRY_MS = 3_600_000;
const READ_TIMEOUT_MS = 10_000;
/** The largest list taken. */
const LIST_MAX = 256 * 1024;
/** The administrators one run tells. */
const TOLD_PAGE = 8;
/**
 * A run's subrequests at most: the settings, then either the list with a write either side of it, or a page of
 * administrators, a delivery to each and how far it got.
 */
const RELEASES_COST = 1 + Math.max(3, 2 + TOLD_PAGE);

/** The settings rows: whether to read the list (absent: yes), and what's known. */
const READING = "releasesRead";
const KNOWN = "releasesKnown";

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

const isReading = (rows: readonly SettingRow[]): boolean =>
  stored(rows, READING) !== false;

const keep = (known: Known): Query<{ key: string }[]> =>
  SignInD1.upsertSettingQuery(KNOWN, known);

/** The published list, or undefined where GitHub didn't give one. One subrequest. */
async function readList(): Promise<readonly Release[] | undefined> {
  try {
    const response = await fetch(LIST_URL, {
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      headers: { Accept: "application/json", "User-Agent": "githost" },
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      console.warn("releases: the list answered " + String(response.status));
      return undefined;
    }
    const text = await capped(response, LIST_MAX);
    return text === undefined ? undefined : parseReleases(JSON.parse(text));
  } catch (error) {
    console.warn("releases: the list couldn't be read", error);
    return undefined;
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

/** Tell the next page of administrators of an urgent release: a page, a delivery each, and how far it got. */
async function tell(
  env: Bindings,
  known: Known,
  told: { version: string; at: number; after: string },
): Promise<number> {
  const admins = await siteAdminsBetween(
    env.directory,
    told.after,
    null,
    TOLD_PAGE,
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
        event: "release:" + told.version,
        repo: null,
        subject: {
          type: "AccountNotice",
          id: "release",
          title:
            "githost " +
            told.version +
            " fixes a security fault in the version you run. Update as soon as you can.",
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
        at: told.at,
      },
    );
  const last = admins.length < TOLD_PAGE ? undefined : admins.at(-1);
  await SignInD1.write(SignInD1.writer(env.signin), [
    keep({ ...known, told: { ...told, after: last?.login ?? null } }),
  ]);
  return admins.length;
}

/**
 * One run of the cron: at most RELEASES_COST subrequests. How many administrators it told. `own` is this
 * build's releases; a test gives its own.
 */
async function followReleases(
  env: Bindings,
  now: number,
  own: readonly Release[] = OWN,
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
  if (isReading(rows) && now >= known.next) await hear(env, known, own, now);
  return 0;
}

/** What an administrator's page shows. `build`: which upload answers, and when it was made. One subrequest. */
async function readStanding(
  signin: Reads,
  build: {
    readonly commit: string | null;
    readonly deployedAt: number | null;
    readonly release: string | undefined;
  },
): Promise<Service.InstanceVersion> {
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
  LIST_URL,
  READ_EVERY_MS,
  RELEASES_COST,
  RETRY_MS,
  TOLD_PAGE,
  followReleases,
  parseReading,
  readStanding,
  setReading,
};
