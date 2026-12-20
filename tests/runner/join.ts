// Adding a computer with a code, for the walks and seeds that need one (the wiki's
// How-a-persons-computer-runs-agents, "Joining with a code"). A person signed in themselves makes the
// code on their runners page (or an organization's), the computer answers it and its person says yes, the
// page says yes to the words it shows, and the computer collects its credential: the five calls
// `githost-runner join` and a person at the page make, over HTTP. A token can't make a code, so this
// takes a web session.
//
//   const { token } = await joinComputer(BASE, { session, name: "test-laptop" });
//   writeRunnerHome(home, { host: BASE, token, capacity: 2 });
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface JoinAs {
  /** A web session the person signed in to themselves (githost_session). */
  readonly session: string;
  /** An organization's login, to add it to the organization; none: the person's own. */
  readonly org?: string | undefined;
  /** What the computer calls itself. */
  readonly name: string;
  /** Sessions at once; none: githost's default. */
  readonly capacity?: number | undefined;
}

export interface Joined {
  /** The computer's runner id. */
  readonly id: string;
  /** Its credential, shown this once. */
  readonly token: string;
  /** Whose computer it is, as the code's answer named it. */
  readonly account: string;
}

const field = (v: unknown, k: string): unknown => Reflect.get(Object(v), k);

/** The person's side, on the page: make a code, then add the computer that answered it. */
export interface Page {
  /** The code, and the command the page shows with it. */
  readonly code: string;
  readonly command: string;
  /** Say yes to the computer that answered, naming the words the page shows. True when it's added. */
  readonly add: (words: string) => Promise<boolean>;
}

/** Make a code on the runners page, as a person signed in does. */
export async function makeCode(
  base: string,
  as: Pick<JoinAs, "session" | "org">,
): Promise<Page> {
  const list =
    as.org !== undefined
      ? `/orgs/${encodeURIComponent(as.org)}/settings/runners`
      : "/settings/runners";
  const page = (path: string, form: Record<string, string>) =>
    fetch(new URL(path, base), {
      method: "POST",
      redirect: "manual",
      headers: {
        cookie: `githost_session=${as.session}`,
        origin: new URL(base).origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(form),
    });
  // The page makes the code, shown once in the command to run.
  const made = await page(list, { action: "join" });
  const html = await made.text();
  const shown =
    /(githost-runner join (?:--host \S+ )?)(?:<[^>]+>)?([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})/.exec(
      html,
    );
  const id = new RegExp(`href="${list}/join/([^"]+)"`).exec(html)?.[1];
  const code = shown?.[2];
  if (code === undefined || id === undefined)
    throw new Error(`join: no code on ${list} (${String(made.status)})`);
  return {
    code,
    command: `${shown?.[1] ?? ""}${code}`,
    add: async (words) =>
      (
        await (
          await page(`${list}/join/${id}`, { action: "add", words })
        ).text()
      ).includes("is added"),
  };
}

/** Add a computer with a code, as a person and the computer do it. */
export async function joinComputer(base: string, as: JoinAs): Promise<Joined> {
  const computer = async (path: string, body: unknown): Promise<unknown> => {
    const r = await fetch(new URL(path, base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`join: ${path}: ${String(r.status)} ${text}`);
    return text === "" ? null : (JSON.parse(text) as unknown);
  };

  const page = await makeCode(base, as);
  const { code } = page;

  // The computer answers it, and its person says yes there.
  const secret = randomBytes(32).toString("hex");
  const offer = await computer("/api/runner/join", {
    code,
    secret,
    name: as.name,
    system: "test",
    capacity: as.capacity ?? null,
  });
  const joinId = String(field(offer, "join"));
  await computer("/api/runner/join/answer", {
    join: joinId,
    secret,
    yes: true,
  });

  // The page says yes to the words it shows.
  const words = (field(offer, "words") as string[]).join(" ");
  if (!(await page.add(words))) throw new Error("join: the page didn't add it");

  // The computer collects its credential.
  const got = await computer("/api/runner/join/collect", {
    join: joinId,
    secret,
  });
  if (field(got, "state") !== "joined")
    throw new Error(`join: collected ${JSON.stringify(got)}`);
  return {
    id: String(field(got, "id")),
    token: String(field(got, "token")),
    account: String(field(offer, "account")),
  };
}

/** What `githost-runner join` leaves in its home: config.json and runner-token, readable only by it. */
export function writeRunnerHome(
  home: string,
  joined: {
    readonly host: string;
    readonly token: string;
    readonly account?: string | undefined;
    readonly capacity?: number | undefined;
  },
): void {
  mkdirSync(home, { recursive: true });
  const config: Record<string, unknown> = { host: joined.host };
  if (joined.account !== undefined) config["account"] = joined.account;
  if (joined.capacity !== undefined) config["capacity"] = joined.capacity;
  writeFileSync(join(home, "config.json"), JSON.stringify(config, null, 2), {
    mode: 0o600,
  });
  writeFileSync(join(home, "runner-token"), joined.token, { mode: 0o600 });
}
